// Lot B — intégrité des sessions de scan, validation IBKR obligatoire, cache et provenance.
//
// Méthode (identique au Lot A, dashboard.ibkr-priority-freshness.test.mjs) :
// - le vrai composant Dashboard (dashboard.jsx, bundle esbuild en mémoire) est exécuté avec un
//   runtime de hooks minimal ; le vrai handleRefreshShortlist appelle le vrai
//   runAutoIbkrDirectScan, avec les mêmes fermetures périmées que dans le navigateur ;
// - l'arbre d'éléments retourné par le composant racine est conservé : le bandeau de statut et
//   les props transmises aux consommateurs (Combos, classement, panneau IBKR) y sont lus ;
// - le code d'origine (68250b88) est rebâti depuis Git et exécuté sur les mêmes scénarios pour
//   démontrer que chaque test détecte réellement le défaut corrigé.
// Limite : ce harnais n'est PAS un navigateur (pas de DOM, enfants non rendus, ordonnancement
// React simplifié). Le rendu React réel est couvert ici par react-dom/server sur des composants
// isolés, et dans un navigateur réel (Edge headless) par wheel-dashboard/scripts/lotb-browser-check.mjs.
// Réseau : fetch qui lève (même protection que les tests existants) ; seules les routes de
// fixture répondent ; net.connect lève. Aucune écriture disque, aucun accès Yahoo/IBKR.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as integrity from "./scanSessionIntegrity.js";
import { resolveNativeBalancedLeg } from "./capitalComboPortfolio.js";
import { selectPrincipalThreeLeg } from "./threeLegSelection.js";
import { resolveDashboardModePresentation } from "./balancedModeUi.js";
import { createWheelValidationService } from "../../app/journal/wheelValidationService.js";

globalThis.fetch = async () => {
  throw new Error("Network forbidden in Lot B fixtures");
};

const require = createRequire(import.meta.url);
const { build, buildSync } = require("esbuild");
const directory = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(directory, "..", "..");
const SOURCE_PATH = path.join(directory, "dashboard.jsx");
const REFERENCE_COMMIT = "68250b8874a56bb98f3cf9d3c9e0ac62cf4ffb48";
const lf = (text) => String(text).replace(/\r\n/g, "\n");
const CURRENT_SOURCE = lf(fs.readFileSync(SOURCE_PATH, "utf8"));

function readReferenceFile(relativePath) {
  try {
    return lf(
      execFileSync("git", ["show", `${REFERENCE_COMMIT}:${relativePath}`], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      })
    );
  } catch {
    return null;
  }
}
const REFERENCE_SOURCE = readReferenceFile("wheel-dashboard/src/dashboard.jsx");
const NO_REF = !REFERENCE_SOURCE && "git show indisponible";

function bundleDashboard(source, extraExports) {
  const exportLine = extraExports.length ? `\nexport { ${extraExports.join(", ")} };` : "";
  const result = buildSync({
    stdin: { contents: source + exportLine, resolveDir: directory, sourcefile: SOURCE_PATH, loader: "jsx" },
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    write: false,
    define: { "import.meta.env.DEV": "false" },
    logLevel: "silent",
  });
  return result.outputFiles[0].text;
}

const SHARED_EXPORTS = ["getCreamQualityBucket", "getIbkrActionabilityStatus", "mergeIbkrIntoDashboardCandidate", "CandidateCard"];
const CURRENT_BUNDLE = bundleDashboard(CURRENT_SOURCE, [
  ...SHARED_EXPORTS,
  "IbkrDirectScanPanel",
  "formatArchiveFinancialValidation",
  "buildAutoJournalCandidatePayload",
  "techniqueBadgeLabel",
  "DetailModal",
]);
const REFERENCE_BUNDLE = REFERENCE_SOURCE
  ? bundleDashboard(REFERENCE_SOURCE, [...SHARED_EXPORTS, "formatScanSessionId", "buildAutoJournalCandidatePayload"])
  : null;

// ---------------------------------------------------------------------------
// Runtime de hooks minimal (Lot A) + capture de l'arbre d'éléments rendu.
// ---------------------------------------------------------------------------
function createHookRuntime(errors) {
  const slots = [];
  let cursor = 0;
  let effectQueue = [];
  let scheduled = false;
  let component = null;
  let renders = 0;
  let tree = null;
  const changed = (prev, next) =>
    !Array.isArray(prev) ||
    !Array.isArray(next) ||
    prev.length !== next.length ||
    next.some((value, index) => !Object.is(value, prev[index]));

  function renderNow() {
    scheduled = false;
    cursor = 0;
    effectQueue = [];
    renders += 1;
    if (renders > 4000) throw new Error("hook runtime: render loop");
    tree = component();
    const queue = effectQueue;
    effectQueue = [];
    for (const { slot } of queue) {
      if (typeof slot.cleanup === "function") slot.cleanup();
      slot.cleanup = null;
    }
    for (const { slot, create } of queue) {
      const cleanup = create();
      slot.cleanup = typeof cleanup === "function" ? cleanup : null;
    }
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      try {
        renderNow();
      } catch (error) {
        errors.push(error);
      }
    });
  }
  function useEffectLike(create, deps) {
    const index = cursor++;
    let slot = slots[index];
    if (!slot) slot = slots[index] = { kind: "effect", deps: undefined, cleanup: null, ran: false };
    if (!slot.ran || deps === undefined || changed(slot.deps, deps)) {
      slot.ran = true;
      slot.deps = deps;
      effectQueue.push({ slot, create });
    }
  }
  const placeholder = () => null;
  const React = {
    Fragment: "Fragment",
    Suspense: "Suspense",
    StrictMode: "StrictMode",
    createElement: (type, props, ...children) => ({ type, props, children }),
    lazy: () => placeholder,
    memo: (value) => value,
    forwardRef: (value) => value,
    useState(initial) {
      const index = cursor++;
      let slot = slots[index];
      if (!slot) {
        slot = slots[index] = { kind: "state", value: typeof initial === "function" ? initial() : initial };
        slot.set = (next) => {
          const value = typeof next === "function" ? next(slot.value) : next;
          if (Object.is(value, slot.value)) return;
          slot.value = value;
          schedule();
        };
      }
      return [slot.value, slot.set];
    },
    useMemo(factory, deps) {
      const index = cursor++;
      const slot = slots[index];
      if (slot && !changed(slot.deps, deps)) return slot.value;
      slots[index] = { kind: "memo", value: factory(), deps, source: String(factory) };
      return slots[index].value;
    },
    useCallback(callback, deps) {
      const index = cursor++;
      const slot = slots[index];
      if (slot && !changed(slot.deps, deps)) return slot.value;
      slots[index] = { kind: "callback", value: callback, deps };
      return callback;
    },
    useRef(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { kind: "ref", value: { current: initial } };
      return slots[index].value;
    },
    useEffect: useEffectLike,
    useLayoutEffect: useEffectLike,
  };
  return {
    React,
    slots,
    mount(Component) {
      component = Component;
      renderNow();
    },
    get busy() {
      return scheduled;
    },
    get tree() {
      return tree;
    },
  };
}

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([key, value]) => [key, String(value)]));
  return {
    map,
    getItem: (key) => (map.has(String(key)) ? map.get(String(key)) : null),
    setItem: (key, value) => void map.set(String(key), String(value)),
    removeItem: (key) => void map.delete(String(key)),
    clear: () => map.clear(),
    key: (index) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
  };
}

function walkTree(node, visit) {
  if (node == null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkTree(child, visit);
    return;
  }
  if (!("type" in node) || !("props" in node)) return;
  visit(node);
  walkTree(node.children, visit);
  if (node.props && node.props.children !== undefined) walkTree(node.props.children, visit);
}
function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && "children" in node) return textOf(node.children) + textOf(node.props?.children);
  return "";
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, ko) => {
    resolve = ok;
    reject = ko;
  });
  return { promise, resolve, reject };
}

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const RealDate = globalThis.Date;

function makeFixedDate(fixedMs) {
  return class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixedMs);
      else super(...args);
    }
    static now() {
      return fixedMs;
    }
  };
}

async function createDashboardHarness({ bundle, storage, routes, fixedNow = FIXTURE_NOW_MS }) {
  const errors = [];
  const logs = [];
  const fetchCalls = [];
  const liveTimers = new Map();
  let inflight = 0;
  const runtime = createHookRuntime(errors);

  const saved = {
    fetch: globalThis.fetch,
    Date: globalThis.Date,
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    console: { log: console.log, info: console.info, warn: console.warn, debug: console.debug, error: console.error },
    netConnect: net.connect,
    netCreateConnection: net.createConnection,
    socketConnect: net.Socket.prototype.connect,
  };

  const forbidden = () => {
    throw new Error("Network forbidden in Lot B fixtures");
  };
  net.connect = forbidden;
  net.createConnection = forbidden;
  net.Socket.prototype.connect = forbidden;
  if (fixedNow != null) globalThis.Date = makeFixedDate(fixedNow);

  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    const method = String(options.method || "GET").toUpperCase();
    const pathname = new URL(href).pathname;
    const body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    fetchCalls.push({ method, pathname, body });
    const handler = routes[`${method} ${pathname}`];
    if (!handler) throw new Error(`Network forbidden in Lot B fixtures: ${method} ${pathname}`);
    inflight += 1;
    try {
      const payload = await handler(body);
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
    } finally {
      inflight -= 1;
    }
  };

  const trackedSetTimeout = (callback, ms = 0, ...args) => {
    const delay = Number(ms) || 0;
    const handle = realSetTimeout(() => {
      liveTimers.delete(handle);
      try {
        callback(...args);
      } catch (error) {
        errors.push(error);
      }
    }, delay);
    if (delay > 10) handle.unref?.();
    liveTimers.set(handle, delay);
    return handle;
  };
  const trackedClearTimeout = (handle) => {
    liveTimers.delete(handle);
    realClearTimeout(handle);
  };
  globalThis.setTimeout = trackedSetTimeout;
  globalThis.clearTimeout = trackedClearTimeout;

  const windowStub = {
    localStorage: storage,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    addEventListener() {},
    removeEventListener() {},
    location: { href: "http://localhost/", search: "", hash: "" },
  };
  const documentStub = {
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({ click() {}, setAttribute() {}, style: {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  const define = (key, value) =>
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  define("window", windowStub);
  define("document", documentStub);
  define("localStorage", storage);

  const capture = (level) => (...args) => logs.push({ level, args });
  console.log = capture("log");
  console.info = capture("info");
  console.warn = capture("warn");
  console.debug = capture("debug");
  console.error = capture("error");

  const restore = () => {
    for (const handle of liveTimers.keys()) realClearTimeout(handle);
    liveTimers.clear();
    globalThis.fetch = saved.fetch;
    globalThis.Date = saved.Date;
    globalThis.setTimeout = saved.setTimeout;
    globalThis.clearTimeout = saved.clearTimeout;
    for (const key of ["window", "document", "localStorage"]) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else delete globalThis[key];
    }
    Object.assign(console, saved.console);
    net.connect = saved.netConnect;
    net.createConnection = saved.netCreateConnection;
    net.Socket.prototype.connect = saved.socketConnect;
  };

  const tick = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => realSetTimeout(resolve, 0));
  };
  const settle = async () => {
    let quiet = 0;
    for (let index = 0; index < 3000; index += 1) {
      await tick();
      const shortTimers = [...liveTimers.values()].filter((delay) => delay <= 10).length;
      if (!runtime.busy && inflight === 0 && shortTimers === 0) {
        quiet += 1;
        if (quiet >= 3) return;
      } else {
        quiet = 0;
      }
    }
    throw new Error("harness did not settle");
  };
  const waitFor = async (predicate, label = "condition") => {
    for (let index = 0; index < 3000; index += 1) {
      if (predicate()) return;
      await tick();
    }
    throw new Error(`harness waitFor timeout: ${label}`);
  };

  try {
    const module = { exports: {} };
    const fakeRequire = (id) => {
      if (id === "react") return runtime.React;
      if (id === "framer-motion") return { motion: new Proxy({}, { get: (_target, key) => String(key) }) };
      if (id === "lucide-react") return {};
      return require(id);
    };
    new Function("require", "module", "exports", bundle)(fakeRequire, module, module.exports);
    runtime.mount(module.exports.default);
    await settle();
  } catch (error) {
    restore();
    throw error;
  }

  const latestCallback = (marker) => {
    const found = runtime.slots.filter((slot) => slot?.kind === "callback" && String(slot.value).includes(marker));
    assert.equal(found.length, 1, `callback ${marker}`);
    return found[0].value;
  };
  const elements = (predicate) => {
    const out = [];
    walkTree(runtime.tree, (node) => {
      if (predicate(node)) out.push(node);
    });
    return out;
  };
  const stateSlots = (predicate) => runtime.slots.filter((slot) => slot?.kind === "state" && predicate(slot.value));

  return {
    errors,
    logs,
    fetchCalls,
    settle,
    waitFor,
    tick,
    startRefresh(options) {
      return latestCallback("[REFRESH_GUARD]")(options);
    },
    async refresh(options) {
      await latestCallback("[REFRESH_GUARD]")(options);
      await settle();
    },
    startManualIbkr() {
      return latestCallback("[IBKR_MANUAL_TICKERS]")();
    },
    callback: latestCallback,
    scanSession() {
      const found = stateSlots(
        (value) => value && typeof value === "object" && typeof value.id === "string" && "status" in value && "params" in value
      );
      return found.length ? found[0].value : null;
    },
    setStateWhere(predicate, next, label = "state") {
      const found = stateSlots(predicate);
      assert.equal(found.length, 1, `état unique attendu : ${label}`);
      found[0].set(next);
    },
    elements,
    states(predicate) {
      return stateSlots(predicate).map((slot) => slot.value);
    },
    byTestId(id) {
      return elements((node) => node.props?.["data-testid"] === id);
    },
    treeText() {
      return textOf(runtime.tree);
    },
    comboProps() {
      return elements((node) => node.props && "combos" in node.props && "candidates" in node.props && "maxPositions" in node.props)[0]
        ?.props;
    },
    tableItems() {
      return elements((node) => node.props && Array.isArray(node.props.items) && "modeFilter" in node.props)[0]?.props.items ?? [];
    },
    /** Props du panneau IBKR (rendu dans la vue « diagnostics ») : bascule de vue aller-retour. */
    async ibkrPanelProps() {
      const viewSlots = stateSlots((value) => value === "dashboard");
      assert.equal(viewSlots.length, 1, "activeView");
      const viewSlot = viewSlots[0];
      viewSlot.set("diagnostics");
      for (let index = 0; index < 6; index += 1) await tick();
      const props = elements((node) => node.props && "onRunTest" in node.props && "result" in node.props)[0]?.props;
      viewSlot.set("dashboard");
      for (let index = 0; index < 6; index += 1) await tick();
      assert.ok(props, "panneau IBKR introuvable dans la vue diagnostics");
      return props;
    },
    logged(marker) {
      return logs.filter((entry) => entry.args[0] === marker).map((entry) => entry.args[1]);
    },
    teardown: restore,
  };
}

// ---------------------------------------------------------------------------
// Fixtures Yahoo / IBKR.
// ---------------------------------------------------------------------------
const up = (value) => String(value).trim().toUpperCase();
const sym = (prefix, from, to) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${String(from + i).padStart(2, "0")}`);

function yahooRow(symbol) {
  const leg = (strike, premium) => ({
    strike,
    bid: premium,
    ask: Number((premium * 1.04).toFixed(4)),
    premium,
    premiumUsed: premium,
    impliedVolatility: 0.5,
    weeklyYield: premium / strike,
    popProfitEstimated: 0.85,
    spreadPct: 4,
    liquidity: { spreadPct: 4, openInterest: 800, volume: 200 },
  });
  return {
    symbol,
    currentPrice: 50,
    lowerBound: 44,
    expectedMoveLow: 44,
    expectedMove: 6,
    iv: 0.42,
    targetPremium: 0.5,
    dteDays: 3,
    safeStrike: leg(43, 0.8),
    aggressiveStrike: leg(45, 1.1),
    trend: "bullish",
    momentum: "positive",
    supportStatus: "strike_below_support",
    expectedMoveStatus: "OK",
    earningsDaysUntil: 30,
    hasUpcomingEarningsBeforeExpiration: false,
    hasEarningsBeforeExpiration: false,
    diagnosticsV12: { safeStrikeIv: 0.5, atmIv: 0.5 },
  };
}

// Horloge de fixture : mardi 8 décembre 2026, 11:00:10 à New York (séance régulière). Les
// cotations sont reçues pendant la fenêtre de cotation du scan, sur la même horloge.
const FIXTURE_NOW_MS = RealDate.parse("2026-12-08T16:00:10.000Z");
const FIXTURE_QUOTE_WINDOW = Object.freeze({
  startedAt: "2026-12-08T16:00:00.000Z",
  endedAt: "2026-12-08T16:00:05.000Z",
  clock: "python_local_utc",
  marketDataTypeObserverInstalled: true,
});
const FIXTURE_TICK_TIME = "2026-12-08T16:00:03.000Z";
const compactExp = (value) => (value == null ? null : String(value).replace(/-/g, ""));

/** Preuve de cotation telle que produite par le pont Python (callback TWS réellement consigné). */
function quoteEvidence({
  symbol,
  secType = "OPT",
  right = "P",
  strike = null,
  expiration = null,
  bid = null,
  ask = null,
  conId = null,
  callbacks = [1],
  tickTime = FIXTURE_TICK_TIME,
  multiplier = "100",
}) {
  const option = secType !== "STK";
  const type = callbacks.at(-1) ?? null;
  const typeTime = "2026-12-08T16:00:01.000Z";
  const event = (price, tickType, sequence) => ({ price, tickType, receivedAt: tickTime, marketDataType: type, sequence, marketDataTypeSequence: 1 });
  return {
    schemaVersion: 2,
    marketDataTypeCallbacks: callbacks,
    marketDataTypeCallbackLast: type,
    marketDataTypeTickerAttr: 1,
    marketDataTypeRequested: 1,
    marketDataTypeObserved: type,
    marketDataTypeEvent: type == null ? null : { type, receivedAt: typeTime, sequence: 1 },
    subscription: { reqId: conId ?? 10, generation: 1, startedAt: FIXTURE_QUOTE_WINDOW.startedAt, endedAt: FIXTURE_QUOTE_WINDOW.endedAt },
    priceEvents: { bid: event(bid, 1, 2), ask: event(ask, 2, 3) },
    tickTime,
    tickTimeKind: "client_receipt_local_clock",
    readAt: tickTime,
    bid,
    ask,
    last: null,
    close: null,
    contract: {
      conId,
      symbol,
      localSymbol: option ? `${symbol} ${right}${strike}` : symbol,
      secType,
      right: option ? right : null,
      strike: option ? strike : null,
      expiration: option ? compactExp(expiration) : null,
      multiplier: option ? multiplier : null,
      exchange: "SMART",
      currency: "USD",
      tradingClass: symbol,
    },
  };
}

function ibkrLeg(symbol, strike, bid, index, expiration = "20261211") {
  const ask = Number((bid * 1.04).toFixed(4));
  const mid = (bid + ask) / 2;
  const spread = ask - bid;
  const conId = 700000 + index;
  return {
    strike,
    bid,
    ask,
    mid,
    spread,
    spreadPct: spread / mid,
    primeUsed: bid,
    premiumUsed: bid,
    liquidity: { spreadPct: spread / mid, openInterest: 900, volume: 300 },
    premiumYield: bid / strike,
    impliedVolatility: 0.55,
    impliedVolatilitySource: "modelGreeks.impliedVol",
    conId,
    localSymbol: `${symbol} P${strike}`,
    quoteTimestamp: FIXTURE_TICK_TIME,
    quoteEvidence: quoteEvidence({ symbol, strike, expiration, bid, ask, conId }),
  };
}

function emLeg(symbol, expiration, role, right, strike, bid, conId) {
  const ask = Number((bid * 1.02).toFixed(4));
  const mid = (bid + ask) / 2;
  const spread = ask - bid;
  return {
    role,
    right,
    strike,
    bid,
    ask,
    last: null,
    close: null,
    mid,
    spread,
    spreadPct: spread / mid,
    primeUsed: mid,
    primeReason: "mid",
    usedInExpectedMove: true,
    quoteEvidence: quoteEvidence({ symbol, right, strike, expiration, bid, ask, conId }),
  };
}

/** Jambe dont la preuve porte d'autres callbacks TWS (dernier = type observé). */
function withCallbacks(leg, callbacks, last = callbacks.length ? callbacks[callbacks.length - 1] : null) {
  return { ...leg, quoteEvidence: { ...leg.quoteEvidence, marketDataTypeCallbacks: callbacks, marketDataTypeCallbackLast: last } };
}
/** Surcharge : SAFE et AGGRESSIVE avec les callbacks donnés. */
const primaryLegsWith = (callbacks, last) => (exp, t) => ({
  safeStrike: withCallbacks(ibkrLeg(t, 68, 0.9, 1, exp), callbacks, last),
  aggressiveStrike: withCallbacks(ibkrLeg(t, 71, 1.2, 2, exp), callbacks, last),
});

/** Ligne IBKR retenue, valeurs volontairement différentes de Yahoo (spot 77 vs 50). */
function ibkrRow(symbol, expiration, overrides = {}) {
  return {
    symbol,
    ticker: symbol,
    expiration,
    currentPrice: 77,
    underlyingPrice: 77,
    expectedMove: 7,
    lowerBound: 70,
    upperBound: 84,
    dataTradable: true,
    quoteSource: "IBKR",
    marketDataTypeRequested: 1,
    marketDataTypeRequestedLabel: "live",
    marketDataTypeReceived: 1,
    marketDataTypeReceivedLabel: "live",
    scanCompletedAt: "2026-12-08T16:00:05.000Z",
    targetPremium: 0.5,
    weeklyYield: 0.012,
    underlyingPriceSource: "marketPrice",
    underlyingPriceInput: "mid",
    underlyingQuoteEvidence: quoteEvidence({ symbol, secType: "STK", bid: 76.95, ask: 77.05, conId: 900000 }),
    quoteWindow: FIXTURE_QUOTE_WINDOW,
    expectedMoveOptions: [
      emLeg(symbol, expiration, "atm_call", "C", 77, 2.1, 800001),
      emLeg(symbol, expiration, "atm_put", "P", 77, 2.0, 800002),
    ],
    safeStrike: ibkrLeg(symbol, 68, 0.9, 1, expiration),
    aggressiveStrike: ibkrLeg(symbol, 71, 1.2, 2, expiration),
    ...overrides,
  };
}

/**
 * Réponse /ibkr/shadow/scan pour les tickers transmis.
 * spec : retained (symboles), status par symbole (rejected | error | timeout), omit (absents),
 * extraShortlist (symboles inattendus), overrides par symbole, warnings.
 */
function ibkrResponse(body, spec = {}) {
  const { retained = [], status = {}, omit = [], extraShortlist = [], overrides = {}, warnings = [], conflict = [] } = spec;
  const exp = body.expiration;
  const tickers = body.tickers.map(up);
  const present = tickers.filter((t) => !omit.includes(t));
  const shortlist = present
    .filter((t) => retained.includes(t) || conflict.includes(t))
    .map((t) => ibkrRow(t, exp, typeof overrides[t] === "function" ? overrides[t](exp, t) : overrides[t]));
  for (const extra of extraShortlist) shortlist.push(ibkrRow(extra, exp));
  const rejected = present
    .filter((t) => !retained.includes(t))
    .map((t) => ({ symbol: t, status: status[t] ?? "rejected", reason: `fixture_${status[t] ?? "rejected"}` }));
  const errors = rejected
    .filter((row) => row.status === "error" || row.status === "timeout")
    .map((row) => ({ symbol: row.symbol, error: row.status === "timeout" ? "fixture timeout" : "fixture_error" }));
  return {
    ok: true,
    source: "IBKR",
    expiration: exp,
    scanned: tickers.length,
    kept: shortlist.length,
    returned: shortlist.length,
    shortlist,
    rejected,
    errors,
    warnings,
  };
}

function yahooPayload(rows, body) {
  return {
    ok: true,
    expiration: body.expiration,
    scanned: rows.length,
    kept: rows.length,
    returned: rows.length,
    requestedTopN: body.topN,
    challengerCount: 0,
    shortlist: rows,
    rejected: [],
    errors: [],
  };
}

/**
 * Routes de fixture. yahoo : file de réponses (tableau de lignes, "offline", ou fonction
 * async(body) => lignes) ; ibkr : fonction (body, callIndex) => payload ou exception.
 */
function makeRoutes({ yahoo = [], ibkr = () => ({ ok: true, shortlist: [], rejected: [], errors: [] }), batchSize = null } = {}) {
  const record = { yahooBodies: [], ibkrBodies: [], journal: [], archives: [] };
  const queue = [...yahoo];
  const routes = {
    "POST /scan_shortlist": async (body) => {
      record.yahooBodies.push(body);
      const next = queue.shift();
      const value = typeof next === "function" ? await next(body) : next;
      if (value === "offline" || value === undefined) throw new Error("fixture_yahoo_offline");
      return yahooPayload(value, body);
    },
    "POST /ibkr/shadow/scan": async (body) => {
      record.ibkrBodies.push(body);
      return ibkr(body, record.ibkrBodies.length);
    },
    "POST /journal/wheel-validation/capture": (body) => {
      record.journal.push(body);
      return { ok: true, captured: Array.isArray(body?.candidates) ? body.candidates.length : 0 };
    },
    "POST /scan-funnel/archive": (body) => {
      record.archives.push(body);
      return { ok: true };
    },
  };
  if (batchSize != null) routes["GET /ibkr/scan-config"] = () => ({ ibkrScanBatchSize: batchSize });
  return { routes, record };
}

function storageFor({ topN = 10, depth = 10, journal = "off", extra = {} } = {}) {
  return createStorage({
    "wheel.topYahooReturned": topN,
    "wheel.ibkrAuditDepth": depth,
    "wheel.preIbkrPoolMode": "strict_watchlist",
    "wheel.autoJournalPop": journal,
    ...extra,
  });
}

const LIQUID = ["AAPL", "MSFT", "NVDA", "AMD", "META", "GOOGL", "AMZN", "NFLX", "AVGO", "ORCL"];
const YAHOO_10 = LIQUID.map(yahooRow);

function nextWeek(ymd) {
  const date = new RealDate(`${ymd}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 7);
  return date.toISOString().slice(0, 10);
}
const isExpiration = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

async function withHarness(options, run) {
  const harness = await createDashboardHarness(options);
  try {
    return await run(harness);
  } finally {
    harness.teardown();
  }
}

function loadWithRealReact(bundle) {
  const module = { exports: {} };
  const savedLog = console.log;
  console.log = () => {};
  try {
    new Function("require", "module", "exports", bundle)(require, module, module.exports);
  } finally {
    console.log = savedLog;
  }
  return module.exports;
}
const current = loadWithRealReact(CURRENT_BUNDLE);
const reference = REFERENCE_BUNDLE ? loadWithRealReact(REFERENCE_BUNDLE) : null;

// ===========================================================================
// U — module pur scanSessionIntegrity.js
// ===========================================================================
test("U1 — identifiant de session unique même dans la même milliseconde ; l'ancien format collisionnait", () => {
  const date = new RealDate("2026-12-08T15:04:05.123Z");
  const ids = new Set(Array.from({ length: 2000 }, () => integrity.createScanSessionId("auto", date)));
  assert.equal(ids.size, 2000);
  for (const id of ids) assert.match(id, /^\d{8}_\d{6}_\d{3}a[0-9a-z]{3}[0-9a-z]{4}$/);
  assert.match(integrity.createScanSessionId("manual", date), /_\d{3}m/);
  assert.match(integrity.createScanSessionId("manual_test", date), /_\d{3}t/);
  if (reference) {
    assert.equal(reference.formatScanSessionId(date), reference.formatScanSessionId(date));
    assert.match(reference.formatScanSessionId(date), /^\d{8}_\d{6}$/);
  }
});

test("U2 — session figée : paramètres copiés et gelés, la source modifiée ensuite n'a aucun effet", () => {
  const params = { expiration: "2026-12-11", depth: 20, frozenIbkrConfig: { ibkrAutoMaxTickers: 20, ibkrAutoClientIdStart: "500" } };
  const session = integrity.createScanSession({ kind: "auto", params });
  params.depth = 99;
  params.frozenIbkrConfig.ibkrAutoMaxTickers = 99;
  assert.equal(session.params.depth, 20);
  assert.equal(session.params.frozenIbkrConfig.ibkrAutoMaxTickers, 20);
  assert.ok(Object.isFrozen(session) && Object.isFrozen(session.params) && Object.isFrozen(session.params.frozenIbkrConfig));
  assert.throws(() => {
    "use strict";
    session.params.depth = 1;
  });
});

test("U3 — barrière commune : seule une ligne validée IBKR, encore valide, d'une session VALIDÉE est actionnable", () => {
  const S = integrity.SCAN_DATA_STATUS;
  const now = FIXTURE_NOW_MS;
  const validated = (sessionId, validUntilMs = now + 60_000) => ({
    scanSessionId: sessionId,
    ibkrValidation: { validated: true, sessionId, reasons: [], validUntilMs },
  });
  const session = (status, actionable = true, statusReason = null) => ({ id: "S1", status, actionable, statusReason });
  assert.equal(integrity.resolveActionableSessionId(session(S.VALIDATED)), "S1");
  // Correctif SOL : une session incomplète n'est jamais actionnable.
  for (const status of [S.INCOMPLETE, S.RUNNING, S.INVALIDATED, S.YAHOO_FAILED, S.IBKR_FAILED, S.HISTORICAL, S.IDLE]) {
    assert.equal(integrity.resolveActionableSessionId(session(status)), null, status);
  }
  assert.equal(integrity.resolveActionableSessionId(session(S.VALIDATED, false)), null);
  assert.equal(integrity.isRowActionableForSession(validated("S1"), "S1", now), true);
  assert.equal(integrity.isRowActionableForSession(validated("S0"), "S1", now), false);
  assert.equal(integrity.isRowActionableForSession({ ...validated("S1"), scanSessionId: "S0" }, "S1", now), false);
  assert.equal(integrity.isRowActionableForSession({ scanSessionId: "S1" }, "S1", now), false);
  assert.equal(integrity.isRowActionableForSession(validated("S1"), null, now), false);
  // Validation mémorisée : expire avec le temps, sans nouveau scan.
  assert.equal(integrity.isRowActionableForSession(validated("S1", now + 1), "S1", now + 1), false);
  assert.equal(integrity.isRowActionableForSession(validated("S1", null), "S1", now), false);
  const reason = (row, state, at = now) => integrity.resolveRowActionabilityReason(row, state, at);
  assert.equal(reason(validated("S1"), null), "no_scan_session");
  assert.equal(reason(validated("S1"), session(S.RUNNING, false)), "scan_running");
  assert.equal(reason(validated("S1"), session(S.HISTORICAL, false)), "historical_cache");
  assert.equal(reason(validated("S1"), session(S.YAHOO_FAILED, false)), "yahoo_failed");
  assert.equal(reason(validated("S1"), session(S.IBKR_FAILED, false)), "ibkr_failed");
  assert.equal(reason(validated("S1"), session(S.INVALIDATED, false)), "session_invalidated");
  assert.equal(reason(validated("S1"), session(S.INCOMPLETE, false, "ibkr_symbol_errors")), "session_incomplete:ibkr_symbol_errors");
  assert.equal(reason({ scanSessionId: "S1" }, session(S.VALIDATED)), "ibkr_validation_missing");
  assert.equal(reason(validated("S0"), session(S.VALIDATED)), "other_session");
  assert.equal(
    reason({ scanSessionId: "S1", ibkrValidation: { validated: false, sessionId: "S1", reasons: ["quote_frozen"] } }, session(S.VALIDATED)),
    "quote_frozen"
  );
  assert.equal(reason(validated("S1", now + 5), session(S.VALIDATED), now + 10), "validation_expired");
  assert.equal(reason(validated("S1"), session(S.VALIDATED)), null);
  assert.equal(integrity.nextValidationExpiryMs([validated("S1", now + 9), validated("S1", now + 3), validated("S1", now - 1)], now), now + 3);
});

test("U4 — type de cotation : agrégat jamais une preuve ; admission par contrat sur le callback TWS réellement reçu", () => {
  const type = (row) => integrity.resolveIbkrQuoteType(row).quoteType;
  // Le libellé reçu « live » provient de Ticker.marketDataType (défaut 1 d'ib_async) : jamais une preuve.
  assert.equal(type({ marketDataTypeReceivedLabel: "live", marketDataTypeRequestedLabel: "live" }), "unverified");
  assert.equal(type({ marketDataTypeReceived: 1, marketDataTypeRequested: 1 }), "unverified");
  assert.equal(type({ marketDataTypeReceivedLabel: "frozen", marketDataTypeRequestedLabel: "live" }), "frozen");
  assert.equal(type({ marketDataTypeReceived: 3 }), "delayed");
  assert.equal(type({ marketDataTypeReceivedLabel: "delayed_frozen" }), "delayed_frozen");
  assert.equal(type({ marketDataTypeReceivedLabel: "mixed:1,2" }), "mixed");
  assert.equal(type({ marketDataTypeReceivedLabel: "unknown", marketDataTypeRequestedLabel: "live" }), "unknown");
  // Code et libellé contradictoires : inconnu, jamais l'un des deux au hasard.
  assert.equal(type({ marketDataTypeReceived: 3, marketDataTypeReceivedLabel: "live" }), "unknown");
  assert.equal(integrity.resolveIbkrQuoteType({ marketDataTypeReceived: 3, marketDataTypeReceivedLabel: "live" }).evidence, "code_label_contradiction");
  assert.equal(type({}), "unknown");
  assert.equal(type(null), "unknown");
  const contract = (evidence) => integrity.resolveContractQuoteType(evidence).quoteType;
  assert.equal(contract({ marketDataTypeCallbacks: [1], marketDataTypeCallbackLast: 1 }), "live");
  assert.equal(contract({ marketDataTypeCallbacks: [], marketDataTypeTickerAttr: 1 }), "unconfirmed");
  assert.equal(contract({ marketDataTypeCallbacks: [1, 2], marketDataTypeCallbackLast: 2 }), "frozen");
  assert.equal(contract({ marketDataTypeCallbacks: [3] }), "delayed");
  assert.equal(contract({ marketDataTypeCallbacks: [1], marketDataTypeCallbackLast: 3 }), "unknown");
  assert.equal(contract(null), "unconfirmed");
});

test("U5 — partition des verdicts : six catégories, somme = symboles uniques transmis", () => {
  const exp = "20261211";
  const verdicts = integrity.classifyIbkrVerdicts({
    expectedExpiration: "2026-12-11",
    batches: [
      {
        symbols: ["aapl", "MSFT", "NVDA", "AMD", "META", "GOOGL", "AMZN", "NFLX", "AVGO", "ORCL", "AAPL"],
        payload: {
          expiration: "2026-12-11",
          shortlist: [
            ibkrRow("AAPL", exp),
            ibkrRow("AAPL", exp), // doublon identique : compté une fois
            ibkrRow("GOOGL", exp), // GOOGL aussi rejeté : verdicts contradictoires
            ibkrRow("AMZN", exp),
            ibkrRow("AMZN", exp, { safeStrike: ibkrLeg("AMZN", 68, 0.5, 9) }), // doublon contradictoire
            ibkrRow("NFLX", "20261218"), // échéance incompatible
            ibkrRow("ZZZZ", exp), // inattendu
          ],
          rejected: [
            { symbol: "MSFT", status: "rejected", reason: "yield" },
            { symbol: "MSFT", status: "rejected", reason: "yield" }, // doublon identique
            { symbol: "NVDA", status: "error", reason: "no chain" },
            { symbol: "AMD", status: "timeout", reason: "timeout" },
            { symbol: "GOOGL", status: "rejected", reason: "spread" },
            { symbol: "AVGO", reason: "sans statut" },
            { symbol: "QQQQ", status: "rejected" }, // inattendu
          ],
          errors: [
            { symbol: "NVDA", error: "no chain" }, // duplique la ligne rejected en erreur
            { symbol: "AMD", error: "IBKR timeout" },
          ],
        },
      },
    ],
  });
  assert.equal(verdicts.transmittedCount, 10);
  assert.deepEqual(verdicts.duplicateTransmissions, ["AAPL"]);
  assert.deepEqual(verdicts.counts, {
    confirmedRetained: 1,
    confirmedFinancialRejected: 1,
    error: 1,
    timeout: 1,
    noVerdict: 3,
    integrityConflict: 3,
  });
  const sum = Object.values(verdicts.counts).reduce((a, b) => a + b, 0);
  assert.equal(sum, verdicts.transmittedCount);
  assert.equal(verdicts.partitionValid, true);
  assert.deepEqual(verdicts.retainedSymbols, ["AAPL"]);
  assert.equal(verdicts.bySymbol.MSFT.category, "confirmedFinancialRejected");
  assert.equal(verdicts.bySymbol.NVDA.category, "error");
  assert.equal(verdicts.bySymbol.AMD.category, "timeout");
  assert.equal(verdicts.bySymbol.META.reason, "absent_from_response");
  assert.equal(verdicts.bySymbol.AVGO.reason, "status_missing");
  assert.equal(verdicts.bySymbol.ORCL.reason, "absent_from_response");
  assert.match(verdicts.bySymbol.GOOGL.reason, /^contradictory_verdicts:/);
  assert.equal(verdicts.bySymbol.AMZN.reason, "contradictory_retained_rows");
  assert.equal(verdicts.bySymbol.NFLX.reason, "expiration_mismatch");
  assert.deepEqual(verdicts.unexpected, ["QQQQ", "ZZZZ"]);
  assert.ok(verdicts.duplicateResponses.includes("AAPL") && verdicts.duplicateResponses.includes("MSFT"));
  assert.equal(verdicts.incomplete, true);
});

test("U5b — lot en échec : symboles sans verdict (jamais rejet financier) ; erreur ≠ rejet financier", () => {
  const verdicts = integrity.classifyIbkrVerdicts({
    batches: [
      { symbols: ["AAPL", "MSFT"], payload: ibkrResponse({ expiration: "20261211", tickers: ["AAPL", "MSFT"] }, { retained: ["AAPL"] }) },
      { symbols: ["NVDA", "AMD"], error: new Error("HTTP 500") },
    ],
    expectedExpiration: "20261211",
  });
  assert.equal(verdicts.counts.confirmedRetained, 1);
  assert.equal(verdicts.counts.confirmedFinancialRejected, 1);
  assert.equal(verdicts.counts.noVerdict, 2);
  assert.equal(verdicts.bySymbol.NVDA.reason, "batch_request_failed");
  assert.equal(verdicts.batchFailures.length, 1);
  assert.equal(verdicts.partitionValid, true);
});

test("U6 — assainissement : la shortlist ne garde que les retenus confirmés du lot", () => {
  const exp = "20261211";
  const payload = {
    expiration: exp,
    shortlist: [ibkrRow("AAPL", exp), ibkrRow("GOOGL", exp), ibkrRow("ZZZZ", exp)],
    rejected: [{ symbol: "GOOGL", status: "rejected" }, { symbol: "QQQQ", status: "rejected" }],
    errors: [{ symbol: "QQQQ", error: "x" }],
  };
  const symbols = new Set(["AAPL", "GOOGL"]);
  const verdicts = integrity.classifyIbkrVerdicts({ batches: [{ symbols: [...symbols], payload }], expectedExpiration: exp });
  const clean = integrity.sanitizeIbkrPayloadForVerdicts(payload, symbols, verdicts);
  assert.deepEqual(clean.shortlist.map((r) => r.symbol), ["AAPL"]);
  assert.deepEqual(clean.rejected.map((r) => r.symbol), ["GOOGL"]);
  assert.deepEqual(clean.errors, []);
});

test("U7 — transport lié à la session : lots consignés, arrêt si session remplacée, inattendus retirés", async () => {
  const batches = [];
  let current = true;
  const call = async (request) => ({ ok: true, shortlist: [{ symbol: request.tickers[0] }, { symbol: "ZZZZ" }], rejected: [] });
  const caller = integrity.createSessionBoundIbkrCaller({ call, isSessionCurrent: () => current, batches, sessionId: "S1" });
  const first = await caller({ tickers: ["aapl"] });
  assert.deepEqual(first.shortlist.map((r) => r.symbol), ["aapl"]);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].symbols, ["AAPL"]);
  assert.equal(batches[0].payload.shortlist.length, 2); // brut conservé pour la classification
  current = false;
  await assert.rejects(() => caller({ tickers: ["MSFT"] }), (error) => error instanceof integrity.IbkrSessionSupersededError);
  assert.equal(batches.length, 1);
  const failing = integrity.createSessionBoundIbkrCaller({
    call: async () => {
      throw new Error("HTTP 502");
    },
    isSessionCurrent: () => true,
    batches,
  });
  await assert.rejects(() => failing({ tickers: ["NVDA"] }), /HTTP 502/);
  assert.equal(batches.at(-1).error.message, "HTTP 502");
  // Conflit d'expiration : retiré de la réponse rendue à la boucle (pas compté dans le critère
  // d'arrêt), conservé brut dans les lots ; la partition globale est celle des lots.
  const exp = "20261211";
  const conflictBatches = [];
  const conflictCaller = integrity.createSessionBoundIbkrCaller({
    call: async () => ({ ok: true, expiration: exp, shortlist: [ibkrRow("AAPL", exp), ibkrRow("MSFT", "20261218")], rejected: [] }),
    isSessionCurrent: () => true,
    batches: conflictBatches,
    sessionId: "S2",
    expectedExpiration: exp,
  });
  const conflictReply = await conflictCaller({ tickers: ["AAPL", "MSFT"] });
  assert.deepEqual(conflictReply.shortlist.map((r) => r.symbol), ["AAPL"]);
  assert.equal(conflictBatches[0].payload.shortlist.length, 2);
  const global = integrity.classifyIbkrVerdicts({ batches: conflictBatches, expectedExpiration: exp });
  assert.equal(global.bySymbol.MSFT.category, "integrityConflict");
  assert.deepEqual(global.retainedSymbols, ["AAPL"]);
});

const EXP_COMPACT = "20261211";
function mergedFor(ibkr, yahoo = yahooRow(ibkr.symbol)) {
  const yahooMapped = { ...yahoo, ticker: yahoo.symbol, price: yahoo.currentPrice };
  return integrity.applyIbkrProvenanceOverlay(
    current.mergeIbkrIntoDashboardCandidate(yahooMapped, ibkr, 0, "2026-12-11"),
    ibkr,
    yahooMapped
  );
}
function validate(ibkr, mergedRow = mergedFor(ibkr), extra = {}) {
  return integrity.validateIbkrRowForSession({
    ibkrRow: ibkr,
    mergedRow,
    sessionId: "S1",
    expirationYmd: "2026-12-11",
    retainedSymbols: new Set([ibkr.symbol]),
    nowMs: FIXTURE_NOW_MS,
    ...extra,
  });
}

test("U8 — validation IBKR : contrats valides, provenance et validité documentées sans heure de marché inventée", () => {
  const ibkr = ibkrRow("AAPL", EXP_COMPACT);
  const result = validate(ibkr);
  assert.equal(result.validated, true, result.reasons.join(","));
  assert.equal(result.quoteType, "unverified", "agrégat de ligne : jamais une preuve");
  assert.equal(result.provenance.quote.admission, "per_contract_tws_callback");
  assert.equal(result.provenance.underlying.value, 77);
  assert.equal(result.provenance.underlying.priceSource, "marketPrice");
  assert.equal(result.provenance.expectedMove.value, 7);
  assert.equal(result.provenance.expectedMove.upperBound, 84);
  assert.equal(result.provenance.expiration.value, EXP_COMPACT);
  assert.equal(result.provenance.marketQuoteTimestamp, null);
  assert.equal(result.provenance.scanCompletedAtKind, "processing_completed");
  // Validité : fin de la séance régulière NY du jour de réception (16:00 NY = 21:00 UTC).
  assert.equal(result.validUntil, "2026-12-08T21:00:00.000Z");
  const safe = result.contracts.SAFE;
  assert.equal(safe.admissible, true, safe.reasons.join(","));
  assert.equal(safe.conId, 700001);
  assert.equal(safe.contractIdentity, "ibkr_conid");
  assert.equal(safe.quoteType, "live");
  assert.equal(safe.quoteTypeEvidence, "tws_market_data_type_callback");
  assert.equal(safe.quoteReceivedAtKind, "client_receipt_ib_async");
  assert.equal(safe.marketQuoteTimestamp, null);
  assert.equal(safe.impliedVolatilitySource, "ibkr_model_greeks");
  assert.ok(Math.abs(safe.spreadPct - (0.036 / 0.918) * 100) < 1e-9);
  assert.equal(result.contracts.AGGRESSIVE.admissible, true);
  assert.ok(Object.isFrozen(result));
  // IV générique du ticker : jamais présentée comme IV de modèle.
  const generic = ibkrRow("AAPL", EXP_COMPACT, {
    safeStrike: { ...ibkrLeg("AAPL", 68, 0.9, 1), impliedVolatilitySource: "ticker.impliedVolatility" },
  });
  assert.equal(validate(generic).contracts.SAFE.impliedVolatilitySource, "ibkr_ticker_generic");
  // Champs Python transmis seulement dans raw (forme réelle du serveur) : lus de la même façon.
  const { underlyingPriceSource, underlyingPriceInput, underlyingQuoteEvidence, quoteWindow, expectedMoveOptions, ...mapped } = ibkr;
  const serverShaped = { ...mapped, raw: { underlyingPriceSource, underlyingPriceInput, underlyingQuoteEvidence, quoteWindow, expectedMoveOptions } };
  assert.equal(validate(serverShaped).validated, true);
});

test("U8b — validation IBKR : chaque information indispensable manquante ou incohérente bloque avec un motif identifiable", () => {
  const exp = EXP_COMPACT;
  const reasonsOf = (ibkr, extra) => validate(ibkr, mergedFor(ibkr), extra).reasons;
  const safeReasons = (ibkr, extra) => validate(ibkr, mergedFor(ibkr), extra).contracts.SAFE.reasons;
  assert.deepEqual(reasonsOf(ibkrRow("AAPL", exp), { sessionId: null }), ["session_missing"]);
  assert.deepEqual(reasonsOf(ibkrRow("AAPL", exp), { retainedSymbols: new Set(["MSFT"]) }), ["verdict_not_confirmed"]);
  assert.ok(reasonsOf(ibkrRow("AAPL", null)).includes("expiration_missing"));
  assert.ok(reasonsOf(ibkrRow("AAPL", "20261218")).includes("expiration_mismatch"));
  assert.ok(reasonsOf(ibkrRow("AAPL", exp, { dataTradable: false })).includes("ibkr_data_not_tradable"));
  assert.ok(reasonsOf(ibkrRow("AAPL", exp, { currentPrice: null, underlyingPrice: null })).includes("underlying_not_ibkr"));
  assert.ok(reasonsOf(ibkrRow("AAPL", exp, { expectedMove: null })).includes("expected_move_not_ibkr"));
  assert.ok(reasonsOf(ibkrRow("AAPL", exp, { lowerBound: null })).includes("expected_move_not_ibkr"));
  assert.ok(reasonsOf(ibkrRow("AAPL", exp, { quoteWindow: null })).includes("quote_window_missing"));
  // Spot issu de la seule clôture précédente.
  assert.ok(reasonsOf(ibkrRow("AAPL", exp, { underlyingPriceSource: "close" })).includes("underlying_close_only"));
  assert.ok(reasonsOf(ibkrRow("AAPL", exp, { underlyingPriceSource: null })).includes("underlying_source_missing"));
  // Ticker initialisé à 1 sans callback TWS : jamais une preuve live.
  const noCallback = ibkrRow("AAPL", exp, {
    underlyingQuoteEvidence: quoteEvidence({ symbol: "AAPL", secType: "STK", bid: 76.95, ask: 77.05, callbacks: [] }),
  });
  assert.ok(reasonsOf(noCallback).includes("underlying_quote_live_unconfirmed"));
  const legNoCallback = { ...ibkrLeg("AAPL", 68, 0.9, 1) };
  legNoCallback.quoteEvidence = { ...legNoCallback.quoteEvidence, marketDataTypeCallbacks: [], marketDataTypeCallbackLast: null };
  assert.ok(safeReasons(ibkrRow("AAPL", exp, { safeStrike: legNoCallback })).includes("quote_live_unconfirmed"));
  // Horodatage absent, invalide, ancien (avant la fenêtre), futur (après la fenêtre), hors séance.
  const withTick = (tickTime) => {
    const leg = ibkrLeg("AAPL", 68, 0.9, 1);
    const { bid, ask } = leg.quoteEvidence.priceEvents;
    leg.quoteEvidence = { ...leg.quoteEvidence, tickTime, priceEvents: { bid: { ...bid, receivedAt: tickTime }, ask: { ...ask, receivedAt: tickTime } } };
    return safeReasons(ibkrRow("AAPL", exp, { safeStrike: leg }));
  };
  assert.ok(withTick(null).includes("quote_timestamp_missing"));
  assert.ok(withTick("hier").includes("quote_timestamp_invalid"));
  assert.ok(withTick("2026-12-08T15:59:00.000Z").includes("quote_timestamp_stale"));
  assert.ok(withTick("2026-12-08T16:00:09.000Z").includes("quote_timestamp_future"));
  // Validation mémorisée après expiration (lendemain : séance du jour de réception terminée).
  assert.ok(reasonsOf(ibkrRow("AAPL", exp), { nowMs: RealDate.parse("2026-12-09T15:00:00.000Z") }).some((r) => r.includes("validation_expired")));
  // Mauvais symbole, droit, échéance, multiplicateur, identité.
  const withContract = (patch) => {
    const leg = ibkrLeg("AAPL", 68, 0.9, 1);
    leg.quoteEvidence = { ...leg.quoteEvidence, contract: { ...leg.quoteEvidence.contract, ...patch } };
    return safeReasons(ibkrRow("AAPL", exp, { safeStrike: leg }));
  };
  assert.ok(withContract({ symbol: "MSFT" }).includes("contract_symbol_mismatch"));
  assert.ok(withContract({ right: "C" }).includes("contract_right_mismatch"));
  assert.ok(withContract({ expiration: "20261218" }).includes("contract_expiration_mismatch"));
  assert.ok(withContract({ multiplier: "10" }).includes("contract_multiplier_mismatch"));
  assert.ok(withContract({ conId: 123 }).includes("contract_identity_mismatch"));
  assert.ok(withContract({ strike: 69 }).includes("contract_strike_mismatch"));
  // Type différé / figé d'un contrat (callback TWS).
  const typed = (callbacks) => {
    const leg = ibkrLeg("AAPL", 68, 0.9, 1);
    leg.quoteEvidence = { ...leg.quoteEvidence, marketDataTypeCallbacks: callbacks, marketDataTypeCallbackLast: callbacks.at(-1) };
    return safeReasons(ibkrRow("AAPL", exp, { safeStrike: leg }));
  };
  assert.ok(typed([3]).includes("quote_delayed"));
  assert.ok(typed([2]).includes("quote_frozen"));
  // Prime ou spread incohérents avec le carnet du contrat (cas SOL : bid 1,10 / ask 2, prime 1,60, spread 1 %).
  const incoherent = { ...ibkrLeg("AAPL", 68, 1.1, 1), ask: 2, primeUsed: 1.6, spreadPct: 0.01 };
  incoherent.quoteEvidence = { ...incoherent.quoteEvidence, ask: 2 };
  const incoherentReasons = safeReasons(ibkrRow("AAPL", exp, { safeStrike: incoherent }));
  assert.ok(incoherentReasons.includes("premium_not_contract_bid"));
  assert.ok(incoherentReasons.includes("spread_incoherent"));
  // Carnet croisé (bid 1,00 / ask 0,90).
  const crossed = { ...ibkrLeg("AAPL", 71, 1.0, 2), ask: 0.9 };
  crossed.quoteEvidence = { ...crossed.quoteEvidence, ask: 0.9 };
  assert.ok(validate(ibkrRow("AAPL", exp, { aggressiveStrike: crossed })).contracts.AGGRESSIVE.reasons.includes("book_crossed"));
  // Aucun contrat principal admissible : ligne non validée, motif du contrat conservé.
  const bothDelayed = ibkrRow("AAPL", exp, {
    safeStrike: { ...ibkrLeg("AAPL", 68, 0.9, 1), quoteEvidence: { ...ibkrLeg("AAPL", 68, 0.9, 1).quoteEvidence, marketDataTypeCallbacks: [3], marketDataTypeCallbackLast: 3 } },
    aggressiveStrike: { ...ibkrLeg("AAPL", 71, 1.2, 2), quoteEvidence: { ...ibkrLeg("AAPL", 71, 1.2, 2).quoteEvidence, marketDataTypeCallbacks: [3], marketDataTypeCallbackLast: 3 } },
  });
  assert.deepEqual(reasonsOf(bothDelayed), ["no_admissible_primary_contract", "contract:quote_delayed"]);
  // Valeur consommée d'une jambe qui ne correspond plus à la cotation du contrat (substitution).
  const ibkr = ibkrRow("AAPL", exp);
  const tampered = mergedFor(ibkr);
  tampered.safeStrike = { ...tampered.safeStrike, bid: 0.8 };
  assert.ok(validate(ibkr, tampered).contracts.SAFE.reasons.includes("consumed_book_not_contract"));
  const yahooSpot = { ...mergedFor(ibkr), price: 50 };
  assert.ok(validate(ibkr, yahooSpot).reasons.includes("underlying_value_not_from_ibkr"));
  // Expected move : composante différée ou prime non issue d'un mid courant.
  const emDelayed = ibkrRow("AAPL", exp, {
    expectedMoveOptions: [
      { ...emLeg("AAPL", exp, "atm_call", "C", 77, 2.1, 800001), primeReason: "close" },
      emLeg("AAPL", exp, "atm_put", "P", 77, 2.0, 800002),
    ],
  });
  assert.ok(reasonsOf(emDelayed).includes("expected_move_atm_call:expected_move_component_not_mid"));
  assert.ok(reasonsOf(ibkrRow("AAPL", exp, { expectedMoveOptions: [] })).includes("expected_move_evidence_missing"));
});

test("U9 — surcouche de provenance : aucune valeur Yahoo ne remplace silencieusement une valeur IBKR absente", () => {
  const ibkr = ibkrRow("AAPL", EXP_COMPACT, { currentPrice: null, underlyingPrice: null, expectedMove: null, lowerBound: null });
  const row = mergedFor(ibkr);
  assert.equal(row.currentPrice, null);
  assert.equal(row.underlyingPrice, null);
  assert.equal(row.expectedMove, null);
  assert.equal(row.lowerBound, null);
  assert.equal(row.yahooReference.currentPrice, 50);
  assert.equal(row.yahooReference.source, "yahoo");
  assert.equal(row.ivSource, "yahoo");
  const full = mergedFor(ibkrRow("AAPL", EXP_COMPACT));
  assert.equal(full.currentPrice, 77);
  assert.equal(full.lowerBound, 70);
  assert.equal(full.premium, "0.90");
  // Prime IBKR absente : étiquette « — », jamais l'étiquette de prime Yahoo.
  const overlay = integrity.applyIbkrProvenanceOverlay(
    { premium: "0.80", safeStrike: { premiumUsed: null }, aggressiveStrike: null },
    ibkrRow("AAPL", EXP_COMPACT),
    yahooRow("AAPL")
  );
  assert.equal(overlay.premium, "—");
  const legacyMerged = current.mergeIbkrIntoDashboardCandidate(
    { ...yahooRow("AAPL"), ticker: "AAPL", premium: "0.80" },
    { symbol: "AAPL", expiration: EXP_COMPACT, safeStrike: null, aggressiveStrike: null },
    0,
    "2026-12-11"
  );
  assert.equal(legacyMerged.premium, "0.80", "fonction protégée inchangée : repli Yahoo interne conservé");
  assert.equal(
    integrity.applyIbkrProvenanceOverlay(legacyMerged, { symbol: "AAPL" }, yahooRow("AAPL")).premium,
    "—",
    "la surcouche Lot B retire le repli Yahoo de l'étiquette"
  );
});

test("P2 — identité, carnet du spot et prime des seuls intrants Expected Move utilisés", () => {
  const row = ibkrRow("AAPL", EXP_COMPACT);
  assert.equal(validate(row).validated, true);
  for (const conId of [null, 0]) {
    const safeStrike = { ...row.safeStrike, conId, quoteEvidence: {
      ...row.safeStrike.quoteEvidence, contract: { ...row.safeStrike.quoteEvidence.contract, conId },
    } };
    const check = validate({ ...row, safeStrike });
    assert.ok(check.contracts.SAFE.reasons.includes("contract_conid_invalid"));
    assert.equal(check.contracts.AGGRESSIVE.admissible, true);
  }
  const crossed = { ...row.underlyingQuoteEvidence, bid: 77.05, ask: 76.95 };
  assert.ok(validate({ ...row, underlyingQuoteEvidence: crossed }).reasons.includes("underlying_book_crossed"));
  assert.ok(validate({ ...row, currentPrice: 80, underlyingPrice: 80 }).reasons.includes("underlying_value_not_from_evidence"));
  const [call, put] = row.expectedMoveOptions;
  const unused = { ...withCallbacks(emLeg("AAPL", EXP_COMPACT, "strangle1_call", "C", 79, 2.1, 810003), [3]), usedInExpectedMove: false };
  assert.equal(validate({ ...row, expectedMoveOptions: [call, put, unused] }).validated, true);
  assert.ok(validate({ ...row, expectedMoveOptions: [{ ...call, primeUsed: call.mid + 0.01 }, put, unused] })
    .reasons.includes("expected_move_atm_call:expected_move_component_not_mid"));
  assert.equal(integrity.resolveR1LegVeto({ earningsDaysUntil: "0x3" }, "AGGRESSIVE").veto, false);
  assert.equal(integrity.resolveR1LegVeto({ earningsDaysUntil: "3" }, "AGGRESSIVE").veto, true);
});

test("P2 — preuve du sous-jacent contradictoire dans les deux ordres et enveloppes sans provenance IBKR valide", () => {
  const make = () => ibkrResponse({ expiration: EXP_COMPACT, tickers: ["AAPL"] }, { retained: ["AAPL"] });
  const classify = (payload) => integrity.classifyIbkrVerdicts({ batches: [{ symbols: ["AAPL"], payload }], expectedExpiration: EXP_COMPACT });
  const single = make();
  assert.equal(classify(single).bySymbol.AAPL.category, "confirmedRetained");
  const nominal = single.shortlist[0];
  const contradictory = { ...nominal, underlyingQuoteEvidence: { ...nominal.underlyingQuoteEvidence, marketDataTypeCallbacks: [3] } };
  for (const shortlist of [[nominal, contradictory], [contradictory, nominal]]) {
    assert.equal(classify({ ...single, shortlist }).bySymbol.AAPL.category, "integrityConflict");
  }
  for (const expiration of [null, "20260230", "garbage"]) {
    assert.equal(classify({ ...make(), expiration }).bySymbol.AAPL.reason, "envelope_expiration_invalid");
  }
  assert.equal(classify({ ...make(), source: "Yahoo" }).bySymbol.AAPL.reason, "envelope_source_invalid");
});

// ===========================================================================
// S — sessions et concurrence (vrai composant)
// ===========================================================================
const allRetained = (body) => ibkrResponse(body, { retained: body.tickers.map(up) });

test("S1 — deux scans successifs : lignes, archives et identifiants appartiennent chacun à sa session", async () => {
  const second = ["TSLA", "INTC", "QCOM"].map(yahooRow);
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10, second], ibkr: allRetained });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor(), routes }, async (h) => {
    await h.refresh();
    const s1 = h.scanSession();
    assert.equal(s1.status, integrity.SCAN_DATA_STATUS.VALIDATED);
    await h.refresh();
    const s2 = h.scanSession();
    assert.notEqual(s1.id, s2.id);
    const items = h.tableItems();
    assert.deepEqual(items.map((r) => r.ticker).sort(), ["INTC", "QCOM", "TSLA"]);
    for (const row of items) {
      assert.equal(row.scanSessionId, s2.id);
      assert.equal(row.ibkrValidation.sessionId, s2.id);
      assert.equal(row.actionability.actionable, true);
    }
    const archivedIds = record.archives.map((a) => a.scanSessionId);
    assert.deepEqual(archivedIds, [s1.id, s2.id]);
    assert.deepEqual(h.errors, []);
  });
});

async function scanTwoWithPendingYahoo(bundle) {
  const gate = deferred();
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10, () => gate.promise],
    ibkr: (body) => ibkrResponse(body, { retained: ["AAPL", "MSFT"] }),
  });
  return withHarness({ bundle, storage: storageFor(), routes }, async (h) => {
    await h.refresh();
    const before = { result: (await h.ibkrPanelProps()).result, rejects: [...h.comboProps().ibkrRejectedSymbols] };
    const pending = h.startRefresh();
    await h.waitFor(() => record.yahooBodies.length === 2, "second Yahoo");
    for (let index = 0; index < 10; index += 1) await h.tick();
    const during = {
      result: (await h.ibkrPanelProps()).result,
      rejects: [...h.comboProps().ibkrRejectedSymbols],
      comboCandidates: h.comboProps().candidates.length,
      status: h.scanSession()?.status ?? null,
    };
    gate.resolve(YAHOO_10);
    await pending;
    await h.settle();
    return { before, during };
  });
}

test("S2 — au lancement, résultat et rejets IBKR de la session précédente retirés (référence : conservés)", async () => {
  const run = await scanTwoWithPendingYahoo(CURRENT_BUNDLE);
  assert.ok(run.before.result && run.before.rejects.length === 8);
  assert.equal(run.during.result, null);
  assert.deepEqual(run.during.rejects, []);
  assert.equal(run.during.comboCandidates, 0);
  assert.equal(run.during.status, integrity.SCAN_DATA_STATUS.RUNNING);
});

test("S2-ref — défaut reproduit sur 68250b88 : IBKR et rejets du scan précédent visibles pendant le nouveau scan", { skip: NO_REF }, async () => {
  const run = await scanTwoWithPendingYahoo(REFERENCE_BUNDLE);
  assert.ok(run.during.result, "résultat IBKR du scan 1 encore exposé");
  assert.equal(run.during.rejects.length, 8);
  assert.ok(run.during.comboCandidates > 0, "Combos alimentés pendant la phase Yahoo");
});

async function lateYahooAfterExpirationRoundTrip(bundle) {
  const gate = deferred();
  const { routes, record } = makeRoutes({ yahoo: [() => gate.promise], ibkr: allRetained });
  return withHarness({ bundle, storage: storageFor(), routes }, async (h) => {
    const pending = h.startRefresh();
    await h.waitFor(() => record.yahooBodies.length === 1, "Yahoo envoyé");
    const expA = record.yahooBodies[0].expiration;
    const expB = nextWeek(expA);
    h.setStateWhere((v) => v === expA, expB, "selectedExpiration A");
    await h.waitFor(() => h.logs.some((e) => e.args[0] === "[SCAN_SESSION_INVALIDATED]") || bundle === REFERENCE_BUNDLE, "invalidation");
    await h.tick();
    await h.tick();
    h.setStateWhere((v) => v === expB, expA, "selectedExpiration B");
    await h.tick();
    await h.tick();
    gate.resolve(YAHOO_10);
    await pending;
    await h.settle();
    return {
      ibkrCalls: record.ibkrBodies.length,
      sessionRows: h.tableItems().filter((r) => r.scanSessionId).map((r) => r.ticker),
      actionable: h.tableItems().filter((r) => r.actionability?.actionable).length,
      status: h.scanSession()?.status ?? null,
      errors: h.errors,
    };
  });
}

test("S3 — réponse Yahoo tardive après changement d'échéance A→B→A : ignorée, session invalidée, aucun IBKR", async () => {
  const run = await lateYahooAfterExpirationRoundTrip(CURRENT_BUNDLE);
  assert.equal(run.ibkrCalls, 0);
  assert.deepEqual(run.sessionRows, [], "aucune ligne de la réponse tardive adoptée");
  assert.equal(run.actionable, 0);
  assert.equal(run.status, integrity.SCAN_DATA_STATUS.INVALIDATED);
});

test("S3-ref — défaut reproduit sur 68250b88 : la réponse Yahoo tardive est adoptée et IBKR lancé", { skip: NO_REF }, async () => {
  const run = await lateYahooAfterExpirationRoundTrip(REFERENCE_BUNDLE);
  assert.ok(run.ibkrCalls > 0);
});

async function lateIbkrAfterExpirationRoundTrip(bundle) {
  const gate = deferred();
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10],
    batchSize: 5,
    ibkr: async (body, index) => {
      if (index === 1) await gate.promise;
      return allRetained(body);
    },
  });
  return withHarness({ bundle, storage: storageFor({ journal: "200" }), routes }, async (h) => {
    const pending = h.startRefresh();
    await h.waitFor(() => record.ibkrBodies.length === 1, "premier lot IBKR");
    const expA = record.yahooBodies[0].expiration;
    const expB = nextWeek(expA);
    h.setStateWhere((v) => v === expA, expB, "selectedExpiration A");
    await h.tick();
    await h.tick();
    h.setStateWhere((v) => v === expB, expA, "selectedExpiration B");
    await h.tick();
    await h.tick();
    gate.resolve();
    await pending;
    await h.settle();
    return {
      batchesSent: record.ibkrBodies.length,
      ibkrRows: h.tableItems().filter((r) => r.optionsSource === "IBKR live").length,
      status: h.scanSession()?.status ?? null,
      journal: record.journal.length,
      archives: record.archives.length,
    };
  });
}

test("S4 — réponse IBKR tardive après changement d'échéance : ignorée, aucun lot supplémentaire, ni journal ni archive", async () => {
  const run = await lateIbkrAfterExpirationRoundTrip(CURRENT_BUNDLE);
  assert.equal(run.batchesSent, 1);
  assert.equal(run.ibkrRows, 0);
  assert.equal(run.status, integrity.SCAN_DATA_STATUS.INVALIDATED);
  assert.equal(run.journal, 0);
  assert.equal(run.archives, 0);
});

test("S4-ref — défaut reproduit sur 68250b88 : lot suivant envoyé et résultat périmé appliqué", { skip: NO_REF }, async () => {
  const run = await lateIbkrAfterExpirationRoundTrip(REFERENCE_BUNDLE);
  assert.equal(run.batchesSent, 2);
  assert.ok(run.ibkrRows > 0);
});

async function depthChangeDuringYahoo(bundle) {
  const gate = deferred();
  const rows = sym("DP", 1, 40).map(yahooRow);
  const { routes, record } = makeRoutes({ yahoo: [() => gate.promise, rows], ibkr: allRetained });
  return withHarness({ bundle, storage: storageFor({ topN: 40, depth: 17 }), routes }, async (h) => {
    const pending = h.startRefresh();
    await h.waitFor(() => record.yahooBodies.length === 1, "Yahoo envoyé");
    h.setStateWhere((v) => v === 17 || v === "17", 33, "ibkrAutoMaxTickers");
    await h.tick();
    await h.tick();
    gate.resolve(rows);
    await pending;
    await h.settle();
    const first = record.ibkrBodies.flatMap((b) => b.tickers).length;
    const firstDepth = record.ibkrBodies[0]?.auditDepth;
    const firstSession = h.scanSession();
    await h.refresh();
    const second = record.ibkrBodies.slice(1).flatMap((b) => b.tickers).length;
    return { first, firstDepth, second, firstSession };
  });
}

test("S5 — Depth modifiée pendant le scan : appliquée au scan suivant seulement", async () => {
  const run = await depthChangeDuringYahoo(CURRENT_BUNDLE);
  assert.equal(run.first, 17);
  assert.equal(run.firstDepth, 17);
  assert.equal(run.firstSession.params.frozenIbkrConfig.ibkrAutoMaxTickers, 17);
  assert.equal(run.second, 33);
});

test("S5-ref — défaut reproduit sur 68250b88 : la Depth du rendu courant s'applique au scan en cours", { skip: NO_REF }, async () => {
  const run = await depthChangeDuringYahoo(REFERENCE_BUNDLE);
  assert.equal(run.first, 33);
});

test("S6 — Pool modifié pendant le scan : paramètres figés, aucun ETF épinglé Research ajouté au scan en cours", async () => {
  const gate = deferred();
  const { routes, record } = makeRoutes({ yahoo: [() => gate.promise], ibkr: allRetained });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor(), routes }, async (h) => {
    const pending = h.startRefresh();
    await h.waitFor(() => record.yahooBodies.length === 1, "Yahoo envoyé");
    h.setStateWhere((v) => v === "strict_watchlist", "research_expanded", "preIbkrPoolMode");
    await h.tick();
    gate.resolve(YAHOO_10);
    await pending;
    await h.settle();
    const sent = record.ibkrBodies.flatMap((b) => b.tickers);
    assert.deepEqual([...sent].sort(), [...LIQUID].sort());
    assert.equal(h.scanSession().params.poolMode, "strict_watchlist");
    assert.ok(!sent.includes("TQQQ"));
  });
});

test("S7 — double clic : une seule session, un seul appel Yahoo", async () => {
  const gate = deferred();
  const { routes, record } = makeRoutes({ yahoo: [() => gate.promise, YAHOO_10], ibkr: allRetained });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor(), routes }, async (h) => {
    const first = h.startRefresh();
    await h.waitFor(() => record.yahooBodies.length === 1, "Yahoo envoyé");
    const sessionId = h.scanSession()?.id;
    await h.startRefresh();
    assert.equal(record.yahooBodies.length, 1);
    assert.ok(h.logs.some((e) => String(e.args[0]).startsWith("[REFRESH_GUARD]")));
    gate.resolve(YAHOO_10);
    await first;
    await h.settle();
    assert.equal(h.scanSession().id, sessionId);
    assert.equal(record.yahooBodies.length, 1);
  });
});

async function manualDuringAuto(bundle) {
  const gate = deferred();
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10, () => gate.promise],
    ibkr: allRetained,
  });
  return withHarness({ bundle, storage: storageFor(), routes }, async (h) => {
    await h.refresh();
    const autoCalls = record.ibkrBodies.length;
    const pending = h.startRefresh();
    await h.waitFor(() => record.yahooBodies.length === 2, "Yahoo 2 envoyé");
    await h.startManualIbkr();
    await h.tick();
    const manualCallsDuringAuto = record.ibkrBodies.length - autoCalls;
    gate.resolve(YAHOO_10);
    await pending;
    await h.settle();
    return { manualCallsDuringAuto, logs: h.logs };
  });
}

test("S8a — panneau manuel pendant un scan automatique : refusé, aucune requête IBKR manuelle", async () => {
  const run = await manualDuringAuto(CURRENT_BUNDLE);
  assert.equal(run.manualCallsDuringAuto, 0);
});

test("S8a-ref — défaut reproduit sur 68250b88 : la requête manuelle part pendant le scan automatique", { skip: NO_REF }, async () => {
  const run = await manualDuringAuto(REFERENCE_BUNDLE);
  assert.equal(run.manualCallsDuringAuto, 1);
});

test("S8b — panneau manuel : session distincte adoptée seulement en cas de succès ; un échec ne touche pas la session auto", async () => {
  let failManual = true;
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10],
    ibkr: (body, index) => {
      if (index >= 2 && failManual) throw new Error("fixture manual failure");
      return allRetained(body);
    },
  });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor({ journal: "200" }), routes }, async (h) => {
    await h.refresh();
    const auto = h.scanSession();
    assert.equal(auto.status, integrity.SCAN_DATA_STATUS.VALIDATED);
    await h.startManualIbkr();
    await h.settle();
    assert.equal(h.scanSession().id, auto.id, "échec manuel : session auto conservée");
    assert.equal(h.scanSession().status, integrity.SCAN_DATA_STATUS.VALIDATED);
    assert.ok(h.tableItems().every((r) => r.actionability.actionable && r.scanSessionId === auto.id));
    assert.equal((await h.ibkrPanelProps()).error, "fixture manual failure");
    failManual = false;
    await h.startManualIbkr();
    await h.settle();
    const manual = h.scanSession();
    assert.notEqual(manual.id, auto.id);
    assert.equal(manual.kind, "manual");
    assert.match(manual.id, /_\d{3}m/);
    assert.ok(h.tableItems().every((r) => r.scanSessionId === manual.id));
    const journalIds = record.journal.map((j) => j.scanSessionId);
    assert.deepEqual(journalIds, [auto.id, manual.id]);
    assert.equal(record.journal[1].captureSource, "ibkr_manual_final");
  });
});

async function twoScansSameInstant(bundle) {
  const fixed = RealDate.parse("2026-12-08T16:00:00.000Z");
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10, YAHOO_10], ibkr: allRetained });
  return withHarness({ bundle, storage: storageFor(), routes, fixedNow: fixed }, async (h) => {
    await h.refresh();
    await h.refresh();
    return record.archives.map((a) => a.scanSessionId);
  });
}

test("S9 — deux scans au même instant : identifiants de session distincts (archives non écrasées)", async () => {
  const ids = await twoScansSameInstant(CURRENT_BUNDLE);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
});

test("S9-ref — défaut reproduit sur 68250b88 : même identifiant pour deux scans de la même seconde", { skip: NO_REF }, async () => {
  const ids = await twoScansSameInstant(REFERENCE_BUNDLE);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

// ===========================================================================
// V — validation IBKR dans le flux réel
// ===========================================================================
async function validatedScan(bundle, { journal = "200", ibkr = allRetained } = {}) {
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10], ibkr });
  return withHarness({ bundle, storage: storageFor({ journal }), routes }, async (h) => {
    await h.refresh();
    return {
      items: h.tableItems(),
      session: h.scanSession(),
      combo: h.comboProps(),
      record,
      banner: h.byTestId("scan-data-status").map((n) => ({ status: n.props["data-status"], text: textOf(n) })),
      notice: h.byTestId("combos-actionability-notice").length,
      errors: h.errors,
    };
  });
}

test("V1 — contrat IBKR valide : actionnable ; spot, expected move et borne basse proviennent d'IBKR", async () => {
  const run = await validatedScan(CURRENT_BUNDLE);
  assert.deepEqual(run.errors, []);
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.VALIDATED);
  assert.equal(run.items.length, 10);
  for (const row of run.items) {
    assert.equal(row.actionability.actionable, true);
    assert.equal(row.currentPrice, 77);
    assert.equal(row.price, 77);
    assert.equal(row.lowerBound, 70);
    assert.equal(row.expectedMove, 7);
    assert.equal(row.yahooReference.currentPrice, 50);
    assert.equal(row.ivSource, "yahoo");
    // Agrégat de ligne (Ticker.marketDataType) : jamais une preuve ; admission par contrat.
    assert.equal(row.ibkrValidation.quoteType, "unverified");
    assert.equal(row.ibkrValidation.contracts.SAFE.quoteType, "live");
    assert.equal(row.ibkrValidation.contracts.SAFE.admissible, true);
    assert.equal(row.ibkrValidation.contracts.AGGRESSIVE.admissible, true);
    assert.ok(row.ibkrValidation.validUntilMs > FIXTURE_NOW_MS);
  }
  assert.equal(run.combo.candidates.length, 10);
  assert.ok(run.combo.candidates.every((c) => c.executableProjection?.sessionId === run.session.id));
  assert.equal(run.notice, 0);
  assert.equal(run.banner[0].status, "validated");
  assert.match(run.banner[0].text, /10 actionnable\(s\) validée\(s\) IBKR \/ 10 affichée\(s\)/);
  const captured = run.record.journal[0].candidates;
  assert.equal(captured.length, 10);
  assert.ok(captured.every((c) => c.currentPrice === 77 || c.currentPrice == null));
});

test("V1-ref — défaut reproduit sur 68250b88 : la ligne fusionnée IBKR garde spot et borne basse Yahoo", { skip: NO_REF }, async () => {
  const run = await validatedScan(REFERENCE_BUNDLE);
  const row = run.items[0];
  assert.equal(row.price, 77);
  assert.equal(row.currentPrice, 50);
  assert.equal(row.lowerBound, 44);
});

test("V2 — qualités IBKR mixtes : seuls les contrats valides sont actionnables, motif par ligne", async () => {
  const overrides = {
    MSFT: primaryLegsWith([1, 2]), // live puis figé : le dernier callback fait foi
    NVDA: primaryLegsWith([3]), // différé
    META: primaryLegsWith([1], 3), // dernier callback déclaré contradictoire
    AMD: (exp, t) => ({
      underlyingQuoteEvidence: quoteEvidence({ symbol: t, secType: "STK", bid: 76.95, ask: 77.05, conId: 900000, callbacks: [] }),
    }),
    GOOGL: { currentPrice: null, underlyingPrice: null },
    AMZN: { expectedMove: null },
    NFLX: { dataTradable: false },
    AVGO: (exp, t) => ({ safeStrike: { ...ibkrLeg(t, 68, 0.9, 1, exp), bid: null, primeUsed: null }, aggressiveStrike: null }),
  };
  const run = await validatedScan(CURRENT_BUNDLE, {
    ibkr: (body) => ibkrResponse(body, { retained: body.tickers.map(up), overrides }),
  });
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.VALIDATED);
  const bySymbol = Object.fromEntries(run.items.map((r) => [r.ticker, r]));
  const expectations = {
    AAPL: null,
    ORCL: null,
    MSFT: "contract:quote_frozen",
    NVDA: "contract:quote_delayed",
    META: "contract:quote_unknown",
    AMD: "underlying_quote_live_unconfirmed",
    GOOGL: "underlying_not_ibkr",
    AMZN: "expected_move_not_ibkr",
    NFLX: "ibkr_data_not_tradable",
    AVGO: "contract:bid_invalid",
  };
  for (const [symbol, reason] of Object.entries(expectations)) {
    const row = bySymbol[symbol];
    assert.ok(row, symbol);
    if (reason == null) {
      assert.equal(row.actionability.actionable, true, symbol);
    } else {
      assert.equal(row.actionability.actionable, false, symbol);
      assert.ok(row.ibkrValidation.reasons.includes(reason), `${symbol}: ${row.ibkrValidation.reasons}`);
      assert.equal(row.actionability.reason, row.ibkrValidation.reasons[0]);
    }
  }
  assert.equal(bySymbol.GOOGL.currentPrice, null, "pas de spot Yahoo substitué");
  assert.deepEqual(run.combo.candidates.map((r) => r.ticker).sort(), ["AAPL", "ORCL"]);
  assert.deepEqual(run.record.journal[0].candidates.map((c) => c.ticker).sort(), ["AAPL", "ORCL"]);
});

test("V3 — contrat ou échéance incompatible : conflit d'intégrité, ligne retirée ; échéance du payload ≠ session : échec IBKR", async () => {
  const mismatchRow = await validatedScan(CURRENT_BUNDLE, {
    ibkr: (body) => ibkrResponse(body, { retained: body.tickers.map(up), overrides: { MSFT: { expiration: "20991231" } } }),
  });
  assert.ok(!mismatchRow.items.some((r) => r.ticker === "MSFT" && r.optionsSource === "IBKR live"));
  assert.equal(mismatchRow.session.verdicts.counts.integrityConflict, 1);
  assert.equal(mismatchRow.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.equal(mismatchRow.record.journal.length, 0, "Journal POP seulement sur scan validé complet");
  const payloadMismatch = await validatedScan(CURRENT_BUNDLE, {
    ibkr: (body) => ({ ...allRetained(body), expiration: "20991231" }),
  });
  assert.equal(payloadMismatch.session.status, integrity.SCAN_DATA_STATUS.IBKR_FAILED);
  assert.equal(payloadMismatch.session.statusReason, "ibkr_payload_expiration_mismatch");
  assert.ok(payloadMismatch.items.every((r) => r.actionability.actionable === false));
});

test("V4 — verrou IBKR ON : setter jamais appelé, aucune préférence stockée lue ; anciennes clés sans effet", async () => {
  assert.match(CURRENT_SOURCE, /const \[autoIbkrDirectScan, setAutoIbkrDirectScan\] = useState\(true\);/);
  assert.equal((CURRENT_SOURCE.match(/setAutoIbkrDirectScan\(/g) || []).length, 0);
  assert.ok(!/localStorage\.getItem\([^)]*autoIbkr/i.test(CURRENT_SOURCE));
  assert.match(CURRENT_SOURCE, /label="IBKR"\s+value="ON 🔒"/);
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10], ibkr: allRetained });
  const extra = { "wheel.autoIbkrDirectScan": "false", autoIbkrDirectScan: "false", "wheel.ibkrAuto": "off", "wheel.autoIbkr": "0" };
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor({ extra }), routes }, async (h) => {
    await h.refresh();
    assert.equal(record.ibkrBodies.length, 1);
    assert.equal(h.scanSession().params.runIbkr, true);
  });
});

// ===========================================================================
// C — cache et erreurs
// ===========================================================================
async function yahooFailsWithCache(bundle) {
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10, "offline"], ibkr: allRetained });
  return withHarness({ bundle, storage: storageFor({ journal: "200" }), routes }, async (h) => {
    await h.refresh();
    const ibkrBefore = record.ibkrBodies.length;
    const journalBefore = record.journal.length;
    await h.refresh();
    return {
      ibkrAfterFailure: record.ibkrBodies.length - ibkrBefore,
      journalAfterFailure: record.journal.length - journalBefore,
      session: h.scanSession(),
      items: h.tableItems(),
      combo: h.comboProps(),
      text: h.treeText(),
      banner: h.byTestId("scan-data-status").map((n) => n.props["data-status"]),
      notice: h.byTestId("combos-actionability-notice").length,
    };
  });
}

test("C1 — Yahoo échoue avec cache : historique horodaté, non actionnable, cause conservée, aucun IBKR auto", async () => {
  const run = await yahooFailsWithCache(CURRENT_BUNDLE);
  assert.equal(run.ibkrAfterFailure, 0);
  assert.equal(run.journalAfterFailure, 0);
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.HISTORICAL);
  assert.equal(run.session.yahooError, "fixture_yahoo_offline");
  assert.ok(run.session.historical.savedAt);
  assert.ok(run.items.length > 0, "cache consultable");
  assert.ok(run.items.every((r) => r.actionability.actionable === false && r.actionability.reason === "historical_cache"));
  assert.equal(run.combo.candidates.length, 0);
  assert.equal(run.notice, 1);
  assert.deepEqual(run.banner, ["historical"]);
  assert.match(run.text, /Échec Yahoo : fixture_yahoo_offline — affichage du dernier scan Yahoo en cache/);
  assert.match(run.text, /historique et non actionnable/);
});

test("C1-ref — défaut reproduit sur 68250b88 : IBKR auto lancé depuis le cache, cause effacée", { skip: NO_REF }, async () => {
  const run = await yahooFailsWithCache(REFERENCE_BUNDLE);
  assert.ok(run.ibkrAfterFailure > 0);
  assert.ok(!run.text.includes("fixture_yahoo_offline"));
});

test("C2 — Yahoo échoue sans cache : échec Yahoo, message d'origine conservé, aucun IBKR", async () => {
  const { routes, record } = makeRoutes({ yahoo: ["offline"], ibkr: allRetained });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor(), routes }, async (h) => {
    await h.refresh();
    assert.equal(record.ibkrBodies.length, 0);
    assert.equal(h.scanSession().status, integrity.SCAN_DATA_STATUS.YAHOO_FAILED);
    assert.equal(h.scanSession().yahooError, "fixture_yahoo_offline");
    assert.match(h.treeText(), /fixture_yahoo_offline/);
    assert.deepEqual(h.byTestId("scan-data-status").map((n) => n.props["data-status"]), ["yahoo_failed"]);
  });
});

async function yahooOkIbkrFails(bundle) {
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10],
    ibkr: () => {
      throw new Error("fixture IBKR down");
    },
  });
  return withHarness({ bundle, storage: storageFor({ journal: "200" }), routes }, async (h) => {
    await h.refresh();
    return {
      ibkrCalls: record.ibkrBodies.length,
      journal: record.journal.length,
      session: h.scanSession(),
      items: h.tableItems(),
      combo: h.comboProps(),
      panelError: (await h.ibkrPanelProps()).error,
      notice: h.byTestId("combos-actionability-notice").length,
      text: h.treeText(),
    };
  });
}

test("C3 — Yahoo OK puis IBKR en échec : erreur IBKR distincte, lignes Yahoo non actionnables, une seule analyse IBKR", async () => {
  const run = await yahooOkIbkrFails(CURRENT_BUNDLE);
  assert.equal(run.ibkrCalls, 1);
  assert.equal(run.journal, 0);
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.IBKR_FAILED);
  assert.equal(run.session.ibkrError, "fixture IBKR down");
  assert.equal(run.session.yahooError, null);
  assert.equal(run.panelError, "fixture IBKR down");
  assert.ok(run.items.length === 10 && run.items.every((r) => r.actionability.actionable === false));
  assert.ok(run.items.every((r) => r.actionability.reason === "ibkr_failed"));
  assert.equal(run.combo.candidates.length, 0);
  assert.equal(run.notice, 1);
  assert.match(run.text, /Erreur IBKR : fixture IBKR down/);
});

test("C3-ref — défaut reproduit sur 68250b88 : Combos alimentés par des lignes Yahoo seules après échec IBKR", { skip: NO_REF }, async () => {
  const run = await yahooOkIbkrFails(REFERENCE_BUNDLE);
  assert.equal(run.ibkrCalls, 1);
  assert.ok(run.combo.candidates.length > 0);
});

test("C4 — IBKR partiel : réponse manquante = sans verdict, scan incomplet ; lignes validées consultables mais non exécutables, pas de Journal POP", async () => {
  const run = await validatedScan(CURRENT_BUNDLE, {
    ibkr: (body) => ibkrResponse(body, { retained: body.tickers.map(up).filter((t) => t !== "MSFT"), omit: ["MSFT"] }),
  });
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.equal(run.session.statusReason, "ibkr_partial_response");
  assert.equal(run.session.verdicts.counts.noVerdict, 1);
  assert.equal(run.session.actionable, false, "une session incomplète n'est jamais exécutable");
  assert.equal(run.session.transportComplete, true);
  assert.equal(run.session.financialComplete, false);
  const validatedRows = run.items.filter((r) => r.ibkrValidation?.validated === true);
  assert.equal(validatedRows.length, 9, "contrats validés conservés pour consultation");
  for (const row of run.items) {
    assert.equal(row.actionability.actionable, false, row.ticker);
  }
  assert.ok(validatedRows.every((r) => r.actionability.reason === "session_incomplete:ibkr_partial_response"));
  assert.equal(run.combo.candidates.length, 0);
  assert.equal(run.record.journal.length, 0);
  assert.equal(run.record.archives.length, 1);
  const meta = run.record.archives[0].metadata.integrity;
  assert.equal(meta.status, "incomplete");
  assert.equal(meta.executable, false);
  assert.equal(meta.financialComplete, false);
  assert.equal(meta.transportRetainedCount, 9);
  assert.equal(run.banner[0].status, "incomplete");
  assert.match(run.banner[0].text, /Scan incomplet — non exécutable/);
});

async function unexpectedIbkrStageException(bundle) {
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10, YAHOO_10], ibkr: allRetained });
  return withHarness({ bundle, storage: storageFor(), routes }, async (h) => {
    await h.refresh(); // scan 1 : crée le cache LAST_GOOD
    const sendsBefore = h.logged("[IBKR_AUTO_SEND]").length;
    const callsBefore = record.ibkrBodies.length;
    // Injection de faute : exception inattendue levée dans l'étape IBKR, hors de son try interne
    // (même instruction console.warn("[IBKR_AUTO_SEND]") dans les deux versions), une seule fois.
    const capturedWarn = console.warn;
    let injected = false;
    console.warn = (...args) => {
      capturedWarn(...args);
      if (!injected && args[0] === "[IBKR_AUTO_SEND]") {
        injected = true;
        throw new Error("fixture unexpected IBKR stage exception");
      }
    };
    await h.refresh();
    return {
      sends: h.logged("[IBKR_AUTO_SEND]").length - sendsBefore,
      calls: record.ibkrBodies.length - callsBefore,
      session: h.scanSession(),
    };
  });
}

test("C5 — exception inattendue dans l'étape IBKR : aucune seconde analyse IBKR, échec IBKR explicite", async () => {
  const run = await unexpectedIbkrStageException(CURRENT_BUNDLE);
  assert.equal(run.sends, 1);
  assert.equal(run.calls, 0);
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.IBKR_FAILED);
  assert.equal(run.session.statusReason, "ibkr_stage_exception");
  assert.equal(run.session.ibkrError, "fixture unexpected IBKR stage exception");
});

test("C5-ref — défaut reproduit sur 68250b88 : l'exception bascule vers le cache et relance une seconde analyse IBKR", { skip: NO_REF }, async () => {
  const run = await unexpectedIbkrStageException(REFERENCE_BUNDLE);
  assert.equal(run.sends, 2);
  assert.equal(run.calls, 1);
});

test("C6 — timeout IBKR global sous HTTP 200 : scan incomplet, cause conservée, rien d'exécutable, pas de Journal POP ; archive marquée incomplète", async () => {
  const run = await validatedScan(CURRENT_BUNDLE, {
    ibkr: (body) => ({ ...allRetained(body), warnings: ["ibkr_shadow_batch_timeout"] }),
  });
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.equal(run.session.statusReason, "ibkr_batch_timeout");
  assert.equal(run.session.actionable, false);
  assert.equal(run.session.transportComplete, false);
  assert.ok(run.session.verdicts.batchFailureCauses.includes("batch_timeout"));
  assert.ok(run.items.every((r) => r.actionability.actionable === false));
  assert.equal(run.combo.candidates.length, 0);
  assert.equal(run.record.journal.length, 0);
  assert.equal(run.record.archives.length, 1, "archive écrite, jamais présentée comme validée");
  const meta = run.record.archives[0].metadata.integrity;
  assert.equal(meta.status, "incomplete");
  assert.equal(meta.statusReason, "ibkr_batch_timeout");
  assert.equal(meta.executable, false);
  assert.equal(meta.transportComplete, false);
});

test("C7 — Yahoo seul (runIbkr false) : jamais présenté comme validé, aucun Journal POP", async () => {
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10], ibkr: allRetained });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor({ journal: "200" }), routes }, async (h) => {
    await h.refresh({ runIbkr: false });
    assert.equal(record.ibkrBodies.length, 0);
    assert.equal(record.journal.length, 0);
    assert.equal(h.scanSession().status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
    assert.equal(h.scanSession().statusReason, "ibkr_not_run");
    assert.ok(h.tableItems().every((r) => r.actionability.actionable === false));
    assert.equal(record.archives[0].metadata.integrity.status, "incomplete");
  });
});

test("P4 — zéro retenu : les rejets financiers et les erreurs techniques sont archivés séparément", async () => {
  for (const technical of [false, true]) {
    const { routes, record } = makeRoutes({ yahoo: [YAHOO_10], ibkr: (body) => ibkrResponse(body, {
      status: technical ? Object.fromEntries(body.tickers.map((ticker) => [ticker, "error"])) : {},
    }) });
    await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor({ journal: "200" }), routes }, async (h) => {
      await h.refresh();
      assert.equal(record.journal.length, 0);
      assert.equal(record.archives.length, 1);
      const archive = record.archives[0].metadata.integrity;
      assert.equal(archive.status, technical ? "ibkr_failed" : "validated");
      assert.equal(archive.executable, false);
      assert.equal(archive.verdicts.counts.confirmedRetained, 0);
      assert.equal(archive.verdicts.counts.confirmedFinancialRejected, technical ? 0 : 10);
      assert.equal(archive.verdicts.counts.error, technical ? 10 : 0);
      assert.equal(archive.verdicts.counters.analyzed, technical ? 0 : 10);
      assert.ok(h.tableItems().every((item) => item.actionability.actionable === false));
    });
  }
});

test("C7-ref — défaut reproduit sur 68250b88 : le chemin Yahoo seul capturait le Journal POP", { skip: NO_REF }, async () => {
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10], ibkr: allRetained });
  await withHarness({ bundle: REFERENCE_BUNDLE, storage: storageFor({ journal: "200" }), routes }, async (h) => {
    await h.refresh({ runIbkr: false });
    assert.equal(record.ibkrBodies.length, 0);
    assert.equal(record.journal.length, 1);
  });
});

// ===========================================================================
// K — compteurs et partition dans le flux réel
// ===========================================================================
async function sixCategoryScan(bundle) {
  const spec = {
    retained: ["AAPL", "ORCL"],
    status: { NVDA: "error", AMD: "timeout" },
    omit: ["META"],
    conflict: ["GOOGL"],
    extraShortlist: ["ZZZZ"],
  };
  const tickers = ["AAPL", "MSFT", "NVDA", "AMD", "META", "GOOGL", "ORCL"];
  const { routes, record } = makeRoutes({ yahoo: [tickers.map(yahooRow)], ibkr: (body) => ibkrResponse(body, spec) });
  return withHarness({ bundle, storage: storageFor({ depth: 10 }), routes }, async (h) => {
    await h.refresh();
    return {
      record,
      session: h.scanSession(),
      result: (await h.ibkrPanelProps()).result,
      tickers: h.tableItems().map((r) => r.ticker),
      combo: h.comboProps().candidates.map((r) => r.ticker),
    };
  });
}

test("K1 — six catégories exactes, sans double compte ; symbole inattendu exclu et signalé à part", async () => {
  const run = await sixCategoryScan(CURRENT_BUNDLE);
  const v = run.result.integrity.verdicts;
  assert.equal(v.transmittedCount, 7);
  assert.deepEqual(v.counts, {
    confirmedRetained: 2,
    confirmedFinancialRejected: 1,
    error: 1,
    timeout: 1,
    noVerdict: 1,
    integrityConflict: 1,
  });
  assert.equal(Object.values(v.counts).reduce((a, b) => a + b, 0), v.transmittedCount);
  assert.equal(v.partitionValid, true);
  assert.deepEqual(v.unexpected, ["ZZZZ"]);
  assert.ok(!run.tickers.includes("ZZZZ"));
  assert.deepEqual(v.counters, { attempted: 7, receptionAttested: 7, verdictObserved: 6, analyzed: 3 });
  // 2 retenus + erreurs + timeouts + conflit : incomplet, rien d'exécutable (correctif SOL).
  assert.deepEqual(run.combo, []);
  assert.deepEqual(run.session.verdicts, v);
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.equal(run.session.actionable, false);
  assert.ok(run.tickers.includes("AAPL") && run.tickers.includes("ORCL"), "lignes consultables");
  assert.equal(run.record.archives[0].metadata.integrity.verdicts.unexpectedCount, 1);
  assert.equal(run.record.archives[0].metadata.integrity.status, "incomplete");
});

test("K1-ref — défaut reproduit sur 68250b88 : le symbole inattendu est affiché et le conflit retenu", { skip: NO_REF }, async () => {
  const run = await sixCategoryScan(REFERENCE_BUNDLE);
  assert.ok(run.tickers.includes("ZZZZ"));
  assert.ok(run.combo.includes("GOOGL") || run.tickers.includes("GOOGL"));
});

test("K2 — plafond IBKR respecté ; validés et affichés distingués dans le bandeau", async () => {
  const rows = sym("CP", 1, 25).map(yahooRow);
  const { routes, record } = makeRoutes({
    yahoo: [rows],
    ibkr: (body) => ibkrResponse(body, { retained: body.tickers.map(up), overrides: { CP02: primaryLegsWith([2]) } }),
  });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor({ topN: 25, depth: 10 }), routes }, async (h) => {
    await h.refresh();
    const sent = record.ibkrBodies.flatMap((b) => b.tickers);
    assert.equal(sent.length, 10);
    assert.equal((await h.ibkrPanelProps()).result.integrity.verdicts.transmittedCount, 10);
    const banner = h.byTestId("scan-data-status").map(textOf)[0];
    assert.match(banner, /10 transmis · 10 réception attestée · 10 verdict observé · 10 analysés \(démontré\) · 10 retenus/);
    const validatedCount = h.comboProps().candidates.length;
    const displayed = h.tableItems().length;
    assert.ok(validatedCount < displayed, `${validatedCount} < ${displayed}`);
    assert.match(banner, new RegExp(`${validatedCount} actionnable\\(s\\) validée\\(s\\) IBKR / ${displayed} affichée\\(s\\)`));
  });
});

// ===========================================================================
// P — consommateurs
// ===========================================================================
function topCard(extra = {}) {
  const leg = { ticker: "TQQQ", symbol: "TQQQ", strike: 90, weeklyYield: 0.6, spreadPct: null, liquidity: { spreadPct: null },
    bid: 0.54, ask: 0.58, mid: 0.56, premiumUsed: 0.54, popProfitEstimated: 0.9, distancePct: -8, expiration: "2026-11-20",
    dteDays: 3, right: "PUT", conId: 9000, quoteSource: "IBKR", marketDataType: "live" };
  return { ticker: "TQQQ", safeStrike: leg, ...extra };
}

test("P1 — Top exécutables (Top Wheel) : exige la validation IBKR de la session ET un contrat principal admissible ; sinon surveillance", () => {
  assert.equal(current.getCreamQualityBucket(topCard()).bucket, "topExecutable", "sans drapeau : sémantique R1 inchangée");
  // Ligne actionnable mais contrat principal sans validation : surveillance.
  const noContract = current.getCreamQualityBucket(topCard({ actionability: { actionable: true } }));
  assert.equal(noContract.bucket, "watchOnly");
  assert.deepEqual(noContract.reasons, ["contrat SAFE non admissible : contrat_non_admissible"]);
  const future = RealDate.now() + 3_600_000;
  const validation = (safe) => ({
    validated: true,
    sessionId: "S1",
    validUntilMs: future,
    contracts: { SAFE: safe, AGGRESSIVE: { admissible: false, reasons: ["contract_missing"] } },
    putCandidates: [],
  });
  const card = (safe, actionability = { actionable: true }) => topCard({ actionability, ibkrValidation: validation(safe) });
  const admissible = { admissible: true, strike: 90, conId: 9000, bid: 0.54, ask: 0.58, premium: 0.54, validUntilMs: future, reasons: [] };
  assert.equal(current.getCreamQualityBucket(card(admissible)).bucket, "topExecutable");
  const delayed = current.getCreamQualityBucket(card({ admissible: false, strike: 90, validUntilMs: null, reasons: ["quote_delayed"] }));
  assert.equal(delayed.bucket, "watchOnly");
  assert.deepEqual(delayed.reasons, ["contrat SAFE non admissible : quote_delayed"]);
  // Contrat validé à un autre strike que la jambe consommée : jamais exécutable.
  assert.equal(current.getCreamQualityBucket(card({ ...admissible, strike: 95 })).bucket, "watchOnly");
  // Validation mémorisée expirée au moment de l'évaluation.
  assert.equal(current.getCreamQualityBucket(card(admissible, { actionable: true, atMs: future + 1 })).bucket, "watchOnly");
  const blocked = current.getCreamQualityBucket(topCard({ actionability: { actionable: false, reason: "ibkr_failed" } }));
  assert.equal(blocked.bucket, "watchOnly");
  assert.deepEqual(blocked.reasons, ["non validé IBKR : ibkr_failed"]);
  const badge = current.getIbkrActionabilityStatus({ actionability: { actionable: false, reason: "historical_cache" } });
  assert.equal(badge.label, "Non validé IBKR");
  assert.equal(badge.reason, "historical_cache");
  if (reference) {
    assert.equal(
      reference.getCreamQualityBucket(topCard({ actionability: { actionable: false, reason: "ibkr_failed" } })).bucket,
      "topExecutable",
      "référence : aucune barrière de validation"
    );
  }
});

test("P2 — Journal POP : lignes validées de la session seulement, rejets de cette session, identifiant de session", async () => {
  const run = await validatedScan(CURRENT_BUNDLE, {
    ibkr: (body) => ibkrResponse(body, { retained: body.tickers.map(up).filter((t) => t !== "NFLX") }),
  });
  assert.equal(run.record.journal.length, 1);
  const body = run.record.journal[0];
  assert.equal(body.scanSessionId, run.session.id);
  assert.equal(body.captureSource, "ibkr_auto_final");
  assert.ok(!body.candidates.some((c) => c.ticker === "NFLX"));
  assert.equal(body.candidates.length, 9);
});

test("P3 — archives : intégrité de la session jointe ; archive d'une session remplacée abandonnée", async () => {
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10, YAHOO_10], ibkr: allRetained });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor(), routes }, async (h) => {
    await h.callback("[REFRESH_GUARD]")();
    const first = h.scanSession()?.id ?? null;
    const secondRun = h.startRefresh(); // remplace la session avant l'archive différée du scan 1
    await secondRun;
    await h.settle();
    const second = h.scanSession().id;
    assert.ok(h.logged("[SCAN_FUNNEL_ARCHIVE_SKIP]").some((entry) => entry.reason === "session_superseded"));
    assert.deepEqual(record.archives.map((a) => a.scanSessionId), [second]);
    assert.notEqual(first, second);
    const meta = record.archives[0].metadata.integrity;
    assert.equal(meta.status, "validated");
    assert.equal(meta.verdicts.transmittedCount, 10);
    assert.equal(meta.validatedDisplayedCount, 10);
  });
});

test("P4 — affichage React réel (react-dom/server) : IV étiquetée Yahoo, partition dans le panneau IBKR", () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const ibkr = ibkrRow("AAPL", EXP_COMPACT);
  const row = { ...mergedFor(ibkr), actionability: { actionable: false, reason: "quote_frozen" } };
  const cardHtml = renderToStaticMarkup(React.createElement(current.CandidateCard, { item: row, displayRank: 1, isExpanded: true }));
  assert.match(cardHtml, /IV Yahoo/);
  // CandidateCard n'est pas monté par l'application : la fiche réellement affichée est DetailModal.
  const ficheHtml = renderToStaticMarkup(React.createElement(current.DetailModal, { item: row, onClose: () => {} }));
  assert.match(ficheHtml, /IV \(Yahoo\)/);
  assert.match(ficheHtml, /Non validé IBKR/);
  const verdicts = integrity.summarizeIbkrVerdicts(
    integrity.classifyIbkrVerdicts({
      batches: [{ symbols: ["AAPL", "MSFT"], payload: ibkrResponse({ expiration: EXP_COMPACT, tickers: ["AAPL", "MSFT"] }, { retained: ["AAPL"] }) }],
      expectedExpiration: EXP_COMPACT,
    })
  );
  const panelHtml = renderToStaticMarkup(
    React.createElement(current.IbkrDirectScanPanel, {
      clientIdStart: "300",
      setClientIdStart() {},
      maxTickers: 10,
      setMaxTickers() {},
      topN: 10,
      setTopN() {},
      expiration: EXP_COMPACT,
      tickerCount: 2,
      loading: false,
      error: "",
      result: { ok: true, expiration: EXP_COMPACT, shortlist: [], rejected: [], errors: [], integrity: { scanSessionId: "S1", sessionKind: "auto", verdicts } },
      sentTickers: ["AAPL", "MSFT"],
      yahooReturnedCandidates: [],
      yahooRankForIbkrBySymbol: new Map(),
      yahooScanTiming: null,
      onRun() {},
      onRunTest() {},
    })
  );
  assert.match(panelHtml, /data-testid="ibkr-verdict-partition"/);
  assert.match(
    panelHtml,
    /2 transmis · 2 réception attestée · 2 verdict observé · 2 analysés \(démontré\) · 1 retenus · 1 rejets financiers · 0 erreurs · 0 timeouts · 0 sans verdict · 0 conflits/
  );
});

// ===========================================================================
// X — contre-exemples de la contre-expertise SOL : avant (68250b88) / après (candidat) + nominal
// ===========================================================================
const journalService = createWheelValidationService({ store: Object.freeze({}) });
/** Normaliseur Journal réel (wheelValidationService, protégé) appliqué au corps POST capturé. */
function journalRecords(body) {
  if (!body) return [];
  return journalService.buildRecordsFromCandidates(body.candidates, {
    scanTimestamp: body.scanTimestamp,
    selectedExpiration: body.selectedExpiration,
    scanSessionId: body.scanSessionId,
    captureSource: body.captureSource,
    topN: 200,
    resolveSeasonalitySnapshot: () => null,
  });
}
let referenceJournalServicePromise;
function loadReferenceJournalService() {
  referenceJournalServicePromise ??= (async () => {
    const journalDirectory = path.join(REPO_ROOT, "app", "journal");
    const source = readReferenceFile("app/journal/wheelValidationService.js");
    const built = await build({
      stdin: { contents: source, resolveDir: journalDirectory, sourcefile: "referenceJournal.js", loader: "js" },
      bundle: true, platform: "node", format: "cjs", packages: "external", write: false, logLevel: "silent",
      plugins: [{
        name: "reference-quote-snapshot",
        setup(api) {
          api.onLoad({ filter: /(?:optionQuoteSnapshot|wheelValidationStoreSqlite)\.js$/ }, ({ path: filename }) => ({
            contents: readReferenceFile(`app/journal/${path.basename(filename)}`), resolveDir: journalDirectory, loader: "js",
          }));
        },
      }],
    });
    const loaded = { exports: {} };
    new Function("require", "module", "exports", built.outputFiles[0].text)(require, loaded, loaded.exports);
    return loaded.exports.createWheelValidationService({ store: Object.freeze({}) });
  })();
  return referenceJournalServicePromise;
}

async function referenceJournalRecords(body) {
  const service = await loadReferenceJournalService();
  return service.buildRecordsFromCandidates(body.candidates, {
    scanTimestamp: body.scanTimestamp, selectedExpiration: body.selectedExpiration,
    scanSessionId: body.scanSessionId, captureSource: body.captureSource, topN: 200,
    resolveSeasonalitySnapshot: () => null,
  });
}
const recordKey = (record) => String(record?.ticker ?? record?.symbol ?? "") + ":" + String(record?.strikeMode ?? "");

function chainPut(symbol, exp, strike, bid, index, { callbacks = [1], tickTime = FIXTURE_TICK_TIME } = {}) {
  const leg = ibkrLeg(symbol, strike, bid, index, exp);
  return {
    ...leg,
    right: "P",
    expiration: exp,
    status: "kept",
    quoteEvidence: {
      ...leg.quoteEvidence,
      marketDataTypeCallbacks: callbacks,
      marketDataTypeCallbackLast: callbacks.length ? callbacks[callbacks.length - 1] : null,
      tickTime,
      priceEvents: Object.fromEntries(Object.entries(leg.quoteEvidence.priceEvents).map(([side, event]) => [side, { ...event, receivedAt: tickTime }])),
    },
  };
}
const yahooWith = (patches) => LIQUID.map((symbol) => {
  const base = yahooRow(symbol);
  const patch = patches[symbol];
  return patch ? { ...base, ...(typeof patch === "function" ? patch(base) : patch) } : base;
});
async function scanWith(bundle, { yahoo = YAHOO_10, overrides = {}, retained = null, journal = "200", status = {}, batchSize = null } = {}) {
  const { routes, record } = makeRoutes({
    yahoo: [yahoo],
    batchSize,
    ibkr: (body) => ibkrResponse(body, { retained: retained ?? body.tickers.map(up), overrides, status }),
  });
  return withHarness({ bundle, storage: storageFor({ journal }), routes }, async (h) => {
    await h.refresh();
    return { session: h.scanSession(), items: h.tableItems(), combo: h.comboProps(), record, errors: h.errors };
  });
}

// --------------------------------------------------------------- Correction 1 — contrats
const balancedChain = (exp, t) => ({
  putCandidates: [
    chainPut(t, exp, 69, 1.0, 11),
    chainPut(t, exp, 70, 1.05, 12, { callbacks: [3] }),
    chainPut(t, exp, 72, 1.3, 13, { tickTime: "2001-01-02T03:04:00.000Z" }),
  ],
});

test("X1 — BALANCED (SOL) : put différé ou daté de 2001 exclu de la chaîne exécutable ; Combos ne voient que le put admissible", async () => {
  const run = await scanWith(CURRENT_BUNDLE, { overrides: { AAPL: balancedChain } });
  assert.deepEqual(run.errors, []);
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.VALIDATED);
  const row = run.items.find((r) => r.ticker === "AAPL");
  const puts = Object.fromEntries(row.ibkrValidation.putCandidates.map((p) => [p.strike, p]));
  assert.equal(puts[69].admissible, true, puts[69].reasons.join(","));
  assert.ok(puts[70].reasons.includes("quote_delayed"));
  assert.ok(puts[72].reasons.includes("quote_timestamp_stale"));
  assert.ok(puts[72].reasons.includes("quote_outside_regular_session"));
  const comboRow = run.combo.candidates.find((r) => r.ticker === "AAPL");
  assert.deepEqual(comboRow.ibkrDirect.putCandidates.map((p) => p.strike), [69]);
  assert.equal(comboRow.balancedCardViewModel, undefined, "aucune vue BALANCED héritée de la chaîne non filtrée");
  const native = resolveNativeBalancedLeg({ candidate: comboRow });
  const selected = native?.selectedLeg?.strike ?? null;
  assert.ok(selected == null || selected === 69, "BALANCED choisi parmi les admissibles : " + selected);
  // Nominal : sans chaîne, la ligne reste validée et exécutable.
  assert.equal(row.actionability.actionable, true);
});

test("P2 — BALANCED ne partage pas la validation entre preuves contradictoires au même conId", async () => {
  const overrides = { AAPL: (exp, symbol) => {
    const good = chainPut(symbol, exp, 69, 1, 11);
    const delayed = withCallbacks(good, [3]);
    const other = chainPut(symbol, exp, 69, 1.02, 12);
    return { putCandidates: [good, delayed, other] };
  } };
  const run = await scanWith(CURRENT_BUNDLE, { overrides });
  const row = run.items.find((item) => item.ticker === "AAPL");
  const [good, delayed, other] = row.ibkrValidation.putCandidates;
  assert.ok(good.reasons.includes("contract_quote_conflict"));
  assert.ok(delayed.reasons.includes("contract_quote_conflict"));
  assert.equal(other.admissible, true);
  assert.deepEqual(run.combo.candidates.find((item) => item.ticker === "AAPL").ibkrDirect.putCandidates.map(({ conId }) => conId), [other.conId]);
});

test("X1-ref — défaut reproduit sur 68250b88 : les puts différé et daté de 2001 atteignent les Combos", { skip: NO_REF }, async () => {
  const run = await scanWith(REFERENCE_BUNDLE, { overrides: { AAPL: balancedChain } });
  const comboRow = run.combo.candidates.find((r) => r.ticker === "AAPL");
  const strikes = comboRow.ibkrDirect.putCandidates.map((p) => p.strike);
  assert.ok(strikes.includes(70) && strikes.includes(72), strikes.join(","));
});

test("X2 — option inutilisée différée (SOL) : SAFE différé ne bloque pas AGGRESSIVE valide ; la jambe différée n'atteint aucun consommateur", async () => {
  const run = await scanWith(CURRENT_BUNDLE, {
    overrides: {
      AAPL: (exp, t) => ({
        safeStrike: withCallbacks(ibkrLeg(t, 68, 0.9, 1, exp), [3]),
        putCandidates: [chainPut(t, exp, 66, 0.7, 14, { callbacks: [3] })],
      }),
    },
  });
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.VALIDATED);
  const row = run.items.find((r) => r.ticker === "AAPL");
  assert.equal(row.ibkrValidation.validated, true);
  assert.equal(row.actionability.actionable, true);
  assert.equal(row.ibkrValidation.contracts.SAFE.admissible, false);
  assert.ok(row.ibkrValidation.contracts.SAFE.reasons.includes("quote_delayed"));
  assert.equal(row.ibkrValidation.contracts.AGGRESSIVE.admissible, true);
  const comboRow = run.combo.candidates.find((r) => r.ticker === "AAPL");
  assert.equal(comboRow.safeStrike, null, "jambe SAFE différée retirée de la projection exécutable");
  assert.equal(comboRow.aggressiveStrike.strike, 71);
  assert.deepEqual(comboRow.ibkrDirect.putCandidates, []);
  const captured = run.record.journal[0].candidates.find((c) => c.ticker === "AAPL");
  assert.equal(captured.safeStrike, null);
  assert.equal(captured.aggressiveStrike.strike, 71);
  assert.equal(captured.journalAdmission.SAFE.admitted, false);
  assert.ok(captured.journalAdmission.SAFE.reasons.includes("quote_delayed"));
  // Nominal : les neuf autres lignes gardent leurs deux jambes.
  assert.ok(run.combo.candidates.filter((r) => r.ticker !== "AAPL").every((r) => r.safeStrike && r.aggressiveStrike));
});

async function manualCapScan(bundle) {
  // Lignes différées mieux rémunérées (mieux classées) que les lignes live ; plafond final 5.
  const delayed = ["MSFT", "NVDA", "AMD"];
  const rich = (exp, t) => ({
    safeStrike: withCallbacks(ibkrLeg(t, 68, 2.4, 1, exp), [3]),
    aggressiveStrike: withCallbacks(ibkrLeg(t, 71, 3.1, 2, exp), [3]),
    weeklyYield: 0.05,
  });
  const overrides = Object.fromEntries(delayed.map((symbol) => [symbol, rich]));
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10],
    ibkr: (body, index) =>
      index === 1 ? allRetained(body) : { ...ibkrResponse(body, { retained: body.tickers.map(up), overrides }), finalDisplayedTarget: 5 },
  });
  return withHarness({ bundle, storage: storageFor(), routes }, async (h) => {
    await h.refresh();
    await h.startManualIbkr();
    await h.settle();
    return { items: h.tableItems(), session: h.scanSession(), record, delayed };
  });
}

test("X3 — plafond (SOL) : une ligne différée mieux classée n'évince plus une ligne admissible ; ordre du classement conservé", async () => {
  const run = await manualCapScan(CURRENT_BUNDLE);
  assert.equal(run.record.ibkrBodies.length, 2);
  assert.equal(run.items.length, 5);
  assert.ok(run.items.every((r) => r.ibkrValidation.validated === true), run.items.map((r) => r.ticker).join(","));
  assert.ok(!run.items.some((r) => run.delayed.includes(r.ticker)));
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.VALIDATED);
  assert.ok(run.items.every((r) => r.actionability.actionable === true));
});

test("X3-ref — défaut reproduit sur 68250b88 : les lignes différées occupent le plafond", { skip: NO_REF }, async () => {
  const run = await manualCapScan(REFERENCE_BUNDLE);
  assert.equal(run.items.length, 5);
  assert.ok(run.items.some((r) => run.delayed.includes(r.ticker)), run.items.map((r) => r.ticker).join(","));
});

test("X4 — borne haute (SOL) : borne Yahoo jamais présentée comme IBKR, ni affichée ni transmise au Journal", () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const yahoo = { ...yahooRow("AAPL"), expectedMoveHigh: 111.11, upperBound: 111.11 };
  const ibkr = ibkrRow("AAPL", EXP_COMPACT, { upperBound: null });
  const row = mergedFor(ibkr, yahoo);
  assert.equal(row.upperBound, null);
  assert.equal(row.expectedMoveHigh, null);
  assert.equal(row.expectedMoveLow, 70);
  assert.equal(row.yahooReference.upperBound, 111.11, "référence Yahoo conservée et étiquetée");
  assert.equal(current.buildAutoJournalCandidatePayload(row).expectedMoveHigh ?? null, null);
  const html = renderToStaticMarkup(React.createElement(current.CandidateCard, { item: { ...row, actionability: { actionable: true } }, displayRank: 1, isExpanded: true }));
  assert.ok(!html.includes("111.11"), "borne Yahoo absente de la carte IBKR");
  // Nominal : borne haute IBKR présente.
  const full = mergedFor(ibkrRow("AAPL", EXP_COMPACT), yahoo);
  assert.equal(full.upperBound, 84);
  assert.equal(full.expectedMoveHigh, 84);
  if (reference) {
    const yahooMapped = { ...yahoo, ticker: "AAPL", price: yahoo.currentPrice };
    const old = reference.mergeIbkrIntoDashboardCandidate(yahooMapped, ibkr, 0, "2026-12-11");
    assert.equal(old.expectedMoveHigh, 111.11, "référence : borne Yahoo sous présentation IBKR");
    assert.equal(reference.buildAutoJournalCandidatePayload(old).expectedMoveHigh, 111.11);
  }
});

// --------------------------------------------------------------- Correction 2 — Journal POP
const journalYahoo = yahooWith({
  AMD: (base) => ({ safeStrike: { ...base.safeStrike, strike: 43, popEstimate: 0.51 } }),
  NVDA: { earningsDaysUntil: 3 },
});
const journalOverrides = {
  AAPL: (exp, t) => {
    const crossed = { ...ibkrLeg(t, 71, 1.0, 2, exp), ask: 0.9 };
    crossed.quoteEvidence = { ...crossed.quoteEvidence, ask: 0.9 };
    return { aggressiveStrike: crossed };
  },
  MSFT: (exp, t) => ({ safeStrike: withCallbacks(ibkrLeg(t, 68, 0.9, 1, exp), [3]) }),
};

test("X5 — Journal POP (SOL) : carnet 1,00/0,90, jambe non validée et jambe R1 vetoée exclues ; POP du strike 88 jamais associée au strike IBKR", async () => {
  const run = await scanWith(CURRENT_BUNDLE, { yahoo: journalYahoo, overrides: journalOverrides });
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.VALIDATED);
  const body = run.record.journal[0];
  const byTicker = Object.fromEntries(body.candidates.map((c) => [c.ticker, c]));
  // Carnet croisé : aucune observation validée pour cette jambe.
  assert.equal(byTicker.AAPL.aggressiveStrike, null);
  assert.ok(byTicker.AAPL.journalAdmission.AGGRESSIVE.reasons.includes("book_crossed"));
  assert.equal(byTicker.AAPL.safeStrike.strike, 68);
  // Jambe non validée sur une ligne validée.
  assert.equal(byTicker.MSFT.safeStrike, null);
  assert.ok(byTicker.MSFT.journalAdmission.SAFE.reasons.includes("quote_delayed"));
  assert.equal(byTicker.MSFT.aggressiveStrike.strike, 71);
  // Veto R1 (résultats < 7 jours) : AGGRESSIVE hors cohorte validée, SAFE conservée.
  if (byTicker.NVDA) {
    assert.equal(byTicker.NVDA.aggressiveStrike, null);
    assert.deepEqual(byTicker.NVDA.journalAdmission.AGGRESSIVE.reasons, ["r1_veto:earningsRisk"]);
    assert.equal(byTicker.NVDA.safeStrike.strike, 68);
  }
  // POP : celle du modèle sur l'expected move IBKR au strike IBKR ; POP Yahoo du strike 43 retirée.
  const amdSafe = byTicker.AMD.safeStrike;
  assert.equal(amdSafe.popEstimate, null);
  assert.ok(amdSafe.popProfitEstimated > 0.5);
  assert.equal(amdSafe.popOrigin, "dashboard_model_on_ibkr_expected_move");
  assert.equal(amdSafe.popModel, "estimateShortPutPopFromExpectedMove");
  assert.equal(amdSafe.popStrike, 68);
  const records = journalRecords(body);
  const keys = records.map(recordKey);
  assert.ok(!keys.includes("AAPL:aggressive"), keys.join(","));
  assert.ok(!keys.includes("MSFT:safe"), keys.join(","));
  const amdRecord = records.find((r) => recordKey(r) === "AMD:safe");
  assert.equal(amdRecord.strike.strike, 68);
  assert.equal(amdRecord.strike.popEstimate, amdSafe.popProfitEstimated, "le normaliseur réel reçoit la POP du contrat");
});

test("X5-ref — défaut reproduit sur 68250b88 : jambe croisée, jambe différée et POP Yahoo d'un autre strike enregistrées", { skip: NO_REF }, async () => {
  const run = await scanWith(REFERENCE_BUNDLE, { yahoo: journalYahoo, overrides: journalOverrides });
  const body = run.record.journal[0];
  const originalRecords = await referenceJournalRecords(body);
  const keys = originalRecords.map(recordKey);
  assert.ok(keys.includes("AAPL:aggressive"));
  assert.ok(keys.includes("MSFT:safe"));
  const amd = body.candidates.find((c) => c.ticker === "AMD");
  assert.equal(amd.safeStrike.popEstimate, 0.51);
  assert.equal(originalRecords.find((r) => recordKey(r) === "AMD:safe").strike.popEstimate, 0.51);
});

test("X6 — Journal POP : observations historiquement valides inchangées (normaliseur réel, 68250b88 vs candidat)", { skip: NO_REF }, async () => {
  const pick = (records) =>
    Object.fromEntries(
      records.map((r) => [recordKey(r), { strike: r.strike.strike, bid: r.strike.bid, ask: r.strike.ask, popEstimate: r.strike.popEstimate, premium: r.strike.premium }])
    );
  const after = await scanWith(CURRENT_BUNDLE);
  const before = await scanWith(REFERENCE_BUNDLE);
  const afterRecords = pick(journalRecords(after.record.journal[0]));
  const beforeRecords = pick(await referenceJournalRecords(before.record.journal[0]));
  assert.equal(Object.keys(afterRecords).length, 20);
  assert.deepEqual(afterRecords, beforeRecords);
});

test("X7 — POP par jambe : même strike conservée, autre strike retirée, absence explicite jamais inventée", () => {
  const ibkrPop = { strike: 105, popProfitEstimated: 0.97, popSource: "IBKR expected move", popEstimate: 0.51 };
  const other = integrity.resolveLegPopProvenance(ibkrPop, { strike: 88, popEstimate: 0.51 });
  assert.equal(other.popProfitEstimated, 0.97);
  assert.equal(other.popEstimate, null);
  assert.equal(other.popOrigin, "dashboard_model_on_ibkr_expected_move");
  assert.equal(other.popStrike, 105);
  assert.deepEqual(other.popDropped, ["popEstimate:yahoo_pop_other_strike"]);
  const same = integrity.resolveLegPopProvenance({ strike: 105, popEstimate: 0.9, popProfitEstimated: 0.9, popSource: "Yahoo/maison" }, { strike: 105, popEstimate: 0.9 });
  assert.equal(same.popEstimate, 0.9);
  assert.equal(same.popOrigin, "yahoo_same_strike");
  assert.equal(same.popStrike, 105);
  const yahooOther = integrity.resolveLegPopProvenance({ strike: 105, popProfitEstimated: 0.51, popSource: "Yahoo/maison" }, { strike: 88 });
  assert.equal(yahooOther.popProfitEstimated, null);
  assert.equal(yahooOther.popSource, null);
  assert.equal(yahooOther.popStrike, null);
  const none = integrity.resolveLegPopProvenance({ strike: 105 }, null);
  assert.equal(none.popOrigin, null);
  assert.equal(none.popStrike, null);
  assert.equal(none.popProfitEstimated, undefined, "aucune POP inventée");
});

test("X8 — veto R1 du Journal : parité exacte avec threeLegSelection (vetoForMode, rowHasEarningsVeto)", () => {
  const leg = (strike) => ({ strike, bid: 1, ask: 1.02, mid: 1.01, premiumUsed: 1, weeklyYield: 1.2, spreadPct: 2, popProfitEstimated: 0.9, distancePct: -9 });
  const cases = [
    {},
    { recommendationDiagnostics: { definitiveRejections: { SAFE: "from_yahoo" } } },
    { recommendationDiagnostics: { definitiveRejections: { AGGRESSIVE: true } } },
    { recommendationDiagnostics: { definitiveRejections: { SAFE: "   " } } },
    { recommendationDiagnostics: { definitiveRejections: ["SAFE"] } },
    { recommendationDiagnostics: { earningsRisk: true } },
    { hasUpcomingEarningsBeforeExpiration: true },
    { hasEarningsBeforeExpiration: true },
    { earningsDaysUntil: 3 },
    { earningsDaysUntil: "7" },
    { earningsDaysUntil: 8 },
    { earningsDaysUntil: -1 },
    { earningsDaysUntil: "abc" },
    { earningsDaysUntil: "" },
  ];
  for (const extra of cases) {
    const row = { safeStrike: leg(90), aggressiveStrike: leg(95), ...extra };
    for (const mode of ["SAFE", "AGGRESSIVE"]) {
      const mirror = integrity.resolveR1LegVeto(row, mode);
      const single = selectPrincipalThreeLeg({
        safeLeg: mode === "SAFE" ? row.safeStrike : null,
        aggressiveLeg: mode === "AGGRESSIVE" ? row.aggressiveStrike : null,
        earningsRisk:
          row?.recommendationDiagnostics?.earningsRisk === true ||
          row?.hasUpcomingEarningsBeforeExpiration === true ||
          row?.hasEarningsBeforeExpiration === true ||
          (() => {
            const v = row.earningsDaysUntil;
            const n = typeof v === "number" ? v : typeof v === "string" && v.trim() && /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(v.trim()) ? Number(v) : null;
            return n != null && n >= 0 && n <= 7;
          })(),
        definitiveRejections: row?.recommendationDiagnostics?.definitiveRejections ?? null,
      });
      const vetoedByEngine = single.finalDisplayMode === "REJECT" && single.exclusions.some((e) => e.mode === mode && e.reasonCode === mirror.vetoCode);
      assert.equal(mirror.veto, vetoedByEngine, JSON.stringify({ extra, mode, mirror, exclusions: single.exclusions }));
      if (!mirror.veto) assert.equal(single.finalDisplayMode, mode, JSON.stringify({ extra, mode }));
    }
  }
});

// --------------------------------------------------------------- Correction 3 — statuts
const status244 = { MSFT: "error", NVDA: "error", AMD: "timeout", META: "timeout", AMZN: "error", NFLX: "error", AVGO: "timeout", ORCL: "timeout" };
async function scan244(bundle) {
  return scanWith(bundle, { retained: ["AAPL", "GOOGL"], status: status244, batchSize: 5 });
}

test("X9 — 2 retenus + 4 erreurs + 4 timeouts en deux lots (SOL) : incomplet, rien d'exécutable, aucune capture POP, archive incomplète", async () => {
  const run = await scan244(CURRENT_BUNDLE);
  assert.equal(run.record.ibkrBodies.length, 2);
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.equal(run.session.actionable, false);
  assert.deepEqual(run.session.verdicts.counts, {
    confirmedRetained: 2,
    confirmedFinancialRejected: 0,
    error: 4,
    timeout: 4,
    noVerdict: 0,
    integrityConflict: 0,
  });
  assert.deepEqual(run.session.verdicts.incompleteCauses, ["symbol_timeouts", "symbol_errors"]);
  assert.equal(run.session.statusReason, "ibkr_symbol_timeouts");
  assert.ok(run.items.every((r) => r.actionability.actionable === false));
  assert.equal(run.combo.candidates.length, 0);
  assert.equal(run.record.journal.length, 0);
  assert.equal(run.record.archives.length, 1);
  assert.equal(run.record.archives[0].metadata.integrity.status, "incomplete");
  assert.equal(run.record.archives[0].metadata.integrity.executable, false);
});

test("X9-ref — défaut reproduit sur 68250b88 : les deux retenus d'un scan avec erreurs et timeouts sont capturés au Journal", { skip: NO_REF }, async () => {
  const run = await scan244(REFERENCE_BUNDLE);
  assert.equal(run.record.journal.length, 1);
  assert.deepEqual(run.record.journal[0].candidates.map((c) => c.ticker).sort(), ["AAPL", "GOOGL"]);
});

test("X10 — lot intermédiaire en échec HTTP : cause conservée, arrêt, aucun lot suivant ; compteurs tentés/reçus distincts", async () => {
  const rows = sym("HB", 1, 15).map(yahooRow);
  const { routes, record } = makeRoutes({
    yahoo: [rows],
    batchSize: 5,
    ibkr: (body, index) => {
      if (index === 2) throw new Error("HTTP 502");
      return allRetained(body);
    },
  });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor({ topN: 15, depth: 15, journal: "200" }), routes }, async (h) => {
    await h.refresh();
    assert.equal(record.ibkrBodies.length, 2, "aucun troisième lot");
    const session = h.scanSession();
    assert.equal(session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
    assert.equal(session.ibkrError, "HTTP 502");
    assert.equal(session.verdicts.counters.attempted, 10);
    assert.equal(session.verdicts.counters.receptionAttested, 5);
    assert.equal(session.verdicts.counters.verdictObserved, 5);
    assert.ok(session.verdicts.batchFailureCauses.includes("batch_request_failed"));
    assert.ok(h.tableItems().every((r) => r.actionability.actionable === false));
    assert.equal(record.journal.length, 0);
    assert.equal(record.archives.length, 1);
    assert.equal(record.archives[0].metadata.integrity.status, "incomplete");
  });
});

test("X11 — verdicts : doublons identiques/contradictoires, enveloppe, inattendu, partiel, bloqué avant réception, timeout global HTTP 200", () => {
  const exp = EXP_COMPACT;
  const classify = (batches) => integrity.classifyIbkrVerdicts({ batches, expectedExpiration: exp });
  const resp = (tickers, spec) => ibkrResponse({ expiration: exp, tickers }, spec);
  // Doublon identique : un seul retenu.
  const same = resp(["AAPL"], { retained: ["AAPL"] });
  same.shortlist.push(JSON.parse(JSON.stringify(same.shortlist[0])));
  const identical = classify([{ symbols: ["AAPL"], payload: same }]);
  assert.equal(identical.bySymbol.AAPL.category, "confirmedRetained");
  assert.deepEqual(identical.duplicateResponses, ["AAPL"]);
  assert.equal(identical.incomplete, false);
  // Doublon contradictoire (SOL) : conId, spot, expected move et type différents, carnet identique.
  const contra = resp(["AAPL"], { retained: ["AAPL"] });
  const twin = JSON.parse(JSON.stringify(contra.shortlist[0]));
  twin.currentPrice = 78;
  twin.expectedMove = 9;
  twin.marketDataTypeReceived = 3;
  twin.safeStrike.conId = 123456;
  contra.shortlist.push(twin);
  const contradictory = classify([{ symbols: ["AAPL"], payload: contra }]);
  assert.equal(contradictory.bySymbol.AAPL.category, "integrityConflict");
  assert.deepEqual(contradictory.contradictoryDuplicates, ["AAPL"]);
  assert.deepEqual(contradictory.retainedSymbols, []);
  assert.equal(integrity.sanitizeIbkrPayloadForVerdicts(contra, new Set(["AAPL"]), contradictory).shortlist.length, 0);
  // Enveloppe du lot 2 d'une autre échéance, lignes cohérentes (SOL).
  const lot2 = { ...resp(["MSFT"], { retained: ["MSFT"] }), expiration: "20261218" };
  const envelope = classify([
    { symbols: ["AAPL"], payload: resp(["AAPL"], { retained: ["AAPL"] }) },
    { symbols: ["MSFT"], payload: lot2 },
  ]);
  assert.equal(envelope.bySymbol.MSFT.category, "integrityConflict");
  assert.equal(envelope.bySymbol.MSFT.reason, "envelope_expiration_mismatch");
  assert.ok(envelope.incompleteCauses.includes("envelope_expiration_mismatch"));
  assert.deepEqual(envelope.retainedSymbols, ["AAPL"]);
  // Symbole inattendu et réponse partielle.
  const partial = classify([{ symbols: ["AAPL", "MSFT"], payload: resp(["AAPL", "MSFT"], { retained: ["AAPL"], omit: ["MSFT"], extraShortlist: ["ZZZZ"] }) }]);
  assert.deepEqual(partial.unexpected, ["ZZZZ"]);
  assert.equal(partial.bySymbol.MSFT.reason, "absent_from_response");
  assert.deepEqual(partial.incompleteCauses, ["missing_verdicts", "unexpected_symbols"]);
  // Requête bloquée avant réception : tentés ≠ reçus ; échec IBKR, cause conservée.
  const blocked = classify([{ symbols: ["A", "B", "C", "D", "E"], error: new Error("blocked") }]);
  assert.deepEqual(blocked.counters, { attempted: 5, receptionAttested: 0, verdictObserved: 0, analyzed: 0 });
  const blockedOutcome = integrity.resolveIbkrSessionOutcome({ verdicts: blocked });
  assert.equal(blockedOutcome.status, integrity.SCAN_DATA_STATUS.IBKR_FAILED);
  assert.equal(blockedOutcome.reason, "ibkr_batch_request_failed");
  // Timeout global Python sous HTTP 200 (SOL) : cause du lot conservée, jamais « réponse vide ».
  const globalTimeout = classify([
    { symbols: LIQUID, payload: { ok: true, expiration: exp, shortlist: [], rejected: [], errors: [], warnings: ["ibkr_shadow_batch_timeout"] } },
  ]);
  assert.equal(globalTimeout.counts.noVerdict, 10);
  assert.ok(Object.values(globalTimeout.bySymbol).every((v) => v.reason === "batch_timeout"));
  const timeoutOutcome = integrity.resolveIbkrSessionOutcome({ verdicts: globalTimeout });
  assert.equal(timeoutOutcome.reason, "ibkr_batch_timeout");
  assert.equal(timeoutOutcome.transportComplete, false);
  // Symbole présent dans deux lots, verdict au second seulement : jamais « inattendu ».
  const twoBatches = classify([
    { symbols: ["KO", "PEP"], payload: resp(["PEP"], { retained: ["PEP"] }) },
    { symbols: ["KO", "MO"], payload: resp(["KO", "MO"], { retained: ["KO", "MO"] }) },
  ]);
  assert.deepEqual(twoBatches.unexpected, []);
  assert.equal(twoBatches.bySymbol.KO.category, "confirmedRetained");
  // Nominal : réponse complète, partition exacte, complète.
  const nominal = classify([{ symbols: ["AAPL", "MSFT"], payload: resp(["AAPL", "MSFT"], { retained: ["AAPL"] }) }]);
  assert.equal(nominal.incomplete, false);
  assert.deepEqual(nominal.counters, { attempted: 2, receptionAttested: 2, verdictObserved: 2, analyzed: 2 });
});

const contradictoryDuplicate = (body) => {
  const payload = allRetained(body);
  const first = payload.shortlist.find((row) => row.symbol === "AAPL");
  if (first) payload.shortlist.push({ ...JSON.parse(JSON.stringify(first)), currentPrice: 78, underlyingPrice: 78, expectedMove: 9 });
  return payload;
};
async function envelopeAndDuplicateScan(bundle) {
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10],
    batchSize: 5,
    ibkr: (body, index) => (index === 2 ? { ...allRetained(body), expiration: "20991231" } : contradictoryDuplicate(body)),
  });
  return withHarness({ bundle, storage: storageFor({ journal: "200" }), routes }, async (h) => {
    await h.refresh();
    return { session: h.scanSession(), items: h.tableItems(), combo: h.comboProps(), record, lot2: record.ibkrBodies[1]?.tickers ?? [] };
  });
}

test("X12 — doublon contradictoire et enveloppe du lot 2 (SOL, flux réel) : conflits, scan incomplet, rien d'exécutable ni capturé", async () => {
  const run = await envelopeAndDuplicateScan(CURRENT_BUNDLE);
  assert.equal(run.record.ibkrBodies.length, 2);
  const v = run.session.verdicts;
  assert.ok(v.contradictoryDuplicates.includes("AAPL"));
  assert.equal(v.counts.integrityConflict, 1 + run.lot2.length);
  assert.ok(v.batchFailureCauses.includes("envelope_expiration_mismatch"));
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.ok(!run.items.some((r) => r.ticker === "AAPL" && r.optionsSource === "IBKR live"));
  assert.ok(!run.items.some((r) => run.lot2.includes(r.ticker) && r.optionsSource === "IBKR live"));
  assert.equal(run.combo.candidates.length, 0);
  assert.equal(run.record.journal.length, 0);
});

test("X12-ref — défaut reproduit sur 68250b88 : doublon contradictoire et lot d'une autre échéance adoptés et capturés", { skip: NO_REF }, async () => {
  const run = await envelopeAndDuplicateScan(REFERENCE_BUNDLE);
  const captured = run.record.journal[0]?.candidates.map((c) => c.ticker) ?? [];
  assert.ok(captured.includes("AAPL"));
  assert.ok(run.lot2.some((t) => captured.includes(t)));
});

async function diagnosticCounters(h) {
  const read = () =>
    Object.fromEntries(
      ["attempted", "observed", "retained", "admissible"].map((key) => [key, h.byTestId("ibkr-counter-" + key).map(textOf)[0] ?? null])
    );
  let counters = read();
  if (counters.attempted == null) {
    const viewSlots = h.states((value) => value === "dashboard");
    assert.equal(viewSlots.length, 1);
    h.setStateWhere((value) => value === "dashboard", "diagnostics", "activeView");
    for (let index = 0; index < 6; index += 1) await h.tick();
    counters = read();
    h.setStateWhere((value) => value === "diagnostics", "dashboard", "activeView");
    for (let index = 0; index < 6; index += 1) await h.tick();
  }
  return counters;
}

test("X13 — compteurs par session (SOL) : POST bloqué avant réception et cache après succès, jamais l'ancien total", async () => {
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10, YAHOO_10, "offline"],
    batchSize: 5,
    ibkr: (body, index) => {
      if (index === 3) throw new Error("fixture blocked before receipt");
      return allRetained(body);
    },
  });
  await withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor(), routes }, async (h) => {
    await h.refresh();
    const first = await diagnosticCounters(h);
    assert.equal(first.attempted, "10");
    assert.equal(first.observed, "10 · 10 · 10");
    assert.equal(first.retained, "10");
    assert.equal(first.admissible, "10");
    await h.refresh();
    assert.equal(record.ibkrBodies.length, 3, "lot 1 du second scan bloqué : arrêt");
    const blocked = await diagnosticCounters(h);
    assert.equal(blocked.attempted, "5");
    assert.equal(blocked.observed, "0 · 0 · 0");
    assert.equal(blocked.retained, "0");
    await h.refresh();
    const cache = await diagnosticCounters(h);
    assert.equal(h.scanSession().status, integrity.SCAN_DATA_STATUS.HISTORICAL);
    assert.equal(cache.attempted, "—");
    assert.equal(cache.observed, "—");
    assert.equal(cache.retained, "—");
  });
});

// --------------------------------------------------------------- Correction 4 — archives
async function rebuildDuringYahoo(bundle) {
  const gate = deferred();
  const { routes, record } = makeRoutes({ yahoo: [() => gate.promise], ibkr: allRetained });
  let rebuilt = false;
  routes["POST /universe/build"] = () =>
    rebuilt
      ? { ok: true, watchlist: [...LIQUID, "IBIT"], stats: { cryptoBlockedRemovedSymbols: ["IBIT"], limitApplied: 10 } }
      : { ok: true, watchlist: [...LIQUID], stats: { cryptoBlockedRemovedSymbols: [], limitApplied: 10 } };
  return withHarness({ bundle, storage: storageFor(), routes }, async (h) => {
    const pending = h.startRefresh();
    await h.waitFor(() => record.yahooBodies.length === 1, "Yahoo envoyé");
    rebuilt = true;
    await h.callback("universe/build indisponible")();
    await h.tick();
    gate.resolve(YAHOO_10);
    await pending;
    await h.settle();
    return { record, archive: record.archives[0] ?? null, session: h.scanSession(), launchedWith: record.yahooBodies[0].tickers };
  });
}

test("X14 — Reconstruire pendant Yahoo (SOL) : archive figée sur les sources du lancement, aucun IBIT crypto_blocked", async () => {
  const run = await rebuildDuringYahoo(CURRENT_BUNDLE);
  assert.ok(run.archive, "archive écrite");
  assert.equal(run.archive.scanSessionId, run.session.id);
  assert.equal(run.archive.metadata.launchSourcesFrozen, true);
  assert.ok(!JSON.stringify(run.archive.events).includes("IBIT"), "aucun événement d'un pool postérieur");
  assert.equal(run.archive.metadata.integrity.status, "validated");
  assert.ok(!run.launchedWith.includes("IBIT"));
});

test("X14-ref — défaut reproduit sur 68250b88 : l'archive de la session reçoit IBIT du pool reconstruit", { skip: NO_REF }, async () => {
  const run = await rebuildDuringYahoo(REFERENCE_BUNDLE);
  assert.ok(run.archive);
  assert.ok(JSON.stringify(run.archive.events).includes("IBIT"));
});

async function rebuildDuringIbkr(bundle) {
  const gate = deferred();
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10], ibkr: (body) => gate.promise.then(() => allRetained(body)) });
  let rebuilt = false;
  routes["POST /universe/build"] = () =>
    rebuilt
      ? { ok: true, watchlist: [...LIQUID, "IBIT"], stats: { cryptoBlockedRemovedSymbols: ["IBIT"], limitApplied: 10 } }
      : { ok: true, watchlist: [...LIQUID], stats: { cryptoBlockedRemovedSymbols: [], limitApplied: 10 } };
  return withHarness({ bundle, storage: storageFor(), routes }, async (h) => {
    const pending = h.startRefresh();
    await h.waitFor(() => record.ibkrBodies.length === 1, "IBKR envoyé");
    rebuilt = true;
    await h.callback("universe/build indisponible")();
    await h.tick();
    gate.resolve();
    await pending;
    await h.settle();
    return { archive: record.archives[0] ?? null, session: h.scanSession() };
  });
}

test("X15 — Reconstruire pendant IBKR : archive de la session lancée intacte", async () => {
  const run = await rebuildDuringIbkr(CURRENT_BUNDLE);
  assert.ok(run.archive);
  assert.equal(run.archive.metadata.launchSourcesFrozen, true);
  assert.ok(!JSON.stringify(run.archive.events).includes("IBIT"));
});

async function poolSwitchDuringYahoo(bundle) {
  const gate = deferred();
  const { routes, record } = makeRoutes({ yahoo: [() => gate.promise], ibkr: allRetained });
  return withHarness({ bundle, storage: storageFor(), routes }, async (h) => {
    const pending = h.startRefresh();
    await h.waitFor(() => record.yahooBodies.length === 1, "Yahoo envoyé");
    for (let index = 0; index < 6; index += 1) await h.tick();
    const sentAtLaunch = record.yahooBodies[0].tickers.length;
    const label = () => (h.treeText().match(/(\d+) tickers envoyés/) ?? [])[1] ?? null;
    const before = label();
    h.setStateWhere((v) => v === "strict_watchlist", "research_expanded", "preIbkrPoolMode");
    for (let index = 0; index < 6; index += 1) await h.tick();
    const after = label();
    gate.resolve(YAHOO_10);
    await pending;
    await h.settle();
    return { sentAtLaunch, before, after, archive: record.archives[0] ?? null, session: h.scanSession() };
  });
}

test("X16 — Research ↔ Strict pendant Yahoo (SOL) : libellé de volume et archive dérivés de la session lancée", async () => {
  const run = await poolSwitchDuringYahoo(CURRENT_BUNDLE);
  assert.equal(run.before, String(run.sentAtLaunch));
  assert.equal(run.after, String(run.sentAtLaunch), "libellé figé sur la session lancée");
  assert.equal(run.archive.metadata.launchSourcesFrozen, true);
  assert.equal(run.session.params.poolMode, "strict_watchlist");
});

test("X16-ref — défaut reproduit sur 68250b88 : le libellé de volume suit le Pool courant pendant le scan", { skip: NO_REF }, async () => {
  const run = await poolSwitchDuringYahoo(REFERENCE_BUNDLE);
  assert.equal(run.before, String(run.sentAtLaunch));
  assert.notEqual(run.after, run.before);
});

test("X17 — archive d'un contrat figé : complétude du funnel ≠ validation financière, affichée explicitement", async () => {
  const run = await scanWith(CURRENT_BUNDLE, { overrides: Object.fromEntries(LIQUID.map((s) => [s, primaryLegsWith([2])])) });
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.equal(run.session.statusReason, "no_admissible_primary_contract");
  const archive = run.record.archives[0];
  assert.equal(archive.metadata.funnelComplete, true);
  const meta = archive.metadata.integrity;
  assert.equal(meta.transportRetainedCount, 10);
  assert.equal(meta.financiallyAdmissibleCount, 0);
  assert.equal(meta.executable, false);
  const shown = current.formatArchiveFinancialValidation({ metadata: archive.metadata });
  assert.equal(shown, "Scan incomplet — non exécutable (no_admissible_primary_contract)");
  assert.equal(current.formatArchiveFinancialValidation({ metadata: {} }), "non attestée");
  const nominal = await scanWith(CURRENT_BUNDLE);
  assert.equal(current.formatArchiveFinancialValidation({ metadata: nominal.record.archives[0].metadata }), "validée");
});

async function manualAfterHistoricalCache(bundle) {
  const technical = yahooWith(
    Object.fromEntries(LIQUID.map((s) => [s, { supportResistance: { support: 48.13 }, technicals: { rsi: 17.25 } }]))
  );
  const { routes, record } = makeRoutes({ yahoo: [technical, "offline"], ibkr: allRetained });
  return withHarness({ bundle, storage: storageFor({ journal: "200" }), routes }, async (h) => {
    await h.refresh();
    const journalAfterAuto = record.journal.length;
    await h.refresh(); // Yahoo hors ligne : cache historique
    await h.startManualIbkr();
    await h.settle();
    return { record, journalAfterAuto, items: h.tableItems(), session: h.scanSession() };
  });
}

test("X18 — manuel après cache historique (SOL) : provenance et date du contexte affichées ; aucune observation validée", async () => {
  const run = await manualAfterHistoricalCache(CURRENT_BUNDLE);
  assert.equal(run.session.kind, "manual");
  const row = run.items[0];
  assert.equal(row.technicalProvenance.origin, "historical_cache");
  assert.equal(row.technicalProvenance.reused, true);
  assert.ok(row.technicalProvenance.capturedAt);
  assert.match(current.techniqueBadgeLabel(row), /cache historique/);
  // Fiche réelle (DetailModal) : badge de provenance avec origine et date ; absent si non réutilisé.
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const fiche = (item) => renderToStaticMarkup(React.createElement(current.DetailModal, { item, onClose: () => {} }));
  const html = fiche(row);
  assert.match(html, /data-testid="technical-provenance-badge"[\s\S]{0,400}cache historique, \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
  const sameSession = { ...row, technicalProvenance: { ...row.technicalProvenance, reused: false } };
  assert.doesNotMatch(fiche(sameSession), /technical-provenance-badge/);
  assert.equal(run.record.journal.length, run.journalAfterAuto, "aucune capture Journal du manuel sur contexte historique");
  const archive = run.record.archives.at(-1);
  assert.equal(archive.metadata.integrity.technicalContext.origin, "historical_cache");
});

test("X18-ref — défaut reproduit sur 68250b88 : support et RSI du cache copiés dans un nouveau POST Journal manuel", { skip: NO_REF }, async () => {
  const run = await manualAfterHistoricalCache(REFERENCE_BUNDLE);
  assert.ok(run.record.journal.length > run.journalAfterAuto);
  const manual = run.record.journal.at(-1).candidates[0];
  assert.equal(manual.support, 48.13);
  assert.equal(manual.rsi, 17.25);
});

async function lateShadowBatch(bundle) {
  const gate = deferred();
  const { routes, record } = makeRoutes({ yahoo: [YAHOO_10], ibkr: allRetained });
  const shadowBodies = [];
  routes["POST /shadow/compare/wheel/batch"] = (body) => {
    shadowBodies.push(body);
    return gate.promise;
  };
  return withHarness({ bundle, storage: storageFor(), routes }, async (h) => {
    await h.refresh({ runIbkr: false });
    const expA = record.yahooBodies[0].expiration;
    const pending = h.callback("ibkrBatchTickers.length")();
    await h.waitFor(() => shadowBodies.length === 1, "Shadow Batch envoyé");
    h.setStateWhere((v) => v === expA, nextWeek(expA), "selectedExpiration");
    for (let index = 0; index < 4; index += 1) await h.tick();
    gate.resolve({ ok: true, total: 1, completed: 1, summary: { confirmed: 1 }, results: [{ symbol: "AAPL", status: "confirmed" }] });
    await pending;
    await h.settle();
    return {
      submitted: shadowBodies[0].expiration,
      stored: h.states((v) => v && typeof v === "object" && Array.isArray(v.results) && v.results.some((r) => r.symbol === "AAPL")),
      staleLogged: h.logged("[IBKR_SHADOW_BATCH_STALE]").length,
    };
  });
}

test("X19 — Shadow Batch tardif après changement d'échéance (SOL) : résultat périmé ignoré", async () => {
  const run = await lateShadowBatch(CURRENT_BUNDLE);
  assert.equal(run.stored.length, 0);
  assert.equal(run.staleLogged, 1);
});

test("X19-ref — défaut reproduit sur 68250b88 : le résultat de l'ancienne échéance est conservé", { skip: NO_REF }, async () => {
  const run = await lateShadowBatch(REFERENCE_BUNDLE);
  assert.equal(run.stored.length, 1);
});

test("X20 — validation mémorisée : expire avec le temps pour Combos et Journal, sans nouveau scan", () => {
  const ibkr = ibkrRow("AAPL", EXP_COMPACT);
  const merged = mergedFor(ibkr);
  const validation = validate(ibkr, merged);
  const row = { ...merged, scanSessionId: "S1", ibkrValidation: validation };
  assert.equal(integrity.isRowActionableForSession(row, "S1", FIXTURE_NOW_MS), true);
  assert.ok(integrity.buildJournalAdmissibleRow(row, FIXTURE_NOW_MS));
  assert.equal(integrity.projectExecutableRow(row, FIXTURE_NOW_MS).safeStrike.strike, 68);
  const after = validation.validUntilMs; // fin de séance NY du jour de réception
  assert.equal(integrity.isRowActionableForSession(row, "S1", after), false);
  assert.equal(integrity.buildJournalAdmissibleRow(row, after), null);
  assert.equal(integrity.projectExecutableRow(row, after).safeStrike, null);
  assert.equal(integrity.isContractAdmissibleNow(validation, "SAFE", merged.safeStrike, after), false);
});

// ===========================================================================
// N — non-régression des éléments protégés
// ===========================================================================
function extractTopLevelFunction(source, name) {
  const start = source.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, name);
  const next = source.slice(start + 1).search(/\n(?:async )?function |\nconst |\nexport /);
  return source.slice(start + 1, next < 0 ? undefined : start + 1 + next);
}
const sha = (text) => crypto.createHash("sha256").update(lf(text)).digest("hex");
// Pont Python : seuls des blocs additifs balisés LOTB-EVIDENCE sont autorisés ; une fois retirés,
// le fichier doit être identique octet pour octet (fins de ligne normalisées) à la référence.
const LOTB_ADDITIVE_FILES = new Set(["python_ibkr/test_ibkr_async_wheel_safe_aggressive.py"]);
const stripLotbEvidence = (text) =>
  lf(text).replace(/^[ \t]*# LOTB-EVIDENCE-BEGIN\n[\s\S]*?^[ \t]*# LOTB-EVIDENCE-END\n/gm, "");

test("N1 — fonctions financières protégées identiques à 68250b88 ; modules financiers inchangés (pont Python : ajouts balisés seulement)", { skip: NO_REF }, () => {
  const functions = [
    "computeIbkrPriorityScore",
    "computePreIbkrScore",
    "mergeIbkrProgressPayloads",
    "mergeIbkrIntoDashboardCandidate",
    "toDashboardCandidate_V12",
    "computeModeRecommendation",
    "computeFinalTradeQualityScore",
    "ibkrStrikeToDashboardStrike",
    "estimateShortPutPopFromExpectedMove",
    "buildCurrentScanCandidateBySymbol",
  ];
  for (const name of functions) {
    assert.equal(sha(extractTopLevelFunction(CURRENT_SOURCE, name)), sha(extractTopLevelFunction(REFERENCE_SOURCE, name)), name);
  }
  const blocks = [
    ["        let cursor = 0;\n        while (cursor < hardEvaluationCap", "          cursor += batchSize;\n        }\n"],
    ["      const finalTargetRaw = Number(ibkrAutoMaxTickers) || 20;", "        : hardEvaluationCap;\n"],
    ["        rankedYahooPool.sort((a, b) => {", "          return a.yahooRank - b.yahooRank;\n        });\n"],
  ];
  for (const [startMarker, endMarker] of blocks) {
    const cut = (source) => {
      const start = source.indexOf(startMarker);
      assert.ok(start >= 0, startMarker);
      return source.slice(start, source.indexOf(endMarker, start) + endMarker.length).replace("${hardEvaluationCap} tentés", "${hardEvaluationCap} testés");
    };
    assert.equal(cut(CURRENT_SOURCE), cut(REFERENCE_SOURCE), startMarker);
  }
  const files = [
    "wheel-dashboard/src/capitalComboPortfolio.js",
    "wheel-dashboard/src/capitalComboInputPool.js",
    "wheel-dashboard/src/preIbkrPool.js",
    "server.js",
    "app/scanners/wheelScanner.js",
    "python_ibkr/test_ibkr_async_wheel_safe_aggressive.py",
    "python_ibkr/test_ibkr_async_wheel_safe_aggressive_batch.py",
  ];
  for (const file of files) {
    const now = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
    const before = readReferenceFile(file);
    assert.ok(before != null, file);
    if (LOTB_ADDITIVE_FILES.has(file)) {
      assert.ok((lf(now).match(/# LOTB-EVIDENCE-BEGIN/g) ?? []).length > 0, `${file} : blocs attendus`);
      assert.equal(sha(stripLotbEvidence(now)), sha(before), `${file} (hors blocs LOTB-EVIDENCE)`);
    } else {
      assert.equal(sha(now), sha(before), file);
    }
  }
  const selector = "wheel-dashboard/src/threeLegSelection.js";
  const selectorNow = lf(fs.readFileSync(path.join(REPO_ROOT, selector), "utf8"));
  const selectorBefore = readReferenceFile(selector);
  for (const name of ["rowHasEarningsVeto", "vetoForMode", "evaluateLeg", "comparePrincipalLegs"]) {
    assert.equal(sha(extractTopLevelFunction(selectorNow, name)), sha(extractTopLevelFunction(selectorBefore, name)), name);
  }
  assert.equal(selectorNow.includes("const TOP_MIN_POP_PCT = 85;"), true);
  assert.equal(selectorNow.includes("const TOP_MAX_SPREAD_PCT = 20;"), true);
  const presentation = "wheel-dashboard/src/balancedModeUi.js";
  const currentPresentation = lf(fs.readFileSync(path.join(REPO_ROOT, presentation), "utf8"));
  const previousPresentation = readReferenceFile(presentation);
  const withoutProjection = (code) => code.replace(/^export function resolveDashboardModePresentation\([\s\S]*?^\}\n/m, "");
  assert.equal(sha(withoutProjection(currentPresentation)), sha(withoutProjection(previousPresentation)), "seule la projection du contrat affiché a changé");
});

// ===========================================================================
// H — hors séance : Top et Combos indicatifs, validation temps réel inchangée
// ===========================================================================
const NY_CLOSE_MS = Date.parse("2026-12-08T21:00:00.000Z"); // mardi 16:00 NY
const BEFORE_CLOSE_MS = Date.parse("2026-12-08T20:59:00.000Z"); // mardi 15:59 NY
const AFTER_CLOSE_MS = Date.parse("2026-12-08T21:30:00.000Z"); // mardi 16:30 NY
const WEEKEND_MS = Date.parse("2026-12-05T15:00:00.000Z"); // samedi 10:00 NY

function closedTiming(receivedAt) {
  const tick = Date.parse(receivedAt);
  return {
    type: 2,
    receivedAt,
    window: {
      startedAt: new Date(tick - 5000).toISOString(),
      endedAt: new Date(tick + 3000).toISOString(),
      clock: "python_local_utc",
      marketDataTypeObserverInstalled: true,
    },
  };
}

function retimedEvidence(evidence, timing) {
  if (!evidence || typeof evidence !== "object") return evidence;
  const type = timing.type;
  const typeTime = new Date(Date.parse(timing.receivedAt) - 1500).toISOString();
  const event = (side) => {
    const current = evidence.priceEvents?.[side];
    return current ? { ...current, receivedAt: timing.receivedAt, marketDataType: type } : current;
  };
  return {
    ...evidence,
    marketDataTypeCallbacks: [type],
    marketDataTypeCallbackLast: type,
    marketDataTypeObserved: type,
    marketDataTypeRequested: 1,
    marketDataTypeEvent: { type, receivedAt: typeTime, sequence: 1 },
    tickTime: timing.receivedAt,
    readAt: timing.receivedAt,
    subscription: { ...(evidence.subscription ?? {}), startedAt: timing.window.startedAt, endedAt: timing.window.endedAt },
    priceEvents: { ...evidence.priceEvents, bid: event("bid"), ask: event("ask"), last: event("last") },
  };
}

function retimeLeg(leg, timing) {
  if (!leg || typeof leg !== "object" || !leg.quoteEvidence) return leg;
  return { ...leg, quoteTimestamp: timing.receivedAt, quoteEvidence: retimedEvidence(leg.quoteEvidence, timing) };
}

function closedMarketFields(symbol, expiration, timing, extra = {}) {
  const base = ibkrRow(symbol, expiration, extra);
  const list = (rows) => (Array.isArray(rows) ? rows.map((leg) => retimeLeg(leg, timing)) : rows);
  return {
    quoteWindow: timing.window,
    scanCompletedAt: timing.window.endedAt,
    marketDataTypeReceived: timing.type,
    marketDataTypeReceivedLabel: "frozen",
    underlyingQuoteEvidence: retimedEvidence(base.underlyingQuoteEvidence, timing),
    expectedMoveOptions: list(base.expectedMoveOptions),
    safeStrike: retimeLeg(base.safeStrike, timing),
    aggressiveStrike: retimeLeg(base.aggressiveStrike, timing),
    putCandidates: list(base.putCandidates),
  };
}

function validatedSession(id = "S1") {
  return {
    id,
    status: integrity.SCAN_DATA_STATUS.VALIDATED,
    actionable: true,
    transportComplete: true,
    financialComplete: true,
  };
}

test("H1 — marché ouvert : une ligne live reste actionnable et n'est pas indicative", () => {
  const validation = validate(ibkrRow("AAPL", EXP_COMPACT), undefined, { nowMs: FIXTURE_NOW_MS });
  const row = { ...mergedFor(ibkrRow("AAPL", EXP_COMPACT)), scanSessionId: "S1", ibkrValidation: validation };
  assert.equal(validation.validated, true);
  assert.equal(validation.financiallyEligible, true);
  assert.equal(validation.indicativeEligible, false);
  assert.equal(integrity.isRowActionableForSession(row, "S1", FIXTURE_NOW_MS), true);
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, validatedSession(), FIXTURE_NOW_MS), false);
  assert.equal(integrity.projectExecutableRow(row, FIXTURE_NOW_MS).safeStrike.strike, 68);
  assert.equal(current.getCreamQualityBucket({ ...row, actionability: { actionable: true, atMs: FIXTURE_NOW_MS } }).label, "Top exécutables");
});

test("H2 — 15:59 à 16:00 : la session validée devient indicative, le Journal et le live expirent", () => {
  const ibkr = ibkrRow("AAPL", EXP_COMPACT);
  const merged = mergedFor(ibkr);
  const validation = validate(ibkr, merged, { nowMs: BEFORE_CLOSE_MS });
  const row = { ...merged, scanSessionId: "S1", ibkrValidation: validation };
  const session = validatedSession();
  assert.equal(validation.validated, true);
  assert.equal(validation.validUntilMs, NY_CLOSE_MS);
  assert.equal(integrity.isRowActionableForSession(row, "S1", BEFORE_CLOSE_MS), true);
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, session, BEFORE_CLOSE_MS), false);
  assert.ok(integrity.buildJournalAdmissibleRow(row, BEFORE_CLOSE_MS));
  assert.equal(integrity.isRowActionableForSession(row, "S1", NY_CLOSE_MS), false);
  assert.equal(integrity.buildJournalAdmissibleRow(row, NY_CLOSE_MS), null);
  assert.equal(integrity.projectExecutableRow(row, NY_CLOSE_MS).safeStrike, null);
  assert.equal(integrity.isContractAdmissibleNow(validation, "SAFE", merged.safeStrike, NY_CLOSE_MS), false);
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, session, NY_CLOSE_MS), true);
  const indicative = integrity.projectExecutableRow(row, NY_CLOSE_MS, { indicative: true });
  assert.equal(indicative.safeStrike.strike, 68);
  assert.equal(indicative.safeStrike.conId, merged.safeStrike.conId);
  assert.equal(indicative.aggressiveStrike.strike, 71);
  assert.equal(indicative.indicativeProjection.warning, integrity.CLOSED_MARKET_INDICATIVE_WARNING);
  assert.equal(integrity.buildJournalAdmissibleRow(row, AFTER_CLOSE_MS), null);
  const card = {
    ...row,
    actionability: { actionable: false, indicative: true, atMs: NY_CLOSE_MS, reason: "validation_expired" },
  };
  const bucket = current.getCreamQualityBucket(card);
  assert.equal(bucket.bucket, "topExecutable");
  assert.equal(bucket.label, "Top indicatif — marché fermé");
  assert.equal(bucket.indicative, true);
  assert.ok(bucket.reasons.includes(integrity.CLOSED_MARKET_INDICATIVE_WARNING));
  const incomplete = { ...session, status: integrity.SCAN_DATA_STATUS.INCOMPLETE, actionable: false };
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, incomplete, NY_CLOSE_MS), false);
});

test("H3 — cotation gelée incohérente ou contrat échu : refusés hors séance", () => {
  const timing = closedTiming("2026-12-08T21:29:55.000Z");
  const coherent = validate(ibkrRow("AAPL", EXP_COMPACT, closedMarketFields("AAPL", EXP_COMPACT, timing)), undefined, { nowMs: AFTER_CLOSE_MS });
  assert.equal(coherent.validated, false);
  assert.equal(coherent.indicativeEligible, true);
  assert.ok(coherent.reasons.some((reason) => reason.includes("quote_outside_regular_session") || reason.includes("quote_frozen")));
  assert.equal(coherent.contracts.SAFE.admissible, false);
  assert.equal(coherent.contracts.SAFE.financiallyAdmissible, true);
  assert.equal(coherent.contracts.SAFE.quoteType, "frozen");
  const mismatched = withCallbacks(ibkrLeg("AAPL", 68, 0.9, 1, EXP_COMPACT), [3]);
  const mismatchRow = validate(ibkrRow("AAPL", EXP_COMPACT, {
    ...closedMarketFields("AAPL", EXP_COMPACT, timing),
    safeStrike: mismatched,
    aggressiveStrike: mismatched,
  }), undefined, { nowMs: AFTER_CLOSE_MS });
  assert.equal(mismatchRow.financiallyEligible, false);
  assert.equal(mismatchRow.indicativeEligible, false);
  assert.ok(mismatchRow.contracts.SAFE.financialReasons.includes("quote_regime_mismatch"));
  const crossedLeg = ibkrLeg("AAPL", 71, 1.2, 2, EXP_COMPACT);
  crossedLeg.ask = 0.4;
  crossedLeg.quoteEvidence = { ...crossedLeg.quoteEvidence, ask: 0.4 };
  const crossed = validate(ibkrRow("AAPL", EXP_COMPACT, {
    ...closedMarketFields("AAPL", EXP_COMPACT, timing),
    aggressiveStrike: retimeLeg(crossedLeg, timing),
  }), undefined, { nowMs: AFTER_CLOSE_MS });
  assert.equal(crossed.contracts.AGGRESSIVE.financiallyAdmissible, false);
  assert.ok(crossed.contracts.AGGRESSIVE.financialReasons.includes("book_crossed"));
  const expired = validate(
    ibkrRow("AAPL", "20261208", closedMarketFields("AAPL", "20261208", timing)),
    undefined,
    { nowMs: AFTER_CLOSE_MS, expirationYmd: "2026-12-08" },
  );
  assert.equal(expired.indicativeEligible, false);
});

async function scanClosed({ fixedNow, timing, journal = "200", overrides = {}, status = {}, retained = null, throwIbkr = false } = {}) {
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10],
    ibkr: throwIbkr
      ? () => { throw new Error("fixture_ibkr_down"); }
      : (body) => ibkrResponse(body, {
          retained: retained ?? body.tickers.map(up),
          status,
          overrides: Object.fromEntries(body.tickers.map(up).map((symbol) => [symbol, (exp, ticker) => {
            const extra = typeof overrides[ticker] === "function" ? overrides[ticker](exp, ticker) : (overrides[ticker] ?? {});
            return closedMarketFields(ticker, exp, timing, extra);
          }])),
        }),
  });
  return withHarness({ bundle: CURRENT_BUNDLE, storage: storageFor({ journal }), routes, fixedNow }, async (h) => {
    await h.refresh();
    return { session: h.scanSession(), items: h.tableItems(), combo: h.comboProps(), record, text: h.treeText(), errors: h.errors };
  });
}

function pricedLegs(symbol, expiration, safeBid, aggressiveBid) {
  return {
    safeStrike: ibkrLeg(symbol, 68, safeBid, 1, expiration),
    aggressiveStrike: ibkrLeg(symbol, 71, aggressiveBid, 2, expiration),
  };
}

test("H4 — nouveau scan après 16:00 : Top et trois Combos indicatifs, Journal non capturé", async () => {
  const timing = closedTiming("2026-12-08T21:29:55.000Z");
  const run = await scanClosed({
    fixedNow: AFTER_CLOSE_MS,
    timing,
    overrides: {
      AAPL: (exp, ticker) => pricedLegs(ticker, exp, 0.42, 0.48),
      MSFT: (exp, ticker) => pricedLegs(ticker, exp, 0.42, 0.48),
      AMD: (exp, ticker) => pricedLegs(ticker, exp, 0.42, 0.48),
      META: (exp, ticker) => pricedLegs(ticker, exp, 0.42, 0.48),
      NVDA: (exp, ticker) => ({
        ...pricedLegs(ticker, exp, 0.55, 0.62),
        putCandidates: [chainPut(ticker, exp, 69, 0.58, 21), chainPut(ticker, exp, 70, 0.60, 22)],
      }),
    },
  });
  assert.deepEqual(run.errors, []);
  assert.equal(run.session.actionable, false);
  assert.equal(run.session.indicative, true);
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.equal(run.session.statusReason, "market_closed_indicative");
  assert.equal(run.session.financialComplete, true);
  assert.equal(run.record.journal.length, 0);
  assert.ok(run.text.includes(integrity.CLOSED_MARKET_INDICATIVE_WARNING));
  assert.ok(!run.text.includes(integrity.CLOSED_MARKET_PARTIAL_INDICATIVE_WARNING));
  assert.equal(run.combo.indicative, true);
  const labels = run.combo.combos.map((combo) => combo.label).sort();
  assert.deepEqual(labels, ["AGGRESSIVE", "BALANCED", "SAFE"], run.combo.combos.map((combo) => `${combo.label}:${combo.picks?.length ?? 0}`).join(", "));
  for (const combo of run.combo.combos) {
    assert.ok(combo.picks.length > 0, `${combo.label} vide`);
    assert.ok(combo.picks.every((pick) => pick.strike && pick.bid != null && pick.ask != null), combo.label);
  }
  const top = run.items.filter((item) => current.getCreamQualityBucket(item).bucket === "topExecutable");
  assert.ok(top.length > 0);
  assert.ok(top.every((item) => item.actionability.indicative === true && item.actionability.actionable === false));
  assert.ok(top.every((item) => current.getCreamQualityBucket(item).label === "Top indicatif — marché fermé"));
  const nvda = run.items.find((item) => item.ticker === "NVDA");
  const comboNvda = run.combo.candidates.find((item) => item.ticker === "NVDA");
  const native = resolveNativeBalancedLeg({ candidate: comboNvda });
  const presentedAll = resolveDashboardModePresentation(nvda, { modeFilter: "all" });
  const presentedBalanced = resolveDashboardModePresentation(nvda, { modeFilter: "BALANCED" });
  assert.equal(presentedBalanced.displayLeg.conId, native.selectedLeg.conId);
  assert.equal(presentedBalanced.displayLeg.strike, native.selectedLeg.strike);
  if (presentedAll.bucketMode === "BALANCED") {
    assert.equal(presentedAll.displayLeg.conId, presentedBalanced.displayLeg.conId);
  }
  const balancedPick = run.combo.combos.find((combo) => combo.label === "BALANCED").picks.find((pick) => pick.ticker === "NVDA");
  if (balancedPick) assert.equal(balancedPick.conId, native.selectedLeg.conId);
  assert.ok(!run.combo.candidates.some((row) => row.safeStrike?.source === "yahoo" || row.aggressiveStrike?.source === "yahoo"));
});

test("H5 — fin de semaine : même consultation indicative, sans validation temps réel", async () => {
  const timing = closedTiming("2026-12-05T14:59:55.000Z");
  const run = await scanClosed({ fixedNow: WEEKEND_MS, timing, journal: "200" });
  assert.deepEqual(run.errors, []);
  assert.equal(run.session.indicative, true);
  assert.equal(run.session.actionable, false);
  assert.equal(run.record.journal.length, 0);
  assert.ok(run.combo.combos.every((combo) => combo.picks.length > 0));
  assert.ok(run.text.includes("Données indicatives — marché fermé"));
  assert.equal(integrity.nextNyMarketBoundaryMs(WEEKEND_MS), Date.parse("2026-12-07T14:30:00.000Z"));
});

test("H6 — échec technique hors séance : pas de Combos, pas de Journal, pas de repli Yahoo", async () => {
  const timing = closedTiming("2026-12-08T21:29:55.000Z");
  const failed = await scanClosed({ fixedNow: AFTER_CLOSE_MS, timing, throwIbkr: true, journal: "200" });
  assert.equal(failed.session.status, integrity.SCAN_DATA_STATUS.IBKR_FAILED);
  assert.notEqual(failed.session.indicative, true);
  assert.equal(failed.record.journal.length, 0);
  assert.equal(failed.combo.candidates.length, 0);
  const timedOut = await scanClosed({
    fixedNow: AFTER_CLOSE_MS,
    timing,
    retained: [],
    status: Object.fromEntries(LIQUID.map((symbol) => [symbol, "timeout"])),
  });
  assert.notEqual(timedOut.session.indicative, true);
  assert.equal(timedOut.session.actionable, false);
  assert.equal(timedOut.combo.candidates.length, 0);
  assert.equal(timedOut.record.journal.length, 0);
});

// ===========================================================================
// B1 — mode DEV hors séance : dataTradable=false nominal n'est pas un refus financier
// ===========================================================================
const DEV_ENVELOPE_WARNING = "DEV TEST - marché fermé / données possiblement figées / non tradables";

function withRequestedType(evidence, requested) {
  if (!evidence || typeof evidence !== "object") return evidence;
  return { ...evidence, marketDataTypeRequested: requested };
}
function withRequestedLeg(leg, requested) {
  if (!leg?.quoteEvidence) return leg;
  return { ...leg, quoteEvidence: withRequestedType(leg.quoteEvidence, requested) };
}
function devNominalFields(symbol, expiration, timing, extra = {}) {
  const fields = closedMarketFields(symbol, expiration, timing, extra);
  const list = (rows) => (Array.isArray(rows) ? rows.map((leg) => withRequestedLeg(leg, 2)) : rows);
  return {
    ...fields,
    devScanEnabled: true,
    dataTradable: false,
    ibkrShadowCardMode: "dev_nominal",
    marketDataTypeRequested: 2,
    marketDataTypeRequestedLabel: "frozen",
    underlyingQuoteEvidence: withRequestedType(fields.underlyingQuoteEvidence, 2),
    expectedMoveOptions: list(fields.expectedMoveOptions),
    safeStrike: withRequestedLeg(fields.safeStrike, 2),
    aggressiveStrike: withRequestedLeg(fields.aggressiveStrike, 2),
    putCandidates: list(fields.putCandidates),
  };
}

test("B1 — DEV nominal hors séance : Top et trois Combos indicatifs, sans validation live ni Journal", async () => {
  const timing = closedTiming("2026-12-08T21:29:55.000Z");
  const { routes, record } = makeRoutes({
    yahoo: [YAHOO_10],
    ibkr: (body) => {
      const response = ibkrResponse(body, {
        retained: body.tickers.map(up),
        warnings: [DEV_ENVELOPE_WARNING],
        overrides: Object.fromEntries(body.tickers.map(up).map((symbol) => [symbol, (exp, ticker) => {
          const priced = {
            AAPL: pricedLegs(ticker, exp, 0.42, 0.48),
            MSFT: pricedLegs(ticker, exp, 0.42, 0.48),
            AMD: pricedLegs(ticker, exp, 0.42, 0.48),
            META: pricedLegs(ticker, exp, 0.42, 0.48),
            NVDA: {
              ...pricedLegs(ticker, exp, 0.55, 0.62),
              putCandidates: [chainPut(ticker, exp, 69, 0.58, 21), chainPut(ticker, exp, 70, 0.6, 22)],
            },
          };
          return devNominalFields(ticker, exp, timing, priced[ticker] ?? {});
        }])),
      });
      return {
        ...response,
        configuredDevScanMode: "auto",
        devScanEnabled: true,
        marketRegime: "CLOSED_WEEKDAY",
        dataTradable: false,
        warning: DEV_ENVELOPE_WARNING,
        marketDataTypeRequested: 2,
        marketDataTypeRequestedLabel: "frozen",
      };
    },
  });
  const run = await withHarness({
    bundle: CURRENT_BUNDLE,
    storage: storageFor({ journal: "200" }),
    routes,
    fixedNow: AFTER_CLOSE_MS,
  }, async (h) => {
    await h.refresh();
    return { session: h.scanSession(), items: h.tableItems(), combo: h.comboProps(), record, text: h.treeText(), errors: h.errors };
  });
  assert.deepEqual(run.errors, []);
  assert.equal(run.session.indicative, true);
  assert.equal(run.session.actionable, false);
  assert.equal(run.session.statusReason, "market_closed_indicative");
  assert.equal(run.session.financialComplete, true);
  assert.equal(run.record.journal.length, 0);
  assert.ok(run.text.includes("Données indicatives — marché fermé"));
  assert.ok(!run.text.includes(integrity.CLOSED_MARKET_PARTIAL_INDICATIVE_WARNING));
  const top = run.items.filter((item) => current.getCreamQualityBucket(item).bucket === "topExecutable");
  assert.ok(top.length > 0);
  assert.ok(top.every((item) => current.getCreamQualityBucket(item).label === "Top indicatif — marché fermé"));
  assert.deepEqual(run.combo.combos.map((combo) => combo.label).sort(), ["AGGRESSIVE", "BALANCED", "SAFE"]);
  assert.ok(run.combo.combos.every((combo) => combo.picks.length > 0));
  for (const item of run.items) {
    assert.equal(item.ibkrValidation.validated, false);
    assert.equal(item.ibkrValidation.indicativeEligible, true);
    assert.ok(item.ibkrValidation.reasons.includes("ibkr_data_not_tradable"));
    assert.ok(!item.ibkrValidation.financialReasons.includes("ibkr_data_not_tradable"));
    assert.equal(item.ibkrValidation.contracts.SAFE.quoteType, "frozen");
    assert.equal(integrity.isRowActionableForSession(item, run.session.id, AFTER_CLOSE_MS), false);
    assert.equal(integrity.buildJournalAdmissibleRow(item, AFTER_CLOSE_MS), null);
    assert.equal(current.getIbkrActionabilityStatus(item).label, "Indicatif — marché fermé");
  }
  assert.ok(run.combo.candidates.every((row) => row.indicativeProjection && row.executableProjection == null));
});

test("B1 — devIncomplete, cause absente ou séance ouverte : dataTradable=false reste bloquant", () => {
  const timing = closedTiming("2026-12-08T21:29:55.000Z");
  const nominal = devNominalFields("AAPL", EXP_COMPACT, timing);
  const check = (fields, nowMs = AFTER_CLOSE_MS, expirationYmd = "2026-12-11") =>
    validate(ibkrRow("AAPL", EXP_COMPACT, fields), undefined, { nowMs, expirationYmd });
  const incomplete = check({ ...nominal, devIncompleteMarketData: true, ibkrShadowCardMode: "dev_incomplete" });
  assert.equal(incomplete.indicativeEligible, false);
  assert.ok(incomplete.financialReasons.includes("ibkr_data_not_tradable"));
  assert.ok(incomplete.reasons.includes("ibkr_data_not_tradable"));
  const incompleteButNominalMode = check({ ...nominal, devIncompleteMarketData: true, ibkrShadowCardMode: "dev_nominal" });
  assert.equal(incompleteButNominalMode.indicativeEligible, false);
  assert.ok(incompleteButNominalMode.financialReasons.includes("ibkr_data_not_tradable"));
  const noCause = check({ ...closedMarketFields("AAPL", EXP_COMPACT, timing), dataTradable: false });
  assert.equal(noCause.indicativeEligible, false);
  assert.ok(noCause.financialReasons.includes("ibkr_data_not_tradable"));
  const devFlagAlone = check({ ...closedMarketFields("AAPL", EXP_COMPACT, timing), dataTradable: false, devScanEnabled: true });
  assert.equal(devFlagAlone.indicativeEligible, false);
  assert.ok(devFlagAlone.financialReasons.includes("ibkr_data_not_tradable"));
  const duringSession = check(nominal, FIXTURE_NOW_MS);
  assert.equal(duringSession.validated, false);
  assert.equal(duringSession.indicativeEligible, false);
  assert.ok(duringSession.reasons.includes("ibkr_data_not_tradable"));
  assert.ok(duringSession.financialReasons.includes("ibkr_data_not_tradable"));
  const crossedLeg = ibkrLeg("AAPL", 71, 1.2, 2, EXP_COMPACT);
  crossedLeg.ask = 0.4;
  crossedLeg.quoteEvidence = { ...crossedLeg.quoteEvidence, ask: 0.4 };
  const crossed = check({ ...nominal, aggressiveStrike: withRequestedLeg(retimeLeg(crossedLeg, timing), 2) });
  assert.equal(crossed.contracts.AGGRESSIVE.financiallyAdmissible, false);
  assert.ok(crossed.contracts.AGGRESSIVE.financialReasons.includes("book_crossed"));
});

// ===========================================================================
// B2 — incomplétude isolable : un échec par symbole ne retire pas les autres
// ===========================================================================
const PARTIAL_WARNING = integrity.CLOSED_MARKET_PARTIAL_INDICATIVE_WARNING;
const CLOSED_TIMING = () => closedTiming("2026-12-08T21:29:55.000Z");

function indicativeLegs(symbol, expiration) {
  if (symbol === "NVDA") {
    return {
      ...pricedLegs(symbol, expiration, 0.55, 0.62),
      putCandidates: [chainPut(symbol, expiration, 69, 0.58, 21), chainPut(symbol, expiration, 70, 0.6, 22)],
    };
  }
  if (["AAPL", "MSFT", "AMD", "META"].includes(symbol)) return pricedLegs(symbol, expiration, 0.42, 0.48);
  return {};
}

function devEnvelope(response, extra = {}) {
  return {
    ...response,
    configuredDevScanMode: "auto",
    devScanEnabled: true,
    marketRegime: "CLOSED_WEEKDAY",
    dataTradable: false,
    warning: DEV_ENVELOPE_WARNING,
    marketDataTypeRequested: 2,
    marketDataTypeRequestedLabel: "frozen",
    ...extra,
  };
}

function partialIndicativeSession(extra = {}) {
  return {
    id: "S1",
    status: integrity.SCAN_DATA_STATUS.INCOMPLETE,
    actionable: false,
    indicative: true,
    transportComplete: true,
    financialComplete: false,
    statusReason: "ibkr_symbol_timeouts",
    verdicts: {
      partitionValid: true,
      incomplete: true,
      batchFailureCount: 0,
      unexpectedCount: 0,
      counters: { analyzed: 246 },
      incompleteCauses: ["symbol_timeouts"],
    },
    ...extra,
  };
}

async function scanDevClosed({
  symbols = LIQUID,
  retained = null,
  status = {},
  omit = [],
  extraShortlist = [],
  conflict = [],
  fixedNow = AFTER_CLOSE_MS,
  depth = null,
  batchSize = null,
  journal = "200",
  rowExtra = indicativeLegs,
  rowAfter = () => ({}),
  envelope = {},
  transform = null,
  throwOnBatch = null,
} = {}) {
  const timing = CLOSED_TIMING();
  const kept = retained ?? symbols.filter((symbol) => !omit.includes(symbol) && !status[symbol] && !conflict.includes(symbol));
  const { routes, record } = makeRoutes({
    yahoo: [symbols.map(yahooRow)],
    batchSize,
    ibkr: (body, index) => {
      if (throwOnBatch?.(index, body)) throw new Error("fixture_ibkr_down");
      const tickers = body.tickers.map(up);
      const response = ibkrResponse(body, {
        retained: kept.filter((symbol) => tickers.includes(symbol)),
        status,
        omit,
        extraShortlist,
        conflict,
        warnings: [DEV_ENVELOPE_WARNING],
        overrides: Object.fromEntries(tickers.map((symbol) => [symbol, (exp, ticker) => ({
          ...devNominalFields(ticker, exp, timing, rowExtra(ticker, exp) ?? {}),
          ...(rowAfter(ticker, exp) ?? {}),
        })])),
      });
      const wrapped = devEnvelope(response, envelope);
      return typeof transform === "function" ? transform(wrapped, index, body) : wrapped;
    },
  });
  return withHarness({
    bundle: CURRENT_BUNDLE,
    storage: storageFor({ journal, topN: Math.max(symbols.length, 10), depth: depth ?? Math.max(symbols.length, 10) }),
    routes,
    fixedNow,
  }, async (h) => {
    await h.refresh();
    return { session: h.scanSession(), items: h.tableItems(), combo: h.comboProps(), record, text: h.treeText(), errors: h.errors };
  });
}

function assertPartialIndicative(run, reason) {
  assert.deepEqual(run.errors, []);
  assert.equal(run.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.notEqual(run.session.status, integrity.SCAN_DATA_STATUS.VALIDATED);
  assert.equal(run.session.actionable, false);
  assert.equal(run.session.indicative, true);
  assert.equal(run.session.financialComplete, false);
  assert.equal(run.session.transportComplete, true);
  assert.equal(run.session.statusReason, reason);
  assert.equal(run.record.journal.length, 0);
  const archived = run.record.archives.map((body) => body.metadata?.integrity).filter(Boolean);
  assert.ok(archived.some((meta) => meta.status === "incomplete" && meta.executable === false));
  assert.ok(run.text.includes(PARTIAL_WARNING));
  assert.ok(!run.text.includes(integrity.CLOSED_MARKET_INDICATIVE_WARNING));
  assert.ok(run.text.includes(`raison : ${reason}`));
  assert.ok(run.text.includes("validation financière incomplète"));
  assert.equal(run.combo.indicative, true);
  assert.equal(run.combo.indicativeWarning, PARTIAL_WARNING);
  assert.deepEqual(
    run.combo.combos.map((combo) => combo.label).sort(),
    ["AGGRESSIVE", "BALANCED", "SAFE"],
    run.combo.combos.map((combo) => `${combo.label}:${combo.picks?.length ?? 0}`).join(", "),
  );
  for (const combo of run.combo.combos) {
    assert.ok(combo.picks.length > 0, combo.label);
    assert.ok(combo.picks.every((pick) => pick.strike != null && pick.bid != null && pick.ask != null), combo.label);
  }
  const aapl = run.items.find((item) => item.ticker === "AAPL");
  assert.equal(aapl.ibkrValidation.validated, false);
  assert.equal(aapl.ibkrValidation.indicativeEligible, true);
  assert.ok(aapl.ibkrValidation.reasons.includes("ibkr_data_not_tradable"));
  assert.ok(!aapl.ibkrValidation.financialReasons.includes("ibkr_data_not_tradable"));
  assert.equal(aapl.ibkrValidation.contracts.SAFE.quoteType, "frozen");
  assert.equal(aapl.actionability.indicative, true);
  assert.equal(aapl.actionability.actionable, false);
  assert.equal(aapl.actionability.indicativeWarning, PARTIAL_WARNING);
  assert.equal(integrity.isRowActionableForSession(aapl, run.session.id, AFTER_CLOSE_MS), false);
  assert.equal(integrity.buildJournalAdmissibleRow(aapl, AFTER_CLOSE_MS), null);
  const top = run.items.filter((item) => current.getCreamQualityBucket(item).bucket === "topExecutable");
  assert.ok(top.some((item) => item.ticker === "AAPL"));
  assert.ok(top.every((item) => current.getCreamQualityBucket(item).reasons.includes(PARTIAL_WARNING)));
}

function assertGloballyBlocked(run) {
  assert.notEqual(run.session.indicative, true);
  assert.equal(run.session.actionable, false);
  assert.notEqual(run.session.status, integrity.SCAN_DATA_STATUS.VALIDATED);
  assert.equal(run.record.journal.length, 0);
  assert.equal(run.combo.candidates.length, 0);
  assert.ok(!run.text.includes(PARTIAL_WARNING));
  const top = run.items.filter((item) => current.getCreamQualityBucket(item).bucket === "topExecutable");
  assert.equal(top.length, 0);
}

test("B2 — le même contrat admissible passe si l'écart est par symbole, et reste bloqué si le lot est en défaut", () => {
  const eligible = [{ ibkrValidation: { indicativeEligible: true } }];
  const classify = (symbols, spec, envelope = {}, batches) => {
    const body = { tickers: symbols, expiration: EXP_COMPACT };
    const payload = devEnvelope(ibkrResponse(body, { warnings: [DEV_ENVELOPE_WARNING], ...spec }), envelope);
    return integrity.classifyIbkrVerdicts({
      batches: batches ?? [{ symbols, payload }],
      expectedExpiration: EXP_COMPACT,
    });
  };
  const decide = (verdicts) => integrity.resolveIbkrSessionOutcome({ verdicts, appliedRows: eligible });
  const kept = LIQUID.filter((symbol) => symbol !== "ORCL");
  const timeout = decide(classify(LIQUID, { retained: kept, status: { ORCL: "timeout" } }));
  const errors = decide(classify(LIQUID, {
    retained: LIQUID.filter((symbol) => !["NFLX", "AVGO", "ORCL"].includes(symbol)),
    status: { NFLX: "error", AVGO: "error", ORCL: "error" },
  }));
  const missing = decide(classify(LIQUID, { retained: kept, omit: ["ORCL"] }));
  const individual = decide(classify(LIQUID, { retained: kept, conflict: ["ORCL"] }));
  for (const outcome of [timeout, errors, missing, individual]) {
    assert.equal(outcome.indicative, true, outcome.reason);
    assert.equal(outcome.actionable, false);
    assert.equal(outcome.financialComplete, false);
    assert.equal(outcome.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
    assert.equal(integrity.incompletenessIsIsolatable(outcome.verdicts, outcome.transportComplete), true);
  }
  assert.equal(timeout.reason, "ibkr_symbol_timeouts");
  assert.equal(errors.reason, "ibkr_symbol_errors");
  assert.equal(missing.reason, "ibkr_partial_response");
  assert.equal(individual.reason, "ibkr_integrity_conflict");
  const noReliable = integrity.resolveIbkrSessionOutcome({
    verdicts: classify(LIQUID, { retained: kept, status: { ORCL: "timeout" } }),
    appliedRows: [{ ibkrValidation: { indicativeEligible: false } }],
  });
  assert.notEqual(noReliable.indicative, true);
  assert.equal(noReliable.reason, "ibkr_symbol_timeouts");
  assert.equal(noReliable.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  const blocked = [
    decide(classify(LIQUID, { retained: LIQUID }, { expiration: "20261218" })),
    decide(classify(LIQUID, { retained: LIQUID }, { source: "YAHOO" })),
    decide(classify(LIQUID, { retained: LIQUID, extraShortlist: ["ZZZZ"] })),
    decide(classify(LIQUID, { retained: [] }, {}, [{ symbols: LIQUID, error: new Error("down") }])),
    decide(classify(LIQUID, { retained: [], status: Object.fromEntries(LIQUID.map((symbol) => [symbol, "timeout"])) })),
  ];
  assert.equal(blocked[0].reason, "ibkr_envelope_expiration_mismatch");
  assert.equal(blocked[1].reason, "ibkr_envelope_source_invalid");
  assert.equal(blocked[2].reason, "ibkr_unexpected_symbols");
  assert.equal(blocked[3].reason, "ibkr_batch_request_failed");
  assert.equal(blocked[4].status, integrity.SCAN_DATA_STATUS.IBKR_FAILED);
  for (const outcome of blocked) {
    assert.notEqual(outcome.indicative, true, outcome.reason);
    assert.equal(outcome.actionable, false);
    assert.equal(integrity.incompletenessIsIsolatable(outcome.verdicts, outcome.transportComplete), false);
  }
});

test("B2 — barrière : session inconnue, mélange, échéance, historique, scan en cours, réouverture, contrat échu", () => {
  const timing = CLOSED_TIMING();
  const fields = devNominalFields("AAPL", EXP_COMPACT, timing, indicativeLegs("AAPL", EXP_COMPACT));
  const ibkr = ibkrRow("AAPL", EXP_COMPACT, fields);
  const validation = validate(ibkr, undefined, { nowMs: AFTER_CLOSE_MS });
  const row = { ...mergedFor(ibkr), scanSessionId: "S1", ibkrValidation: validation };
  const session = partialIndicativeSession();
  assert.equal(validation.indicativeEligible, true, validation.financialReasons.join(","));
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, session, AFTER_CLOSE_MS), true);
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, null, AFTER_CLOSE_MS), false);
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, { ...session, id: "" }, AFTER_CLOSE_MS), false);
  assert.equal(integrity.isRowIndicativeForClosedMarket({ ...row, scanSessionId: "S2" }, session, AFTER_CLOSE_MS), false);
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, { ...session, id: "S2" }, AFTER_CLOSE_MS), false);
  for (const status of [
    integrity.SCAN_DATA_STATUS.RUNNING,
    integrity.SCAN_DATA_STATUS.INVALIDATED,
    integrity.SCAN_DATA_STATUS.HISTORICAL,
    integrity.SCAN_DATA_STATUS.IBKR_FAILED,
    integrity.SCAN_DATA_STATUS.YAHOO_FAILED,
    integrity.SCAN_DATA_STATUS.IDLE,
  ]) {
    assert.equal(integrity.isRowIndicativeForClosedMarket(row, { ...session, status }, AFTER_CLOSE_MS), false, status);
  }
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, session, FIXTURE_NOW_MS), false);
  assert.notEqual(integrity.resolveNyRegularSession(FIXTURE_NOW_MS), null);
  const hostile = partialIndicativeSession({
    verdicts: { ...session.verdicts, batchFailureCount: 1, incompleteCauses: ["envelope_expiration_mismatch", "symbol_timeouts"] },
  });
  assert.equal(integrity.isRowIndicativeForClosedMarket(row, hostile, AFTER_CLOSE_MS), false);
  const expiredFields = devNominalFields("AAPL", "20261208", timing, indicativeLegs("AAPL", "20261208"));
  const expiredIbkr = ibkrRow("AAPL", "20261208", expiredFields);
  const expiredValidation = validate(expiredIbkr, undefined, { nowMs: AFTER_CLOSE_MS, expirationYmd: "2026-12-08" });
  const expiredRow = { ...mergedFor(expiredIbkr), scanSessionId: "S1", ibkrValidation: expiredValidation };
  assert.equal(expiredValidation.indicativeEligible, false);
  assert.equal(integrity.isRowIndicativeForClosedMarket(expiredRow, session, AFTER_CLOSE_MS), false);
});

test("B2 — plusieurs erreurs isolables hors séance : les autres contrats alimentent Top et Combos", async () => {
  const errored = ["NFLX", "AVGO", "ORCL"];
  const run = await scanDevClosed({
    retained: LIQUID.filter((symbol) => !errored.includes(symbol)),
    status: Object.fromEntries(errored.map((symbol) => [symbol, "error"])),
  });
  assertPartialIndicative(run, "ibkr_symbol_errors");
  assert.equal(run.session.verdicts.counts.error, 3);
  assert.equal(run.session.verdicts.counts.timeout, 0);
  for (const symbol of errored) assert.equal(run.items.some((item) => item.ticker === symbol), false, symbol);
  assert.ok(run.combo.candidates.every((row) => !errored.includes(row.ticker)));
});

test("B2 — absence de verdict isolable : le symbole absent est exclu, les autres restent indicatifs", async () => {
  const run = await scanDevClosed({
    retained: LIQUID.filter((symbol) => symbol !== "ORCL"),
    omit: ["ORCL"],
  });
  assertPartialIndicative(run, "ibkr_partial_response");
  assert.equal(run.session.verdicts.counts.noVerdict, 1);
  assert.equal(run.items.some((item) => item.ticker === "ORCL"), false);
});

test("B2 — conflit individuel : le symbole contradictoire sort, les autres contrats restent", async () => {
  const run = await scanDevClosed({
    retained: LIQUID.filter((symbol) => symbol !== "ORCL"),
    conflict: ["ORCL"],
  });
  assertPartialIndicative(run, "ibkr_integrity_conflict");
  assert.equal(run.session.verdicts.counts.integrityConflict, 1);
  assert.equal(run.items.some((item) => item.ticker === "ORCL"), false);
  assert.ok(run.combo.candidates.every((row) => row.ticker !== "ORCL"));
});

test("B2 — carnet croisé et provenance individuelle : seuls ces contrats sortent", async () => {
  const run = await scanDevClosed({
    rowExtra: (symbol, expiration) => {
      if (symbol !== "AMD") return indicativeLegs(symbol, expiration);
      const cross = (strike, bid, index) => {
        const leg = ibkrLeg(symbol, strike, bid, index, expiration);
        const ask = Number((bid * 0.4).toFixed(4));
        leg.ask = ask;
        leg.quoteEvidence = { ...leg.quoteEvidence, ask };
        return leg;
      };
      return { safeStrike: cross(68, 0.9, 1), aggressiveStrike: cross(71, 1.2, 2) };
    },
    rowAfter: (symbol) => (symbol === "MSFT" ? { underlyingPriceSource: "close" } : {}),
  });
  assert.deepEqual(run.errors, []);
  assert.equal(run.session.indicative, true);
  assert.equal(run.session.financialComplete, true);
  assert.equal(run.session.statusReason, "market_closed_indicative");
  assert.ok(run.text.includes(integrity.CLOSED_MARKET_INDICATIVE_WARNING));
  assert.ok(!run.text.includes(PARTIAL_WARNING));
  assert.equal(run.record.journal.length, 0);
  const amd = run.items.find((item) => item.ticker === "AMD");
  const msft = run.items.find((item) => item.ticker === "MSFT");
  assert.equal(amd.ibkrValidation.indicativeEligible, false);
  assert.equal(amd.ibkrValidation.contracts.SAFE.financiallyAdmissible, false);
  assert.ok(amd.ibkrValidation.contracts.SAFE.financialReasons.includes("book_crossed"));
  assert.ok(amd.ibkrValidation.contracts.AGGRESSIVE.financialReasons.includes("book_crossed"));
  assert.equal(msft.ibkrValidation.indicativeEligible, false);
  assert.ok(msft.ibkrValidation.financialReasons.includes("underlying_close_only"));
  assert.ok(run.combo.candidates.every((row) => row.ticker !== "AMD" && row.ticker !== "MSFT"));
  assert.ok(run.combo.combos.every((combo) => combo.picks.length > 0));
  assert.ok(run.combo.candidates.some((row) => row.ticker === "AAPL"));
});

test("B2 — échec complet, lot interrompu, provenance globale ou symbole inattendu : aucun Combo", async () => {
  const failed = await scanDevClosed({
    retained: [],
    status: Object.fromEntries(LIQUID.map((symbol) => [symbol, "error"])),
  });
  assertGloballyBlocked(failed);
  assert.equal(failed.session.status, integrity.SCAN_DATA_STATUS.IBKR_FAILED);
  const interrupted = await scanDevClosed({ batchSize: 5, throwOnBatch: (index) => index === 2 });
  assertGloballyBlocked(interrupted);
  assert.equal(interrupted.session.transportComplete, false);
  const foreign = await scanDevClosed({ envelope: { source: "YAHOO" } });
  assertGloballyBlocked(foreign);
  assert.equal(foreign.session.statusReason, "ibkr_envelope_source_invalid");
  const unexpected = await scanDevClosed({ extraShortlist: ["ZZZZ"] });
  assertGloballyBlocked(unexpected);
  assert.equal(unexpected.session.transportComplete, false);
  const shifted = await scanDevClosed({
    batchSize: 5,
    transform: (response, index) => (index === 2 ? { ...response, expiration: "20261218" } : response),
  });
  assertGloballyBlocked(shifted);
  assert.equal(shifted.session.statusReason, "ibkr_envelope_expiration_mismatch");
  const empty = await scanDevClosed({
    symbols: ["AAPL", "MSFT", "NVDA", "ORCL"],
    retained: ["AAPL", "MSFT", "NVDA"],
    status: { ORCL: "timeout" },
    rowAfter: (symbol) => (symbol === "ORCL" ? {} : { underlyingPriceSource: "close" }),
  });
  assertGloballyBlocked(empty);
  assert.equal(empty.session.statusReason, "ibkr_symbol_timeouts");
  assert.equal(empty.session.status, integrity.SCAN_DATA_STATUS.INCOMPLETE);
  assert.ok((empty.session.verdicts?.counters?.analyzed ?? 0) > 0);
});

test("B2 — séance ouverte : le correctif B1 et le timeout ne rendent rien d'indicatif ni d'actionnable", async () => {
  const run = await scanDevClosed({
    fixedNow: FIXTURE_NOW_MS,
    retained: LIQUID.filter((symbol) => symbol !== "ORCL"),
    status: { ORCL: "timeout" },
  });
  assertGloballyBlocked(run);
  assert.equal(run.session.statusReason, "ibkr_symbol_timeouts");
  const aapl = run.items.find((item) => item.ticker === "AAPL");
  assert.equal(aapl.ibkrValidation.indicativeEligible, false);
  assert.equal(aapl.ibkrValidation.validated, false);
  assert.ok(aapl.ibkrValidation.financialReasons.includes("ibkr_data_not_tradable"));
  assert.equal(integrity.isRowIndicativeForClosedMarket(aapl, run.session, FIXTURE_NOW_MS), false);
  assert.equal(integrity.isRowActionableForSession(aapl, run.session.id, FIXTURE_NOW_MS), false);
  assert.equal(integrity.buildJournalAdmissibleRow(aapl, FIXTURE_NOW_MS), null);
});

test("B2 — reproduction du scan DEV réel : 247 transmis, 40 retenus, 206 rejets, 1 timeout", { timeout: 180000 }, async () => {
  const extra = Array.from({ length: 237 }, (_, index) => `Z${String(index).padStart(3, "0")}`);
  const symbols = [...LIQUID, ...extra];
  const closeSource = new Set(["Z021", "Z022", "Z023", "Z024"]);
  const crossed = new Set(["Z025", "Z026", "Z027", "Z028"]);
  const incompleteDev = "Z029";
  const timeoutSymbol = "Z030";
  const retained = [...LIQUID, ...extra.slice(0, 30)];
  assert.equal(symbols.length, 247);
  assert.equal(retained.length, 40);
  assert.equal(symbols.filter((symbol) => !retained.includes(symbol) && symbol !== timeoutSymbol).length, 206);
  const crossLeg = (symbol, expiration, strike, bid, index) => {
    const leg = ibkrLeg(symbol, strike, bid, index, expiration);
    const ask = Number((bid * 0.4).toFixed(4));
    leg.ask = ask;
    leg.quoteEvidence = { ...leg.quoteEvidence, ask };
    return leg;
  };
  const run = await scanDevClosed({
    symbols,
    retained,
    status: { [timeoutSymbol]: "timeout" },
    depth: 247,
    rowExtra: (symbol, expiration) => {
      if (crossed.has(symbol)) {
        return {
          safeStrike: crossLeg(symbol, expiration, 68, 0.9, 1),
          aggressiveStrike: crossLeg(symbol, expiration, 71, 1.2, 2),
        };
      }
      return indicativeLegs(symbol, expiration);
    },
    rowAfter: (symbol) => {
      if (closeSource.has(symbol)) return { underlyingPriceSource: "close" };
      if (symbol === incompleteDev) return { devIncompleteMarketData: true, ibkrShadowCardMode: "dev_incomplete" };
      return {};
    },
  });
  const sent = run.record.ibkrBodies.flatMap((body) => body.tickers.map(up));
  assert.equal(sent.length, 247, `lots=${run.record.ibkrBodies.length}`);
  assert.equal(new Set(sent).size, 247);
  assert.equal(run.session.verdicts.transmittedCount, 247);
  assert.equal(run.session.verdicts.counters.receptionAttested, 247);
  assert.equal(run.session.verdicts.counters.verdictObserved, 247);
  assert.equal(run.session.verdicts.counters.analyzed, 246);
  assert.equal(run.session.verdicts.counts.confirmedRetained, 40);
  assert.equal(run.session.verdicts.counts.confirmedFinancialRejected, 206);
  assert.equal(run.session.verdicts.counts.error, 0);
  assert.equal(run.session.verdicts.counts.timeout, 1);
  assert.equal(run.session.verdicts.counts.noVerdict, 0);
  assert.equal(run.session.verdicts.counts.integrityConflict, 0);
  assert.deepEqual(run.session.verdicts.incompleteCauses, ["symbol_timeouts"]);
  assertPartialIndicative(run, "ibkr_symbol_timeouts");
  assert.equal(run.items.length, 40);
  assert.equal(run.items.some((item) => item.ticker === timeoutSymbol), false);
  const eligible = run.items.filter((item) => item.ibkrValidation?.indicativeEligible === true);
  const refused = run.items.filter((item) => item.ibkrValidation?.indicativeEligible !== true);
  assert.ok(eligible.length > 0 && eligible.length < 40, `admissibles ${eligible.length}`);
  assert.equal(refused.length, 9);
  for (const symbol of [...closeSource, ...crossed, incompleteDev]) {
    const item = run.items.find((row) => row.ticker === symbol);
    assert.equal(item.ibkrValidation.indicativeEligible, false, symbol);
    assert.equal(item.actionability.indicative, false, symbol);
  }
  const crossedRow = run.items.find((item) => item.ticker === "Z025");
  assert.ok(crossedRow.ibkrValidation.contracts.SAFE.financialReasons.includes("book_crossed"));
  assert.ok(run.items.find((item) => item.ticker === "Z021").ibkrValidation.financialReasons.includes("underlying_close_only"));
  assert.ok(run.items.find((item) => item.ticker === incompleteDev).ibkrValidation.financialReasons.includes("ibkr_data_not_tradable"));
  const banned = new Set([...closeSource, ...crossed, incompleteDev, timeoutSymbol]);
  assert.ok(run.combo.candidates.every((row) => !banned.has(row.ticker)));
  assert.ok(run.combo.combos.every((combo) => combo.picks.every((pick) => !banned.has(pick.ticker))));
  assert.equal(run.combo.candidates[0].indicativeProjection.warning, PARTIAL_WARNING);
  assert.equal(run.combo.candidates[0].executableProjection ?? null, null);
  const aapl = run.items.find((item) => item.ticker === "AAPL");
  const rawSafe = aapl.ibkrDirect.safeStrike.quoteEvidence;
  assert.equal(rawSafe.marketDataTypeRequested, 2);
  assert.equal(rawSafe.marketDataTypeObserved, 2);
  assert.equal(aapl.ibkrDirect.devScanEnabled, true);
  assert.equal(aapl.ibkrDirect.dataTradable, false);
  assert.equal(aapl.ibkrDirect.ibkrShadowCardMode, "dev_nominal");
});

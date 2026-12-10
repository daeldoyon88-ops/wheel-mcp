// Lot A — fraîcheur des métriques du classement de priorité IBKR.
//
// Le vrai composant Dashboard (dashboard.jsx, bundle esbuild en mémoire) est exécuté avec un
// runtime de hooks minimal : useState/useMemo/useCallback/useRef/useEffect conservent la
// sémantique React utile ici (état lu à la valeur du rendu, rendu et effets différés après les
// setState, refs mises à jour par effet). Le vrai handleRefreshShortlist appelle donc le vrai
// runAutoIbkrDirectScan, avec les mêmes fermetures que dans le navigateur.
// Réseau : même protection que app/scanners/wheelScanCapacity400.test.mjs (fetch qui lève),
// seules les routes de fixture /scan_shortlist et /ibkr/shadow/scan répondent ; net.connect lève.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Protection réseau globale, active dès le chargement du module (même schéma que wheelScanCapacity400).
globalThis.fetch = async () => {
  throw new Error("Network forbidden in IBKR priority freshness fixtures");
};

const require = createRequire(import.meta.url);
const { buildSync } = require("esbuild");
const directory = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(directory, "..", "..");
const SOURCE_PATH = path.join(directory, "dashboard.jsx");
const PRE_IBKR_POOL_PATH = path.join(directory, "preIbkrPool.js");
const REFERENCE_COMMIT = "2ce71307069cf48baad239fd45dd3ed085d970bf";
const CURRENT_SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const HAS_TABLE_HELPER = CURRENT_SOURCE.includes("function buildCurrentScanCandidateBySymbol(");

function readReferenceFile(relativePath) {
  try {
    return execFileSync("git", ["show", `${REFERENCE_COMMIT}:${relativePath}`], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}
const REFERENCE_SOURCE = readReferenceFile("wheel-dashboard/src/dashboard.jsx");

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

const CURRENT_BUNDLE = bundleDashboard(CURRENT_SOURCE, [
  "computeIbkrPriorityScore",
  "toDashboardCandidate",
  ...(HAS_TABLE_HELPER ? ["buildCurrentScanCandidateBySymbol"] : []),
]);
const REFERENCE_BUNDLE = REFERENCE_SOURCE
  ? bundleDashboard(REFERENCE_SOURCE, ["computeIbkrPriorityScore", "toDashboardCandidate"])
  : null;

// ---------------------------------------------------------------------------
// Runtime de hooks minimal (un seul composant racine, enfants non rendus).
// ---------------------------------------------------------------------------
function createHookRuntime(errors) {
  const slots = [];
  let cursor = 0;
  let effectQueue = [];
  let scheduled = false;
  let component = null;
  let renders = 0;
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
    if (renders > 2000) throw new Error("hook runtime: render loop");
    component();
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

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

/**
 * @param {{ bundle: string, storage: ReturnType<typeof createStorage>, routes: Record<string, (body: any) => any> }} options
 */
async function createDashboardHarness({ bundle, storage, routes }) {
  const errors = [];
  const logs = [];
  const fetchCalls = [];
  const liveTimers = new Map();
  let inflight = 0;
  const runtime = createHookRuntime(errors);

  const saved = {
    fetch: globalThis.fetch,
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
    throw new Error("Network forbidden in IBKR priority freshness fixtures");
  };
  net.connect = forbidden;
  net.createConnection = forbidden;
  net.Socket.prototype.connect = forbidden;

  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    const method = String(options.method || "GET").toUpperCase();
    const pathname = new URL(href).pathname;
    const body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    fetchCalls.push({ method, pathname, body });
    const handler = routes[`${method} ${pathname}`];
    if (!handler) throw new Error(`Network forbidden in IBKR priority freshness fixtures: ${method} ${pathname}`);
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

  const settle = async () => {
    let quiet = 0;
    for (let tick = 0; tick < 2000; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => realSetTimeout(resolve, 0));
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
    const found = runtime.slots.filter(
      (slot) => slot?.kind === "callback" && String(slot.value).includes(marker)
    );
    assert.equal(found.length, 1, `callback ${marker}`);
    return found[0].value;
  };

  return {
    errors,
    logs,
    fetchCalls,
    settle,
    async refresh(options) {
      const handleRefreshShortlist = latestCallback("[REFRESH_GUARD]");
      await handleRefreshShortlist(options);
      await settle();
    },
    ibkrScanCalls() {
      return fetchCalls.filter((call) => call.pathname === "/ibkr/shadow/scan");
    },
    /** Diagnostics de classement IBKR publiés par le dernier runAutoIbkrDirectScan. */
    rankDiagnostics() {
      const slot = runtime.slots.find(
        (candidate) =>
          candidate?.kind === "state" &&
          Array.isArray(candidate.value) &&
          candidate.value.length > 0 &&
          candidate.value.every(
            (row) => row && typeof row === "object" && "ibkrPriorityScore" in row && "yahooRank" in row
          )
      );
      return slot ? slot.value : [];
    },
    /** Map candidateByTickerForPreIbkr du dernier rendu (état React). */
    preIbkrCandidateMemo() {
      const slot = runtime.slots.find(
        (candidate) => candidate?.kind === "memo" && /new Map\(\s*enrichedCandidates\s*\.map/.test(candidate.source)
      );
      assert.ok(slot, "memo candidateByTickerForPreIbkr introuvable");
      return slot.value;
    },
    /** backendCandidates du dernier rendu, identifié par la liste de symboles attendue. */
    stateArrayWithTickers(tickers) {
      const slot = runtime.slots.find(
        (candidate) =>
          candidate?.kind === "state" &&
          Array.isArray(candidate.value) &&
          candidate.value.length === tickers.length &&
          candidate.value.every((row, index) => row?.ticker === tickers[index])
      );
      assert.ok(slot, "état mapped introuvable");
      return slot.value;
    },
    ibkrSendLogs() {
      return logs.filter((entry) => entry.args[0] === "[IBKR_AUTO_SEND]").map((entry) => entry.args[1]);
    },
    teardown: restore,
  };
}

// ---------------------------------------------------------------------------
// Fixtures Yahoo / IBKR.
// ---------------------------------------------------------------------------
const STRONG = { premium: 0.8, spreadPct: 4, iv: 0.5, trend: "bullish", momentum: "positive", supportStatus: "strike_below_support", earningsSoon: false };
const MEDIUM = { premium: 0.6, spreadPct: 15, iv: 0.2, trend: "neutral", momentum: "negative", supportStatus: "", earningsSoon: false };
const WEAK = { premium: 0.2, spreadPct: 30, iv: 0.2, trend: "bearish", momentum: "negative", supportStatus: "strike_above_support", earningsSoon: true };

function yahooRow(symbol, spec) {
  const { premium, spreadPct, iv, trend, momentum, supportStatus, earningsSoon, expectedMoveStatus = "OK" } = spec;
  const leg = (strike, prem) =>
    prem == null
      ? null
      : {
          strike,
          bid: prem,
          ask: Number((prem * (1 + (spreadPct ?? 10) / 100)).toFixed(4)),
          premium: prem,
          premiumUsed: prem,
          impliedVolatility: iv,
          weeklyYield: prem / strike,
          popProfitEstimated: 0.85,
          ...(spreadPct == null ? {} : { spreadPct }),
          liquidity: spreadPct == null ? null : { spreadPct, openInterest: 800, volume: 200 },
        };
  return {
    symbol,
    currentPrice: 50,
    lowerBound: 44,
    expectedMoveLow: 44,
    expectedMove: 6,
    targetPremium: 0.5,
    dteDays: 3,
    safeStrike: leg(43, premium),
    aggressiveStrike: leg(45, premium == null ? null : Number((premium * 1.4).toFixed(4))),
    trend,
    momentum,
    supportStatus,
    expectedMoveStatus,
    earningsDaysUntil: earningsSoon ? 3 : 30,
    hasUpcomingEarningsBeforeExpiration: earningsSoon,
    hasEarningsBeforeExpiration: earningsSoon,
    diagnosticsV12: { safeStrikeIv: iv, atmIv: iv },
  };
}

function ibkrRetainedRow(symbol, expiration) {
  const leg = (strike, bid) => ({
    strike,
    bid,
    ask: Number((bid * 1.03).toFixed(4)),
    mid: Number((bid * 1.015).toFixed(4)),
    premiumUsed: bid,
    spreadPct: 3,
    liquidity: { spreadPct: 3, openInterest: 900, volume: 300 },
    weeklyYield: bid / strike,
    popProfitEstimated: 0.88,
    impliedVolatility: 0.55,
  });
  return {
    symbol,
    ticker: symbol,
    currentPrice: 50,
    expiration,
    safeStrike: leg(43, 0.9),
    aggressiveStrike: leg(45, 1.2),
    quoteSource: "IBKR",
    marketDataType: "live",
  };
}

const sym = (prefix, from, to) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${String(from + i).padStart(2, "0")}`);

function yahooPayload(rows, topN, expiration) {
  return {
    ok: true,
    expiration,
    scanned: rows.length,
    kept: rows.length,
    returned: rows.length,
    requestedTopN: topN,
    challengerCount: Math.max(0, rows.length - topN),
    shortlist: rows,
    rejected: [],
    errors: [],
  };
}

function ibkrPayload(body, retainedSymbols) {
  const tickers = body.tickers.map((t) => String(t).toUpperCase());
  const shortlist = tickers.filter((t) => retainedSymbols.has(t)).map((t) => ibkrRetainedRow(t, body.expiration));
  const rejected = tickers.filter((t) => !retainedSymbols.has(t)).map((t) => ({ symbol: t, reason: "fixture_rejected" }));
  return {
    ok: true,
    expiration: body.expiration,
    scanned: tickers.length,
    kept: shortlist.length,
    returned: shortlist.length,
    shortlist,
    rejected,
    errors: [],
  };
}

/**
 * Scénario scriptable : une file de réponses Yahoo (tableau de lignes ou "offline") et un
 * ensemble de symboles retenus par IBKR par scan.
 */
function scriptedRoutes({ yahooScans, ibkrRetainedByScan, topN }) {
  let yahooIndex = 0;
  let ibkrIndex = -1;
  let lastYahooScan = -1;
  return {
    "POST /scan_shortlist": (body) => {
      const scan = yahooScans[yahooIndex];
      lastYahooScan = yahooIndex;
      yahooIndex += 1;
      if (scan === "offline") throw new Error("fixture_offline");
      return yahooPayload(scan, topN, body.expiration);
    },
    "POST /ibkr/shadow/scan": (body) => {
      if (ibkrIndex !== lastYahooScan) ibkrIndex = lastYahooScan;
      return ibkrPayload(body, new Set(ibkrRetainedByScan[ibkrIndex] ?? []));
    },
  };
}

function baseStorage({ topN, depth, poolMode }) {
  return createStorage({
    "wheel.topYahooReturned": topN,
    "wheel.ibkrAuditDepth": depth,
    "wheel.preIbkrPoolMode": poolMode,
    "wheel.autoJournalPop": "off",
  });
}

function loadExports(bundle) {
  const module = { exports: {} };
  const fakeRequire = (id) => {
    if (id === "react") return { createElement: () => null, lazy: () => () => null };
    if (id === "framer-motion") return { motion: {} };
    if (id === "lucide-react") return {};
    return require(id);
  };
  const savedLog = console.log;
  console.log = () => {};
  try {
    new Function("require", "module", "exports", bundle)(fakeRequire, module, module.exports);
  } finally {
    console.log = savedLog;
  }
  return module.exports;
}
const current = loadExports(CURRENT_BUNDLE);
const EXP = "2026-12-11";
const mappedScore = (raw) => current.computeIbkrPriorityScore(current.toDashboardCandidate(raw, 0, EXP)).score;

/** Oracle indépendant : score réel, puis rang Yahoo (règle de départage inchangée). */
function expectedPriorityOrder(rawRows) {
  return rawRows
    .map((raw, index) => ({ symbol: raw.symbol, yahooRank: index + 1, score: mappedScore(raw) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.yahooRank - b.yahooRank))
    .map((row) => row.symbol);
}

// Scénario A1 : scan 1 favorise FX01–FX10 ; scan 2 inverse les profils, ajoute NEWX (nouveau titre,
// challenger au-delà de topN) et place FX11–FX20 au-delà de topN.
const SCAN1 = [...sym("FX", 1, 10).map((s) => yahooRow(s, STRONG)), ...sym("FX", 11, 20).map((s) => yahooRow(s, WEAK))];
const SCAN2 = [
  ...sym("FX", 1, 10).map((s) => yahooRow(s, WEAK)),
  yahooRow("NEWX", STRONG),
  ...sym("FX", 11, 20).map((s) => yahooRow(s, STRONG)),
];
const SCAN2_EXPECTED_SENT = ["NEWX", ...sym("FX", 11, 19)];
const STALE_SENT = sym("FX", 1, 10);

// Scénario cache : scan 1 réussi (MD01–MD10 moyens dans topN, ST11–ST20 forts au-delà) puis
// scan 2 hors ligne → chemin cache existant (LAST_GOOD_SCAN_KEY relu, politique inchangée).
const CACHE_ROWS = [...sym("MD", 1, 10).map((s) => yahooRow(s, MEDIUM)), ...sym("ST", 11, 20).map((s) => yahooRow(s, STRONG))];
const CACHE_EXPECTED_SENT = sym("ST", 11, 20);

async function runTwoScanScenario(bundle, { topN = 10, depth = 10, poolMode = "strict_watchlist" } = {}) {
  const harness = await createDashboardHarness({
    bundle,
    storage: baseStorage({ topN, depth, poolMode }),
    routes: scriptedRoutes({ yahooScans: [SCAN1, SCAN2], ibkrRetainedByScan: [sym("FX", 1, 5), []], topN }),
  });
  try {
    await harness.refresh();
    const scan1Calls = harness.ibkrScanCalls().length;
    const scan1Sent = harness.ibkrScanCalls().flatMap((call) => call.body.tickers);
    await harness.refresh();
    const scan2CallList = harness.ibkrScanCalls().slice(scan1Calls);
    return {
      scan1Sent,
      scan2Sent: scan2CallList.flatMap((call) => call.body.tickers),
      scan2Calls: scan2CallList,
      scan2Pool: harness.ibkrSendLogs().at(-1)?.pool ?? [],
      diagnostics: harness.rankDiagnostics(),
      errors: harness.errors,
    };
  } finally {
    harness.teardown();
  }
}

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------
test("préconditions — profils de fixture distincts du score par défaut (-5)", () => {
  assert.equal(current.computeIbkrPriorityScore(null).score, -5);
  const strong = mappedScore(yahooRow("PRE1", STRONG));
  const medium = mappedScore(yahooRow("PRE2", MEDIUM));
  const weak = mappedScore(yahooRow("PRE3", WEAK));
  assert.ok(strong > medium && medium > -5 && weak < -5, `strong=${strong} medium=${medium} weak=${weak}`);
  assert.deepEqual(expectedPriorityOrder(SCAN2).slice(0, 10), SCAN2_EXPECTED_SENT);
  assert.deepEqual(expectedPriorityOrder(CACHE_ROWS).slice(0, 10), CACHE_EXPECTED_SENT);
});

test("A1 — deux scans successifs inversés : titres et ordre IBKR du deuxième scan", async () => {
  const run = await runTwoScanScenario(CURRENT_BUNDLE);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.scan1Sent, sym("FX", 1, 10));
  assert.deepEqual(run.scan2Sent, SCAN2_EXPECTED_SENT);
  assert.deepEqual(run.scan2Sent, expectedPriorityOrder(SCAN2).slice(0, 10));
  assert.deepEqual(run.scan2Pool, expectedPriorityOrder(SCAN2));
  for (const stale of STALE_SENT) assert.ok(!run.scan2Sent.includes(stale), stale);
});

async function runCacheScenario(bundle) {
  const topN = 10;
  const harness = await createDashboardHarness({
    bundle,
    storage: baseStorage({ topN, depth: 10, poolMode: "strict_watchlist" }),
    routes: scriptedRoutes({ yahooScans: [CACHE_ROWS, "offline"], ibkrRetainedByScan: [["ST11", "ST12"], []], topN }),
  });
  try {
    await harness.refresh();
    const before = harness.ibkrScanCalls().length;
    await harness.refresh();
    return {
      errors: harness.errors,
      cacheFallbackUsed: harness.fetchCalls.filter((call) => call.pathname === "/scan_shortlist").length === 2,
      sent: harness.ibkrScanCalls().slice(before).flatMap((call) => call.body.tickers),
      pool: harness.ibkrSendLogs().at(-1)?.pool ?? [],
    };
  } finally {
    harness.teardown();
  }
}

// Lot B (B4) : un cache Yahoo historique reste consultable mais ne déclenche plus jamais
// d'analyse IBKR automatique. Ce scénario Lot A, qui attendait un envoi IBKR classé sur les
// lignes du cache, vérifie désormais qu'aucun ticker n'est transmis depuis le cache.
// La preuve Lot A sur le code d'origine reste couverte par le test A2 « chemin cache » ci-dessous.
test("A1 — chemin cache existant : aucun IBKR automatique depuis le cache (politique Lot B / B4)", async () => {
  const run = await runCacheScenario(CURRENT_BUNDLE);
  assert.deepEqual(run.errors, []);
  assert.ok(run.cacheFallbackUsed);
  assert.deepEqual(run.sent, []);
});

test("A2 — le test distingue le code d'origine (2ce71307) du code corrigé", { skip: !REFERENCE_BUNDLE && "git show indisponible" }, async () => {
  const before = await runTwoScanScenario(REFERENCE_BUNDLE);
  assert.deepEqual(before.errors, []);
  // Code d'origine : métriques du rendu précédent (fusion IBKR FX01–FX05, lignes topN), -5 sinon.
  assert.deepEqual(before.scan2Sent, STALE_SENT);
  assert.notDeepEqual(before.scan2Sent, SCAN2_EXPECTED_SENT);
  const after = await runTwoScanScenario(CURRENT_BUNDLE);
  assert.deepEqual(after.scan2Sent, SCAN2_EXPECTED_SENT);
});

test("A2 — chemin cache : le code d'origine classe sur l'état React périmé", { skip: !REFERENCE_BUNDLE && "git show indisponible" }, async () => {
  const before = await runCacheScenario(REFERENCE_BUNDLE);
  assert.deepEqual(before.errors, []);
  assert.ok(before.cacheFallbackUsed);
  // Code d'origine : seules les lignes topN du rendu précédent (MD01–MD10) ont un score, ST* = -5.
  assert.deepEqual(before.sent, sym("MD", 1, 10));
  assert.notDeepEqual(before.sent, CACHE_EXPECTED_SENT);
});

test("A3 — nouveau titre et challenger au-delà de topN : score réel, pas -5", async () => {
  const expectedStrong = mappedScore(yahooRow("NEWX", STRONG));
  const run = await runTwoScanScenario(CURRENT_BUNDLE, { depth: 30 });
  const byRow = new Map(run.diagnostics.map((row) => [row.symbol, row]));
  assert.equal(run.diagnostics.length, SCAN2.length);
  for (const symbol of ["NEWX", "FX15", "FX20"]) {
    assert.equal(byRow.get(symbol)?.ibkrPriorityScore, expectedStrong, symbol);
    assert.notEqual(byRow.get(symbol)?.ibkrPriorityScore, -5, symbol);
  }
  assert.equal(byRow.get("NEWX").yahooRank, 11);
  if (REFERENCE_BUNDLE) {
    const before = await runTwoScanScenario(REFERENCE_BUNDLE, { depth: 30 });
    const old = new Map(before.diagnostics.map((row) => [row.symbol, row]));
    for (const symbol of ["NEWX", "FX15", "FX20"]) assert.equal(old.get(symbol)?.ibkrPriorityScore, -5, symbol);
  }
});

test("A4 — équivalence ligne mapped / ligne enrichie sans données IBKR", { skip: !HAS_TABLE_HELPER && "table explicite absente" }, async () => {
  const variants = [];
  const premiums = [0.2, 0.6, 0.9, null];
  const spreads = [4, 15, 28, null];
  const trends = [["bullish", "positive"], ["neutral", "negative"], ["bearish", "positive"]];
  const supports = ["strike_below_support", "strike_near_support", "strike_above_support", ""];
  for (let i = 0; i < 32; i += 1) {
    variants.push(
      yahooRow(`EQ${String(i + 1).padStart(2, "0")}`, {
        premium: premiums[i % 4],
        spreadPct: spreads[(i >> 1) % 4],
        iv: i % 3 === 0 ? 0.2 : 0.5,
        trend: trends[i % 3][0],
        momentum: trends[i % 3][1],
        supportStatus: supports[(i >> 2) % 4],
        earningsSoon: i % 5 === 0,
        expectedMoveStatus: i % 7 === 0 ? "MISSING_IV" : "OK",
      })
    );
  }
  const topN = variants.length;
  const harness = await createDashboardHarness({
    bundle: CURRENT_BUNDLE,
    storage: baseStorage({ topN, depth: 10, poolMode: "strict_watchlist" }),
    routes: scriptedRoutes({ yahooScans: [variants], ibkrRetainedByScan: [[]], topN }),
  });
  try {
    await harness.refresh({ runIbkr: false });
    assert.deepEqual(harness.errors, []);
    assert.equal(harness.ibkrScanCalls().length, 0);
    const mapped = harness.stateArrayWithTickers(variants.map((row) => row.symbol));
    const enrichedBySymbol = harness.preIbkrCandidateMemo();
    const table = current.buildCurrentScanCandidateBySymbol(mapped);
    assert.equal(enrichedBySymbol.size, variants.length);
    const scores = new Set();
    for (const row of mapped) {
      const enriched = enrichedBySymbol.get(row.ticker);
      assert.ok(enriched?.balancedCardViewModel, row.ticker);
      assert.equal(table.get(row.ticker), row, `${row.ticker} : ligne mapped elle-même`);
      const fromTable = current.computeIbkrPriorityScore(table.get(row.ticker));
      assert.deepEqual(fromTable, current.computeIbkrPriorityScore(enriched), row.ticker);
      scores.add(fromTable.score);
    }
    assert.ok(scores.size >= 6, `variété de scores insuffisante : ${[...scores]}`);
  } finally {
    harness.teardown();
  }
});

test("A4 — table explicite : symboles normalisés, première occurrence, entrées invalides ignorées", { skip: !HAS_TABLE_HELPER && "table explicite absente" }, () => {
  const a = { ticker: " aapl " };
  const b = { ticker: "AAPL" };
  const c = { ticker: "msft" };
  const table = current.buildCurrentScanCandidateBySymbol([a, null, { ticker: "" }, {}, b, c]);
  assert.deepEqual([...table.keys()], ["AAPL", "MSFT"]);
  assert.equal(table.get("AAPL"), a);
  assert.equal(table.get("MSFT"), c);
  assert.equal(current.buildCurrentScanCandidateBySymbol(undefined).size, 0);
});

// Empreintes SHA-256 relevées sur le commit de référence 2ce71307.
const lf = (text) => text.replace(/\r\n/g, "\n");
function extractTopLevelFunction(rawSource, name) {
  const source = lf(rawSource);
  const start = source.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, name);
  const end = source.indexOf("\n}\n", start);
  return source.slice(start + 1, end + 2);
}
function extractBetween(rawSource, startMarker, endMarker) {
  const source = lf(rawSource);
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, endMarker);
  return source.slice(start, end + endMarker.length);
}
const sha = (text) => crypto.createHash("sha256").update(lf(text)).digest("hex");
const IBKR_LOOP_START = "        let cursor = 0;\n        while (cursor < hardEvaluationCap";
const IBKR_LOOP_END = "          cursor += batchSize;\n        }\n";
const TIE_BREAK_START = "        rankedYahooPool.sort((a, b) => {";
const TIE_BREAK_END = "          return a.yahooRank - b.yahooRank;\n        });\n";
const PINNED_START = '      if (ibkrAutoInput.poolSource === "research_expanded") {';
const PINNED_END = "      }\n";
const CAP_START = "      const finalTargetRaw = Number(ibkrAutoMaxTickers) || 20;";
const CAP_END = "        : hardEvaluationCap;\n";
const PRESERVED = {
  computeIbkrPriorityScore: (s) => extractTopLevelFunction(s, "computeIbkrPriorityScore"),
  computePreIbkrScore: (s) => extractTopLevelFunction(s, "computePreIbkrScore"),
  mergeIbkrProgressPayloads: (s) => extractTopLevelFunction(s, "mergeIbkrProgressPayloads"),
  mergeIbkrIntoDashboardCandidate: (s) => extractTopLevelFunction(s, "mergeIbkrIntoDashboardCandidate"),
  toDashboardCandidate_V12: (s) => extractTopLevelFunction(s, "toDashboardCandidate_V12"),
  computeModeRecommendation: (s) => extractTopLevelFunction(s, "computeModeRecommendation"),
  ibkrLoop: (s) =>
    extractBetween(s, IBKR_LOOP_START, IBKR_LOOP_END).replace(
      "${hardEvaluationCap} tentés",
      "${hardEvaluationCap} testés",
    ),
  tieBreak: (s) => extractBetween(s, TIE_BREAK_START, TIE_BREAK_END),
  pinnedEtfs: (s) => extractBetween(s, PINNED_START, PINNED_END),
  ibkrCap: (s) => extractBetween(s, CAP_START, CAP_END),
  candidateByTickerForPreIbkrMemo: (s) =>
    extractBetween(s, "  const candidateByTickerForPreIbkr = useMemo(", "    [enrichedCandidates]\n  );\n"),
};
const PINNED_HASHES = {
  computeIbkrPriorityScore: "46c85297aa0894def5d772809d0d020f546063e98eb0480874238f328a519adb",
  computePreIbkrScore: "d06480f5e40df8d16f5385e32528a8a6c0bb7ffa755386dc0c19aebb38268c9a",
  mergeIbkrProgressPayloads: "679d11117687d2c9d2dd7320136ba4d81df230928346dd24c8908b9cde21101f",
  mergeIbkrIntoDashboardCandidate: "1661e15da246e79d0562373cd98d6570443b5fe2a38a84d8ca42a3779255214d",
  toDashboardCandidate_V12: "d600e6ec520dbd0350ddd3133ffad05d13dd9624bf0893ea9a18782cfc411e88",
  computeModeRecommendation: "5c9047bf9be8444c8ec7abb989ca4f3ccdafeae76860b0825dce9fb53dc90867",
  ibkrLoop: "448ab96819ee13b776dd8eadb5e249f52742b86483eea22b2e2054d3e46d20c5",
  tieBreak: "53df3216aacc9bf48652e9ecddb265d1b3db5011cb7c3de68939dc7e7dbfe09b",
  pinnedEtfs: "64884f248d816b4f5ab5dc38498b1d31fec8597b269e21aa7387d107c22d01a5",
  ibkrCap: "bcd0a0504d54ec8b3b70146c995388aa9c07636a6989d1b530eae44b27ff24ff",
  candidateByTickerForPreIbkrMemo: "5d3e767eeef1cb729e5caea81f6ad43e46474c8145aa3d31fcefd0f6eb2a80d5",
};

test("A5 — formule computeIbkrPriorityScore, boucle IBKR et fonctions financières inchangées", () => {
  for (const [name, extract] of Object.entries(PRESERVED)) {
    const now = sha(extract(CURRENT_SOURCE));
    if (PINNED_HASHES[name]) assert.equal(now, PINNED_HASHES[name], `${name} (empreinte épinglée)`);
    if (REFERENCE_SOURCE) assert.equal(now, sha(extract(REFERENCE_SOURCE)), `${name} (référence ${REFERENCE_COMMIT.slice(0, 8)})`);
  }
  const preIbkrPoolNow = sha(fs.readFileSync(PRE_IBKR_POOL_PATH, "utf8"));
  const preIbkrPoolRef = readReferenceFile("wheel-dashboard/src/preIbkrPool.js");
  if (preIbkrPoolRef) assert.equal(preIbkrPoolNow, sha(preIbkrPoolRef), "preIbkrPool.js");
});

test("A6 — plafond IBKR, départage par rang Yahoo et lot unique respectés", async () => {
  const run = await runTwoScanScenario(CURRENT_BUNDLE, { depth: 10 });
  assert.equal(run.scan2Sent.length, 10);
  assert.equal(run.scan2Calls.length, 1);
  assert.equal(run.scan2Calls[0].body.maxTickers, 10);
  assert.equal(run.scan2Calls[0].body.auditDepth, 10);
  // Scores égaux : NEWX (rang Yahoo 11) puis FX11… (rangs 12…), puis les faibles dans l'ordre Yahoo.
  assert.deepEqual(run.scan2Pool, ["NEWX", ...sym("FX", 11, 20), ...sym("FX", 1, 10)]);
});

test("A6 — ETF épinglés Research Expanded conservés en tête, puis candidats du scan courant", async () => {
  const run = await runTwoScanScenario(CURRENT_BUNDLE, { depth: 10, poolMode: "research_expanded" });
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.scan2Sent, ["TQQQ", "SOXL", "TNA", "SSO", "NEWX", ...sym("FX", 11, 15)]);
  if (REFERENCE_BUNDLE) {
    const before = await runTwoScanScenario(REFERENCE_BUNDLE, { depth: 10, poolMode: "research_expanded" });
    assert.deepEqual(before.scan2Sent.slice(0, 4), ["TQQQ", "SOXL", "TNA", "SSO"]);
  }
});

test("A7 — la table explicite transporte les lignes mapped intactes (vetos R1) sans les muter", { skip: !HAS_TABLE_HELPER && "table explicite absente" }, async () => {
  const topN = 10;
  const harness = await createDashboardHarness({
    bundle: CURRENT_BUNDLE,
    storage: baseStorage({ topN, depth: 30, poolMode: "strict_watchlist" }),
    routes: scriptedRoutes({ yahooScans: [SCAN2], ibkrRetainedByScan: [[]], topN }),
  });
  try {
    await harness.refresh();
    assert.deepEqual(harness.errors, []);
    const mapped = harness.stateArrayWithTickers(SCAN2.map((row) => row.symbol));
    const vetoed = mapped.filter(
      (row) => Object.keys(row.recommendationDiagnostics?.definitiveRejections ?? {}).length > 0
    );
    assert.ok(vetoed.length > 0, "au moins une ligne avec veto définitif R1");
    assert.equal(harness.ibkrScanCalls().length, 1, "classement IBKR exécuté sur ces lignes");
    for (const row of mapped) {
      const reference = current.toDashboardCandidate(SCAN2.find((raw) => raw.symbol === row.ticker), 0, row.targetExpiration);
      assert.deepEqual(row.recommendationDiagnostics, reference.recommendationDiagnostics, row.ticker);
      assert.equal(row.finalDisplayMode, reference.finalDisplayMode, row.ticker);
      assert.equal(row.recommendedMode, reference.recommendedMode, row.ticker);
      assert.deepEqual(row.safeStrike, reference.safeStrike, row.ticker);
      assert.deepEqual(row.aggressiveStrike, reference.aggressiveStrike, row.ticker);
    }
  } finally {
    harness.teardown();
  }
});

// Lot C1 — plafond réel des titres transmis à IBKR et non-régression des fichiers financiers.
// Le Dashboard réel est exécuté hors navigateur, avec fetch de fixture. Aucun Yahoo ni IBKR.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describeScanDepthMigration, planScanCapacity } from "./scanDepthPlan.js";

globalThis.fetch = async () => {
  throw new Error("Network forbidden in Lot C1 fixtures");
};

const require = createRequire(import.meta.url);
const { buildSync } = require("esbuild");
const directory = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(directory, "..", "..");
const REFERENCE = "2bdfa6977140ee945b133ea5dd3088fdb60efb1f";
const PROTECTED = [
  "app/calculations/wheelMetrics.js",
  "app/calculations/safeSpreadRescue.js",
  "app/scanners/wheelScanner.js",
  "app/journal/optionQuoteSnapshot.js",
  "app/journal/wheelValidationService.js",
  "app/journal/wheelValidationStoreSqlite.js",
  "wheel-dashboard/src/balancedModeUi.js",
  "wheel-dashboard/src/b9AdmissionDisplay.js",
  "wheel-dashboard/src/scanSessionIntegrity.js",
  "wheel-dashboard/src/threeLegSelection.js",
  "wheel-dashboard/src/tickerPipelineDiagnostic.js",
  "python_ibkr/safe_spread_rescue.py",
  "python_ibkr/test_ibkr_async_wheel_safe_aggressive.py",
  "python_ibkr/test_lotb_b9_subscription_reuse.py",
  "python_ibkr/test_lotb_quote_evidence.py",
  "python_ibkr/test_safe_spread_rescue.py",
];

test("les fichiers financiers protégés sont identiques au commit adopté", () => {
  for (const relative of PROTECTED) {
    execFileSync("git", ["diff", "--quiet", REFERENCE, "--", relative], { cwd: REPO_ROOT });
  }
});

function createHookRuntime(errors) {
  const slots = [];
  let cursor = 0;
  let effectQueue = [];
  let scheduled = false;
  let component = null;
  let renders = 0;
  const changed = (prev, next) =>
    !Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length ||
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
      try { renderNow(); } catch (error) { errors.push(error); }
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
  let tree = null;
  const React = {
    Fragment: "Fragment",
    Suspense: "Suspense",
    StrictMode: "StrictMode",
    createElement: (type, props, ...children) => ({ type, props, children }),
    lazy: () => () => null,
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
      slots[index] = { kind: "memo", value: factory(), deps };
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
    get busy() { return scheduled; },
    get tree() { return tree; },
    mount(Component) { component = Component; renderNow(); },
  };
}

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([key, value]) => [key, String(value)]));
  return {
    getItem: (key) => (map.has(String(key)) ? map.get(String(key)) : null),
    setItem: (key, value) => void map.set(String(key), String(value)),
    removeItem: (key) => void map.delete(String(key)),
    key: (index) => [...map.keys()][index] ?? null,
    get length() { return map.size; },
  };
}

function walkTree(node, visit) {
  if (node == null || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const child of node) walkTree(child, visit); return; }
  if (!("type" in node) || !("props" in node)) return;
  visit(node);
  walkTree(node.children, visit);
  if (node.props?.children !== undefined) walkTree(node.props.children, visit);
}

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const symbols = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix}${String(index + 1).padStart(3, "0")}`);

function yahooRow(symbol) {
  const leg = (strike, premium) => ({
    strike, bid: premium, ask: Number((premium * 1.04).toFixed(4)), premium, premiumUsed: premium,
    impliedVolatility: 0.5, weeklyYield: premium / strike, popProfitEstimated: 0.85, spreadPct: 4,
    liquidity: { spreadPct: 4, openInterest: 800, volume: 200 },
  });
  return {
    symbol, currentPrice: 50, lowerBound: 44, expectedMoveLow: 44, expectedMove: 6, iv: 0.42,
    targetPremium: 0.5, dteDays: 3, safeStrike: leg(43, 0.8), aggressiveStrike: leg(45, 1.1),
    trend: "bullish", momentum: "positive", supportStatus: "strike_below_support", expectedMoveStatus: "OK",
    earningsDaysUntil: 30, hasUpcomingEarningsBeforeExpiration: false, hasEarningsBeforeExpiration: false,
  };
}

function yahooPayload(body, rows) {
  const examined = (body.tickers || []).slice(0, body.maxTickers);
  const source = rows || examined;
  const challengers = body.sort === "quality" && body.topN >= 30 ? 10 : 0;
  const kept = source.slice(0, Math.min(source.length, body.topN + challengers));
  return {
    ok: true,
    expiration: body.expiration,
    scanned: examined.length,
    kept: kept.length,
    returned: kept.length,
    requestedTopN: body.topN,
    challengerCount: Math.max(0, kept.length - body.topN),
    shortlist: kept.map((symbol) => yahooRow(typeof symbol === "string" ? symbol : symbol.symbol)),
    rejected: [],
    errors: [],
    scanCapacity: { complete: true, requested: body.maxTickers, available: (body.tickers || []).length, scanned: examined.length, selected: examined.length, batches: [{ scanned: examined.length }], status: "complete" },
  };
}

const bundle = buildSync({
  stdin: {
    contents: fs.readFileSync(path.join(directory, "dashboard.jsx"), "utf8"),
    resolveDir: directory,
    sourcefile: path.join(directory, "dashboard.jsx"),
    loader: "jsx",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
  write: false,
  define: { "import.meta.env.DEV": "false" },
  logLevel: "silent",
}).outputFiles[0].text;

async function mountDashboard({ storage, yahooRows, batchSize = 50, yahooError = null, watchlist, researchPool }) {
  const errors = [];
  const logs = [];
  const calls = { yahoo: [], ibkr: [], manual: [], research: [] };
  const runtime = createHookRuntime(errors);
  const saved = {
    fetch: globalThis.fetch,
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    netConnect: net.connect,
    netCreateConnection: net.createConnection,
    socketConnect: net.Socket.prototype.connect,
    console: { log: console.log, info: console.info, warn: console.warn, debug: console.debug, error: console.error },
  };
  net.connect = () => { throw new Error("Network forbidden in Lot C1 fixtures"); };
  net.createConnection = net.connect;
  net.Socket.prototype.connect = () => { throw new Error("Network forbidden in Lot C1 fixtures"); };
  let inflight = 0;
  const liveTimers = new Map();
  globalThis.fetch = async (url, options = {}) => {
    const pathname = new URL(String(url)).pathname;
    const method = String(options.method || "GET").toUpperCase();
    const body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    inflight += 1;
    try {
      if (method === "POST" && pathname === "/universe/build") {
        const list = watchlist || symbols("WL", body.limit);
        return { ok: true, json: async () => ({ ok: true, watchlist: list, stats: { limitApplied: body.limit, universeAfterCategoryCount: 924 } }) };
      }
      if (method === "POST" && pathname === "/universe/research") {
        calls.research.push(body);
        const list = researchPool !== undefined
          ? researchPool
          : symbols("RS", body.limit).filter((symbol) => !["TQQQ", "SOXL", "TNA", "SSO"].includes(symbol));
        return { ok: true, json: async () => ({ ok: true, pool: list, stats: { universeSourceCount: 924, limitApplied: body.limit, keptCount: list.length } }) };
      }
      if (pathname === "/ibkr/scan-config") return { ok: true, json: async () => ({ ibkrScanBatchSize: batchSize }) };
      if (method === "POST" && pathname === "/scan_shortlist") {
        calls.yahoo.push(body);
        if (yahooError) throw new Error(yahooError);
        return { ok: true, json: async () => yahooPayload(body, yahooRows) };
      }
      if (method === "POST" && pathname === "/ibkr/shadow/scan") {
        calls.ibkr.push(body);
        return { ok: true, json: async () => ({ ok: true, expiration: body.expiration, shortlist: [], rejected: [], errors: [], scanned: body.tickers.length, kept: 0, returned: 0 }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    } finally {
      inflight -= 1;
    }
  };
  // Le clientId manuel par défaut est 500, identique au scan auto. On distingue par le journal d'appel ci-dessous.
  calls.ibkr = [];
  calls.manual = [];
  const trackedSetTimeout = (callback, ms = 0, ...args) => {
    const handle = realSetTimeout(() => {
      liveTimers.delete(handle);
      try { callback(...args); } catch (error) { errors.push(error); }
    }, Number(ms) || 0);
    liveTimers.set(handle, Number(ms) || 0);
    return handle;
  };
  globalThis.setTimeout = trackedSetTimeout;
  globalThis.clearTimeout = (handle) => { liveTimers.delete(handle); realClearTimeout(handle); };
  const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  define("window", { localStorage: storage, setTimeout: trackedSetTimeout, clearTimeout: globalThis.clearTimeout, addEventListener() {}, removeEventListener() {}, location: { href: "http://localhost/", search: "", hash: "" } });
  define("document", { querySelector: () => null, getElementById: () => null, createElement: () => ({ click() {}, setAttribute() {}, style: {} }), addEventListener() {}, removeEventListener() {} });
  define("localStorage", storage);
  const capture = (level) => (...args) => logs.push({ level, args });
  console.log = capture("log");
  console.info = capture("info");
  console.warn = capture("warn");
  console.debug = capture("debug");
  console.error = capture("error");
  const restore = () => {
    for (const handle of liveTimers.keys()) realClearTimeout(handle);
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
      } else quiet = 0;
    }
    throw new Error("harness did not settle");
  };
  try {
    const module = { exports: {} };
    new Function("require", "module", "exports", bundle)((id) => {
      if (id === "react") return runtime.React;
      if (id === "framer-motion") return { motion: new Proxy({}, { get: (_target, key) => String(key) }) };
      if (id === "lucide-react") return {};
      return require(id);
    }, module, module.exports);
    runtime.mount(module.exports.default);
    await settle();
  } catch (error) {
    restore();
    throw error;
  }
  const latestCallback = (marker) => {
    const found = runtime.slots.filter((slot) => slot?.kind === "callback" && String(slot.value).includes(marker));
    assert.equal(found.length, 1, marker);
    return found[0].value;
  };
  const stateSlots = (predicate) => runtime.slots.filter((slot) => slot?.kind === "state" && predicate(slot.value));
  return {
    errors,
    calls,
    logs,
    storage,
    settle,
    async refresh() {
      const before = calls.ibkr.length;
      await latestCallback("[REFRESH_GUARD]")();
      await settle();
      return calls.ibkr.slice(before);
    },
    async startRefresh() {
      return latestCallback("[REFRESH_GUARD]")();
    },
    async manual() {
      const before = calls.ibkr.length + calls.manual.length;
      await latestCallback("[IBKR_MANUAL_TICKERS]")();
      await settle();
      return calls.manual.concat(calls.ibkr).slice(before);
    },
    setDepth(next) {
      const found = stateSlots((value) => value === storage.getItem("wheel.ibkrAuditDepth") || value === Number(storage.getItem("wheel.ibkrAuditDepth")));
      assert.equal(found.length, 1, "Scan Depth état unique");
      found[0].set(next);
    },
    typeDepth(value) {
      const found = [];
      walkTree(runtime.tree, (node) => {
        if (node.props?.testId === "scan-depth-input" || node.props?.["data-testid"] === "scan-depth-input") found.push(node);
      });
      assert.equal(found.length, 1, "champ Scan Depth");
      found[0].props.onChange({ target: { value: String(value) } });
    },
    blurDepth() {
      const found = [];
      walkTree(runtime.tree, (node) => {
        if (node.props?.testId === "scan-depth-input" || node.props?.["data-testid"] === "scan-depth-input") found.push(node);
      });
      assert.equal(found.length, 1, "champ Scan Depth");
      found[0].props.onBlur?.();
    },
    depthValue() {
      const found = [];
      walkTree(runtime.tree, (node) => {
        if (node.props?.testId === "scan-depth-input" || node.props?.["data-testid"] === "scan-depth-input") found.push(node);
      });
      return found[0]?.props?.value ?? null;
    },
    migrationText() {
      const found = [];
      walkTree(runtime.tree, (node) => {
        if (node.props?.["data-testid"] === "scan-depth-migration") found.push(node);
      });
      if (!found.length) return null;
      const chunks = [];
      walkTree(found[0], (node) => {
        for (const child of node.children || []) if (typeof child === "string") chunks.push(child);
        const nested = node.props?.children;
        if (typeof nested === "string") chunks.push(nested);
      });
      return chunks.join(" ").replace(/\s+/g, " ").trim();
    },
    dismissMigration() {
      const found = [];
      walkTree(runtime.tree, (node) => {
        if (node.props?.["data-testid"] === "scan-depth-migration-dismiss") found.push(node);
      });
      assert.equal(found.length, 1, "fermeture de l'avis");
      found[0].props.onClick();
    },
    async reloadResearch() {
      const found = [];
      walkTree(runtime.tree, (node) => {
        const kids = [...(Array.isArray(node.children) ? node.children : []), node.props?.children].flat(2);
        const label = kids.filter((child) => typeof child === "string").join("");
        if (label.includes("Recharger pool research") && typeof node.props?.onClick === "function") found.push(node);
      });
      assert.equal(found.length, 1, "bouton Research");
      await found[0].props.onClick();
      await settle();
    },
    setPool(next) {
      const found = stateSlots((value) => value === "strict_watchlist" || value === "research_expanded" || value === "fallback_65");
      assert.equal(found.length, 1, "pool");
      found[0].set(next);
    },
    setView(next) {
      const found = stateSlots((value) => value === "dashboard");
      assert.equal(found.length, 1, "vue");
      found[0].set(next);
    },
    setManualMax(next) {
      const found = [];
      walkTree(runtime.tree, (node) => {
        if (typeof node.type === "function" && node.type.name === "IbkrDirectScanPanel") found.push(node);
      });
      assert.equal(found.length, 1, "panneau IBKR manuel");
      found[0].props.setMaxTickers(next);
    },
    scanSession() {
      const found = stateSlots((value) => value && typeof value === "object" && typeof value.id === "string" && "params" in value && "status" in value);
      return found.at(-1)?.value ?? null;
    },
    teardown: restore,
  };
}

function uniqueSent(bodies) {
  return [...new Set(bodies.flatMap((body) => body.tickers.map((ticker) => String(ticker).toUpperCase())))];
}

async function withDashboard(options, run) {
  const harness = await mountDashboard({
    storage: createStorage({
      ...(options.depth === null ? {} : { "wheel.ibkrAuditDepth": options.depth ?? 50 }),
      "wheel.preIbkrPoolMode": options.pool ?? "strict_watchlist",
      "wheel.autoJournalPop": "off",
      ...(options.extra || {}),
    }),
    ...options,
  });
  try {
    assert.deepEqual(harness.errors, []);
    return await run(harness);
  } finally {
    harness.teardown();
  }
}

test("C1 — titres insuffisants, égaux et supérieurs au plafond, sans invention", async () => {
  await withDashboard({ depth: 50, watchlist: symbols("LO", 8) }, async (h) => {
    const sent = uniqueSent(await h.refresh());
    assert.equal(sent.length, 8);
    assert.ok(sent.length < 50);
  });
  await withDashboard({ depth: 20, watchlist: symbols("EQ", 20) }, async (h) => {
    const sent = uniqueSent(await h.refresh());
    assert.equal(sent.length, 20);
  });
  await withDashboard({ depth: 25, watchlist: symbols("HI", 80) }, async (h) => {
    const bodies = await h.refresh();
    const sent = uniqueSent(bodies);
    assert.equal(sent.length, 25);
    assert.equal(h.calls.yahoo[0].maxTickers, 75);
    assert.equal(h.calls.yahoo[0].topN, planScanCapacity(25).yahooSurvivorTarget);
    assert.ok(h.calls.yahoo[0].maxTickers > h.calls.yahoo[0].topN);
  });
});

test("C1 — doublons, challengers, ETF épinglés, Strict, Research et Fallback restent sous Scan Depth", async () => {
  await withDashboard({ depth: 30, watchlist: ["AAA", "aaa", "BBB", "BBB", "CCC"] }, async (h) => {
    const sent = uniqueSent(await h.refresh());
    assert.deepEqual(sent, ["AAA", "BBB", "CCC"]);
  });
  await withDashboard({ depth: 40, watchlist: symbols("CH", 200) }, async (h) => {
    const bodies = await h.refresh();
    assert.equal(h.calls.yahoo[0].topN, 44);
    assert.ok(h.calls.yahoo[0].maxTickers > h.calls.yahoo[0].topN);
    assert.equal(uniqueSent(bodies).length, 40);
  });
  await withDashboard({ depth: 10, pool: "research_expanded", yahooRows: symbols("RY", 30) }, async (h) => {
    const sent = uniqueSent(await h.refresh());
    assert.equal(sent.length, 10);
    assert.deepEqual(sent.slice(0, 4), ["TQQQ", "SOXL", "TNA", "SSO"]);
  });
  await withDashboard({ depth: 12, pool: "strict_watchlist", watchlist: symbols("ST", 90) }, async (h) => {
    const sent = uniqueSent(await h.refresh());
    assert.equal(sent.length, 12);
    assert.equal(h.calls.yahoo[0].maxTickers, 36);
  });
  await withDashboard({ depth: 80, pool: "fallback_65" }, async (h) => {
    const bodies = await h.refresh();
    const sent = uniqueSent(bodies);
    assert.ok(sent.length < 80);
    assert.ok(sent.length > 0);
    assert.ok(h.calls.yahoo[0].maxTickers <= h.calls.yahoo[0].tickers.length);
    assert.ok(h.calls.yahoo[0].maxTickers <= 400);
  });
});

test("C1 — plusieurs lots d'une session et sessions distinctes respectent chacune leur plafond figé", async () => {
  await withDashboard({ depth: 120, batchSize: 50, watchlist: symbols("BT", 400) }, async (h) => {
    const bodies = await h.refresh();
    assert.deepEqual(bodies.map((body) => body.tickers.length), [50, 50, 20]);
    assert.equal(uniqueSent(bodies).length, 120);
    assert.equal(new Set(uniqueSent(bodies)).size, 120);
  });
  await withDashboard({ depth: 15, watchlist: symbols("SS", 80) }, async (h) => {
    const first = uniqueSent(await h.refresh());
    h.setDepth(40);
    await h.settle();
    const second = uniqueSent(await h.refresh());
    assert.equal(first.length, 15);
    assert.equal(second.length, 40);
    assert.equal(h.scanSession().params.depth, 40);
    assert.equal(h.scanSession().params.frozenIbkrConfig.ibkrAutoMaxTickers, 40);
  });
});

test("C1 — modifier Scan Depth pendant le scan ne change pas la session en cours", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const harness = await mountDashboard({
    storage: createStorage({ "wheel.ibkrAuditDepth": "18", "wheel.preIbkrPoolMode": "strict_watchlist", "wheel.autoJournalPop": "off" }),
    watchlist: symbols("FR", 100),
    yahooRows: null,
  });
  const original = globalThis.fetch;
  let yahooBody = null;
  globalThis.fetch = async (url, options = {}) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/scan_shortlist") {
      yahooBody = JSON.parse(options.body);
      await gate;
    }
    return original(url, options);
  };
  try {
    const pending = harness.startRefresh();
    for (let index = 0; index < 3000 && !yahooBody; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(yahooBody);
    harness.setDepth(90);
    await harness.settle();
    release();
    await pending;
    await harness.settle();
    assert.equal(uniqueSent(harness.calls.ibkr).length, 18);
    assert.equal(harness.scanSession().params.frozenIbkrConfig.ibkrAutoMaxTickers, 18);
    assert.deepEqual(harness.errors, []);
  } finally {
    harness.teardown();
  }
});

test("C1 — le panneau IBKR manuel n'est pas plafonné par Scan Depth", async () => {
  await withDashboard({ depth: 10, watchlist: symbols("MN", 40) }, async (h) => {
    h.setView("diagnostics");
    await h.settle();
    h.setManualMax(20);
    await h.settle();
    const before = h.calls.ibkr.length;
    await h.manual();
    const manualBodies = h.calls.ibkr.slice(before);
    assert.equal(uniqueSent(manualBodies).length, 20);
    assert.ok(uniqueSent(manualBodies).length > 10);
  });
});

test("C1-R3 — Scan Depth ne recharge Research qu'en cas de besoin réel", async () => {
  await withDashboard({ depth: 50, pool: "strict_watchlist" }, async (h) => {
    assert.equal(h.calls.research.length, 1);
    for (const value of [120, 120, "", "zz", 80]) {
      h.typeDepth(value);
      await h.settle();
    }
    assert.equal(h.calls.research.length, 1);
    h.setPool("fallback_65");
    await h.settle();
    h.typeDepth(30);
    await h.settle();
    assert.equal(h.calls.research.length, 1);
    h.setPool("research_expanded");
    await h.settle();
    assert.equal(h.calls.research.length, 1);
    h.typeDepth(200);
    await h.settle();
    h.typeDepth(200);
    await h.settle();
    assert.equal(h.calls.research.length, 2);
    assert.equal(h.calls.research.at(-1).limit, 400);
    const beforeManual = h.calls.research.length;
    await h.reloadResearch();
    assert.equal(h.calls.research.length, beforeManual + 1);
    assert.equal(h.calls.yahoo.length, 0);
    assert.equal(h.calls.ibkr.length, 0);
  });
  await withDashboard({ depth: 40, pool: "research_expanded" }, async (h) => {
    const mount = h.calls.research.length;
    h.typeDepth(50);
    h.typeDepth(60);
    h.typeDepth(70);
    await h.settle();
    assert.equal(h.calls.research.length, mount + 1);
    assert.equal(h.calls.research.at(-1).limit, 280);
    assert.equal(h.depthValue(), 70);
  });
});

test("C1-R1 — avis historique, installation neuve et fermeture", async () => {
  await withDashboard({ depth: null, extra: {}, pool: "strict_watchlist" }, async (h) => {
    assert.equal(h.depthValue(), 50);
    assert.equal(h.migrationText(), null);
    h.typeDepth(120);
    await h.settle();
    assert.equal(h.storage.getItem("wheel.ibkrAuditDepth"), "120");
    assert.equal(h.calls.yahoo.length, 0);
  });
  const freshSnapshot = JSON.stringify({
    schema: "wheel.scanDepthLegacyPrefs.v1",
    prefs: { depthRaw: null, yahooRaw: null, strictRaw: null, researchRaw: null },
  });
  await withDashboard({
    depth: 120,
    pool: "strict_watchlist",
    extra: { "wheel.scanDepthLegacyPrefs.v1": freshSnapshot },
  }, async (h) => {
    assert.equal(h.depthValue(), 120);
    assert.equal(h.migrationText(), null);
    assert.equal(h.calls.yahoo.length, 0);
  });
  const legacy = {
    "wheel.strictWatchlistLimit": "150",
    "wheel.researchExpandedLimit": "200",
    "wheel.topYahooReturned": "55",
  };
  await withDashboard({ depth: 400, pool: "strict_watchlist", extra: legacy }, async (h) => {
    assert.equal(h.depthValue(), 400);
    assert.match(h.migrationText(), /Depth historique : 400/);
    assert.match(h.migrationText(), /Scan Depth effectif actuel : 400/);
    h.typeDepth(120);
    await h.settle();
    h.typeDepth(20);
    await h.settle();
    const notice = h.migrationText();
    assert.match(notice, /Depth historique : 400/);
    assert.match(notice, /Scan Depth effectif actuel : 20/);
    assert.doesNotMatch(notice, /Scan Depth effectif actuel : 400/);
    assert.equal(h.storage.getItem("wheel.strictWatchlistLimit"), "150");
    assert.equal(h.storage.getItem("wheel.researchExpandedLimit"), "200");
    assert.equal(h.storage.getItem("wheel.topYahooReturned"), "55");
    assert.equal(h.storage.getItem("wheel.ibkrAuditDepth"), "20");
    const fingerprint = h.storage.getItem("wheel.scanDepthLegacyPrefs.v1");
    h.dismissMigration();
    await h.settle();
    assert.equal(h.migrationText(), null);
    assert.equal(h.storage.getItem("wheel.strictWatchlistLimit"), "150");
    assert.equal(fingerprint, h.storage.getItem("wheel.scanDepthLegacyPrefs.v1"));
    assert.equal(h.calls.yahoo.length, 0);
    assert.equal(h.calls.ibkr.length, 0);
  });
  await withDashboard({
    depth: "abc",
    pool: "strict_watchlist",
    extra: { "wheel.topYahooReturned": "0", "wheel.strictWatchlistLimit": "401", "wheel.researchExpandedLimit": "1.5" },
  }, async (h) => {
    assert.equal(h.depthValue(), 50);
    assert.match(h.migrationText(), /inutilisable/);
    assert.match(h.migrationText(), /historique/);
    h.dismissMigration();
    await h.settle();
    assert.equal(h.migrationText(), null);
  });
});

test("C1-R2 — le bassin Research compte la liste résolue, y compris les ETF épinglés", async () => {
  const pins = ["TQQQ", "SOXL", "TNA", "SSO"];
  await withDashboard({ depth: 50, pool: "research_expanded", researchPool: [] }, async (h) => {
    const bodies = await h.refresh();
    assert.equal(h.calls.yahoo.length, 1);
    assert.deepEqual(h.calls.yahoo[0].tickers, pins);
    assert.ok(h.calls.yahoo.every((body) => body.tickers.length > 0));
    assert.deepEqual(uniqueSent(bodies), pins);
    const display = h.logs.find((entry) => entry.args?.[0] === "[DISPLAY_RESULT]");
    assert.ok(display, "diagnostic d'affichage");
    const note = display.args[1].filteredVsKeptNote;
    for (const label of [
      "Scan Depth demandé 50",
      "bassin disponible 4",
      "bassin initial",
      "titres examinés par Yahoo",
      "cible de survivants Yahoo",
      "survivants réels",
      "titres transmis à IBKR",
      "titres retenus",
    ]) {
      assert.match(note, new RegExp(label.replace(/[.]/g, "\\.")));
    }
    assert.doesNotMatch(note, /topN=|Strict max historique|Depth historique/);
  });
  await withDashboard({ depth: 50, pool: "research_expanded", researchPool: ["AAPL", "MSFT", "NVDA"] }, async (h) => {
    await h.refresh();
    assert.deepEqual(h.calls.yahoo[0].tickers.slice(0, 4), pins);
    assert.deepEqual(h.calls.yahoo[0].tickers, [...pins, "AAPL", "MSFT", "NVDA"]);
  });
  await withDashboard({ depth: 50, pool: "research_expanded", researchPool: ["SOXL", "QQQ"] }, async (h) => {
    await h.refresh();
    assert.deepEqual(h.calls.yahoo[0].tickers, ["TQQQ", "SOXL", "TNA", "SSO", "QQQ"]);
  });
  await withDashboard({
    depth: 50,
    pool: "research_expanded",
    researchPool: ["sso", "TNA", "soxl", "TQQQ", "AAPL"],
  }, async (h) => {
    await h.refresh();
    assert.deepEqual(h.calls.yahoo[0].tickers, [...pins, "AAPL"]);
  });
  await withDashboard({
    depth: 50,
    pool: "research_expanded",
    researchPool: ["tqqq", "TQQQ", "nvda", "NVDA", "amd"],
  }, async (h) => {
    await h.refresh();
    assert.deepEqual(h.calls.yahoo[0].tickers, [...pins, "NVDA", "AMD"]);
  });
  const many = Array.from({ length: 450 }, (_, index) => `Z${String(index + 1).padStart(3, "0")}`);
  for (const depth of [10, 50, 120, 400]) {
    await withDashboard({ depth, pool: "research_expanded", researchPool: many }, async (h) => {
      const plan = planScanCapacity(depth);
      const bodies = await h.refresh();
      const yahooTickers = h.calls.yahoo[0].tickers;
      assert.equal(yahooTickers.length, Math.min(454, plan.researchInitial, 400));
      assert.deepEqual(yahooTickers.slice(0, 4), pins);
      assert.equal(new Set(yahooTickers).size, yahooTickers.length);
      const sent = uniqueSent(bodies);
      assert.ok(sent.length <= depth);
      assert.ok(sent.length > 0);
    });
  }
  await withDashboard({ depth: 50, pool: "strict_watchlist", watchlist: [] }, async (h) => {
    await h.refresh();
    assert.equal(h.calls.yahoo.length, 0);
    assert.equal(h.calls.ibkr.length, 0);
  });
  const historical = { depthRaw: "400", yahooRaw: "55", strictRaw: "150", researchRaw: "200" };
  const dismissed = describeScanDepthMigration(historical).fingerprint;
  const snapshot = JSON.stringify({ schema: "wheel.scanDepthLegacyPrefs.v1", prefs: historical });
  await withDashboard({
    depth: 20,
    pool: "strict_watchlist",
    extra: {
      "wheel.strictWatchlistLimit": "150",
      "wheel.researchExpandedLimit": "200",
      "wheel.topYahooReturned": "55",
      "wheel.scanDepthLegacyPrefs.v1": snapshot,
      "wheel.scanDepthMigrationNoticeDismissed.v1": dismissed,
    },
  }, async (h) => {
    assert.equal(h.depthValue(), 20);
    assert.equal(h.migrationText(), null);
    assert.equal(h.storage.getItem("wheel.ibkrAuditDepth"), "20");
    assert.equal(h.calls.yahoo.length, 0);
  });
  await withDashboard({
    depth: "9",
    pool: "strict_watchlist",
    extra: {
      "wheel.scanDepthLegacyPrefs.v1": JSON.stringify({
        schema: "wheel.scanDepthLegacyPrefs.v1",
        prefs: { depthRaw: "9", yahooRaw: "0", strictRaw: "401", researchRaw: "1.5" },
      }),
      "wheel.scanDepthMigrationNoticeDismissed.v1": dismissed,
    },
  }, async (h) => {
    assert.match(h.migrationText(), /inutilisable/);
    assert.match(h.migrationText(), /historique/);
  });
});

test("C1 — pool vide, erreur fournisseur et double lancement n'inventent aucun titre", async () => {
  await withDashboard({ depth: 50, watchlist: [] }, async (h) => {
    await h.refresh();
    assert.equal(h.calls.yahoo.length, 0);
    assert.equal(h.calls.ibkr.length, 0);
  });
  await withDashboard({ depth: 30, watchlist: symbols("ER", 40), yahooError: "fixture_yahoo_offline" }, async (h) => {
    await h.refresh();
    assert.equal(h.calls.ibkr.length, 0);
  });
  await withDashboard({ depth: 20, watchlist: symbols("DB", 40) }, async (h) => {
    const first = h.startRefresh();
    const second = h.startRefresh();
    await first;
    await second;
    await h.settle();
    assert.equal(h.calls.yahoo.length, 1);
    assert.equal(uniqueSent(h.calls.ibkr).length, 20);
  });
});

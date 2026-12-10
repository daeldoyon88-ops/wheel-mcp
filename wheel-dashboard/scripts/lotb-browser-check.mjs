// Lot B — vérification dans un navigateur réel (Microsoft Edge headless, DevTools Protocol).
//
// Usage : node lotb-browser-check.mjs <dossier du build Vite> [<chemin msedge.exe>]
// - Le build Vite (vite build --outDir <dossier>) est servi par interception CDP sous l'origine
//   http://127.0.0.1:3001 (même origine que API_BASE) : aucune socket n'est ouverte vers un
//   backend, chaque requête est mise en pause avant envoi puis servie depuis le disque ou une
//   fixture ; toute autre URL est refusée (BlockedByClient). DNS bloqué (--host-resolver-rules)
//   et proxy mort (--proxy-server) en défense supplémentaire. Profil Edge jetable.
// - Scénarios : (1) Yahoo OK + IBKR OK, (2) Yahoo OK + IBKR en échec, (3) Yahoo en échec avec cache,
//   (4) cotations figées, (5) 2 retenus + 4 erreurs + 4 timeouts en deux lots, (6) timeout global
//   Python sous HTTP 200, (7) doublon contradictoire (contre-exemples de la contre-expertise SOL).
// - Horloge de la page simulée (Page.addScriptToEvaluateOnNewDocument) : mardi 8 décembre 2026,
//   11:00 à New York (séance régulière), avançant au rythme réel ; les fixtures IBKR portent une
//   preuve de cotation (callback TWS, fenêtre de cotation, contrat) datée sur cette même horloge.
// - Vérifie dans le DOM réel : bandeau data-testid="scan-data-status", avis Combos, badges,
//   provenance du spot (IBKR 77 vs Yahoo 50), requêtes IBKR, Journal POP et archives par scénario.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const outDir = path.resolve(process.argv[2] || "");
const edgePath = process.argv[3] || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
if (!fs.existsSync(path.join(outDir, "index.html"))) throw new Error(`build Vite introuvable : ${outDir}`);
const ORIGIN = "http://127.0.0.1:3001";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Horloge simulée de la page : instant de séance régulière NY, avançant au rythme réel.
const PAGE_CLOCK_START_MS = Date.parse("2026-12-08T16:00:10.000Z");
const PAGE_CLOCK_OFFSET_MS = PAGE_CLOCK_START_MS - Date.now();
let pageClockShift = 0;
const pageNow = () => Date.now() + PAGE_CLOCK_OFFSET_MS + pageClockShift;
const iso = (ms) => new Date(ms).toISOString();

// ------------------------------------------------------------------ fixtures
const LIQUID = ["AAPL", "MSFT", "NVDA", "AMD", "META", "GOOGL", "AMZN", "NFLX", "AVGO", "ORCL"];
function yahooRow(symbol) {
  const leg = (strike, premium) => ({ strike, bid: premium, ask: +(premium * 1.04).toFixed(4), premium, premiumUsed: premium,
    impliedVolatility: 0.5, weeklyYield: premium / strike, popProfitEstimated: 0.85, spreadPct: 4,
    liquidity: { spreadPct: 4, openInterest: 800, volume: 200 } });
  return { symbol, currentPrice: 50, lowerBound: 44, expectedMoveLow: 44, expectedMove: 6, iv: 0.42, targetPremium: 0.5,
    dteDays: 3, safeStrike: leg(43, 0.8), aggressiveStrike: leg(45, 1.1), trend: "bullish", momentum: "positive",
    supportStatus: "strike_below_support", expectedMoveStatus: "OK", earningsDaysUntil: 30,
    hasUpcomingEarningsBeforeExpiration: false, hasEarningsBeforeExpiration: false };
}
/** Preuve de cotation du pont Python (callbacks TWS réellement consignés, contrat, réception). */
function quoteEvidence({ symbol, secType = "OPT", right = "P", strike = null, expiration = null, bid, ask, conId, callbacks, tickTime }) {
  const option = secType !== "STK";
  const type = callbacks.at(-1) ?? null;
  const tickMs = Date.parse(tickTime);
  const event = (price, tickType, sequence) => ({ price, tickType, receivedAt: tickTime, marketDataType: type, sequence, marketDataTypeSequence: 1 });
  return { schemaVersion: 2, marketDataTypeCallbacks: callbacks, marketDataTypeCallbackLast: type,
    marketDataTypeRequested: 1, marketDataTypeObserved: type,
    marketDataTypeEvent: type == null ? null : { type, receivedAt: iso(tickMs - 500), sequence: 1 },
    subscription: { reqId: conId, generation: 1, startedAt: iso(tickMs - 1000), endedAt: tickTime },
    priceEvents: { bid: event(bid, 1, 2), ask: event(ask, 2, 3) },
    marketDataTypeTickerAttr: 1, tickTime, tickTimeKind: "client_receipt_local_clock", readAt: tickTime, bid, ask, last: null, close: null,
    contract: { conId, symbol, localSymbol: option ? `${symbol} ${right}${strike}` : symbol, secType, right: option ? right : null,
      strike: option ? strike : null, expiration: option ? String(expiration).replace(/-/g, "") : null, multiplier: option ? "100" : null,
      exchange: "SMART", currency: "USD", tradingClass: symbol } };
}
function ibkrLeg(symbol, strike, bid, index, expiration, quote) {
  const ask = +(bid * 1.04).toFixed(4);
  const mid = (bid + ask) / 2;
  const spread = ask - bid;
  const conId = 700000 + index;
  return { strike, bid, ask, mid, spread, spreadPct: spread / mid, primeUsed: bid, premiumUsed: bid,
    liquidity: { spreadPct: spread / mid, openInterest: 900, volume: 300 }, premiumYield: bid / strike,
    impliedVolatility: 0.55, impliedVolatilitySource: "modelGreeks.impliedVol", conId, localSymbol: `${symbol} P${strike}`,
    quoteTimestamp: quote.tickTime,
    quoteEvidence: quoteEvidence({ symbol, strike, expiration, bid, ask, conId, callbacks: quote.callbacks, tickTime: quote.tickTime }) };
}
function emLeg(symbol, expiration, role, right, strike, bid, conId, quote) {
  const ask = +(bid * 1.02).toFixed(4);
  const mid = (bid + ask) / 2;
  const spread = ask - bid;
  return { role, right, strike, bid, ask, last: null, close: null, mid, spread, spreadPct: spread / mid, primeUsed: mid,
    primeReason: "mid", usedInExpectedMove: true,
    quoteEvidence: quoteEvidence({ symbol, right, strike, expiration, bid, ask, conId, callbacks: [1], tickTime: quote.tickTime }) };
}
/** Ligne IBKR telle que relayée par le serveur ; fenêtre de cotation datée sur l'horloge de la page. */
function ibkrRow(symbol, expiration, { callbacks = [1] } = {}) {
  const now = pageNow();
  const quote = { callbacks, tickTime: iso(now - 2000) };
  return { symbol, ticker: symbol, expiration, currentPrice: 77, underlyingPrice: 77, expectedMove: 7, lowerBound: 70,
    upperBound: 84, dataTradable: true, quoteSource: "IBKR", marketDataTypeRequested: 1, marketDataTypeRequestedLabel: "live",
    marketDataTypeReceived: 1, marketDataTypeReceivedLabel: "live", scanCompletedAt: iso(now - 1000),
    targetPremium: 0.5, weeklyYield: 0.012,
    underlyingPriceSource: "marketPrice", underlyingPriceInput: "mid",
    underlyingQuoteEvidence: quoteEvidence({ symbol, secType: "STK", bid: 76.95, ask: 77.05, conId: 900000, callbacks: [1], tickTime: quote.tickTime }),
    quoteWindow: { startedAt: iso(now - 4000), endedAt: iso(now - 1000), clock: "python_local_utc", marketDataTypeObserverInstalled: true },
    expectedMoveOptions: [
      emLeg(symbol, expiration, "atm_call", "C", 77, 2.1, 800001, quote),
      emLeg(symbol, expiration, "atm_put", "P", 77, 2.0, 800002, quote),
    ],
    safeStrike: ibkrLeg(symbol, 68, 0.9, 1, expiration, quote), aggressiveStrike: ibkrLeg(symbol, 71, 1.2, 2, expiration, quote) };
}
function nvdaRow(expiration) {
  const row = ibkrRow("NVDA", expiration);
  const quote = { callbacks: [1], tickTime: row.underlyingQuoteEvidence.tickTime };
  const leg = (strike, bid, ask, index) => {
    const result = ibkrLeg("NVDA", strike, bid, index, expiration, quote);
    const mid = (bid + ask) / 2;
    return { ...result, ask, mid, spread: ask - bid, spreadPct: (ask - bid) / mid,
      quoteEvidence: quoteEvidence({ symbol: "NVDA", strike, expiration, bid, ask, conId: result.conId, ...quote }) };
  };
  return { ...row, currentPrice: 132.21, underlyingPrice: 132.21, lowerBound: 125.21, upperBound: 139.21,
    underlyingQuoteEvidence: quoteEvidence({ symbol: "NVDA", secType: "STK", bid: 132.20, ask: 132.22, conId: 900000, ...quote }),
    expectedMoveOptions: [emLeg("NVDA", expiration, "atm_call", "C", 132, 2.1, 800001, quote),
      emLeg("NVDA", expiration, "atm_put", "P", 132, 2.0, 800002, quote)],
    safeStrike: leg(117, 0.67, 0.70, 1), aggressiveStrike: leg(123, 1.50, 1.70, 2),
    putCandidates: [leg(120, 1.01, 1.02, 3)] };
}
const STATUS_244 = { MSFT: "error", NVDA: "error", AMD: "timeout", META: "timeout", AMZN: "error", NFLX: "error", AVGO: "timeout", ORCL: "timeout" };

const control = { yahoo: "ok", ibkr: "ok", batchSize: 50 };
const calls = { yahoo: 0, ibkr: 0, journal: 0, archive: 0, blocked: [], apiOther: [], journalBodies: [], archiveBodies: [] };

function apiResponse(method, pathname, body) {
  if (method === "POST" && pathname === "/scan_shortlist") {
    calls.yahoo += 1;
    if (control.yahoo !== "ok") return [503, { ok: false, error: "fixture_yahoo_offline" }];
    const rows = LIQUID.map(yahooRow);
    return [200, { ok: true, expiration: body?.expiration, scanned: rows.length, kept: rows.length, returned: rows.length,
      requestedTopN: body?.topN, challengerCount: 0, shortlist: rows, rejected: [], errors: [] }];
  }
  if (method === "POST" && pathname === "/ibkr/shadow/scan") {
    calls.ibkr += 1;
    if (control.ibkr === "fail") return [500, { ok: false, error: "fixture IBKR down" }];
    const tickers = (body?.tickers || []).map((t) => String(t).toUpperCase());
    if (control.ibkr === "global_timeout") {
      // Timeout global Python traduit par le serveur en HTTP 200 avec avertissement (forme réelle).
      return [200, { ok: true, expiration: body.expiration, scanned: tickers.length, kept: 0, returned: 0, shortlist: [],
        rejected: [], errors: [], warnings: ["ibkr_shadow_batch_timeout"] }];
    }
    // Cotations figées : TWS signale le passage au type 2 pour chaque contrat (dernier callback).
    const callbacks = control.ibkr === "frozen" ? [1, 2] : [1];
    const retained = control.ibkr === "mixed244" ? tickers.filter((t) => !STATUS_244[t]) : tickers;
    const shortlist = retained.map((t) => control.ibkr === "nvda" && t === "NVDA" ? nvdaRow(body.expiration) : ibkrRow(t, body.expiration, { callbacks }));
    if (control.ibkr === "duplicate" && shortlist.length) {
      shortlist.push({ ...JSON.parse(JSON.stringify(shortlist[0])), currentPrice: 78, underlyingPrice: 78, expectedMove: 9 });
    }
    const rejectedRows = control.ibkr === "mixed244"
      ? tickers.filter((t) => STATUS_244[t]).map((t) => ({ symbol: t, status: STATUS_244[t], reason: `fixture_${STATUS_244[t]}` }))
      : [];
    const errors = rejectedRows.map((r) => ({ symbol: r.symbol, error: r.status === "timeout" ? "fixture timeout" : "fixture_error" }));
    return [200, { ok: true, expiration: body.expiration, scanned: tickers.length, kept: shortlist.length,
      returned: shortlist.length, shortlist, rejected: rejectedRows, errors, warnings: [] }];
  }
  if (pathname === "/ibkr/scan-config") return [200, { ibkrScanBatchSize: control.batchSize }];
  if (pathname === "/journal/wheel-validation/capture") { calls.journal += 1; calls.journalBodies.push(body); return [200, { ok: true, captured: 0 }]; }
  if (pathname === "/scan-funnel/archive") { calls.archive += 1; calls.archiveBodies.push(body); return [200, { ok: true }]; }
  calls.apiOther.push(`${method} ${pathname}`);
  return [503, { ok: false, error: "fixture: endpoint non simulé" }];
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
function staticFile(pathname) {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.replace(/^\/+/, ""));
  const file = path.join(outDir, rel);
  if (!file.startsWith(outDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  let bytes = fs.readFileSync(file);
  if (rel === "index.html") {
    // Le CDN Tailwind est externe : retiré à la volée (le build sur disque n'est pas modifié).
    bytes = Buffer.from(bytes.toString("utf8").replace(/<script src="https:\/\/cdn\.tailwindcss\.com"><\/script>/, ""));
  }
  return { bytes, type: MIME[path.extname(file)] || "application/octet-stream" };
}

// ------------------------------------------------------------------ Edge + CDP
const profile = fs.mkdtempSync(path.join(path.dirname(outDir), "edge-profile-"));
const edge = spawn(edgePath, [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
  "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync",
  "--disable-extensions", "--disable-default-apps", "--disable-features=Translate,OptimizationHints,MediaRouter",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--proxy-server=http://127.0.0.1:9", "about:blank",
], { stdio: "ignore" });

async function devtoolsEndpoint() {
  const file = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200; i += 1) {
    if (fs.existsSync(file)) {
      const [port, wsPath] = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
      if (port && wsPath) return `ws://127.0.0.1:${port}${wsPath}`;
    }
    await sleep(100);
  }
  throw new Error("DevToolsActivePort introuvable");
}

function cdpClient(url) {
  const ws = new WebSocket(url);
  let nextId = 0;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id != null && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(`${message.error.message}`));
      else resolve(message.result);
    } else if (message.method) {
      for (const listener of listeners) listener(message);
    }
  });
  return {
    opened: new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    }),
    send(method, params = {}, sessionId) {
      const id = ++nextId;
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    on(listener) {
      listeners.push(listener);
    },
    close() {
      ws.close();
    },
  };
}

const results = [];
const consoleErrors = [];
let cdp;
try {
  cdp = cdpClient(await devtoolsEndpoint());
  await cdp.opened;
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);

  cdp.on(async (message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === "Runtime.exceptionThrown") consoleErrors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      consoleErrors.push(message.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300));
    }
    if (message.method !== "Fetch.requestPaused") return;
    const { requestId, request } = message.params;
    try {
      const url = new URL(request.url);
      if (url.origin !== ORIGIN) {
        calls.blocked.push(request.url);
        await send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        return;
      }
      const file = request.method === "GET" ? staticFile(url.pathname) : null;
      let status = 200;
      let bytes;
      let type;
      if (file) {
        bytes = file.bytes;
        type = file.type;
      } else {
        let body = null;
        const raw = request.postData ?? (request.postDataEntries || []).map((e) => Buffer.from(e.bytes || "", "base64").toString("utf8")).join("");
        if (raw) body = JSON.parse(raw);
        const [code, json] = apiResponse(request.method, url.pathname, body);
        status = code;
        bytes = Buffer.from(JSON.stringify(json));
        type = "application/json";
      }
      await send("Fetch.fulfillRequest", {
        requestId,
        responseCode: status,
        responseHeaders: [{ name: "Content-Type", value: type }, { name: "Cache-Control", value: "no-store" }],
        body: bytes.toString("base64"),
      });
    } catch (error) {
      consoleErrors.push(`interception: ${error.message}`);
      await send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => {});
    }
  });

  await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  await send("Runtime.enable");
  await send("Page.enable");
  // Horloge simulée (séance régulière NY) et Journal POP actif, avant tout script de la page.
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const RealDate = Date;
      const offset = ${PAGE_CLOCK_OFFSET_MS};
      class SimulatedDate extends RealDate {
        constructor(...args) { if (args.length === 0) super(SimulatedDate.now()); else super(...args); }
        static now() { return RealDate.now() + offset + (window.__wheelTestClockShift ?? 0); }
      }
      window.Date = SimulatedDate;
      try { if (!localStorage.getItem("wheel.autoJournalPop")) localStorage.setItem("wheel.autoJournalPop", "200"); } catch {}
    })();`,
  });
  await send("Page.navigate", { url: `${ORIGIN}/` });

  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const waitFor = async (expression, label, timeoutMs = 30000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const value = await evaluate(expression).catch(() => null);
      if (value) return value;
      await sleep(100);
    }
    throw new Error(`timeout : ${label}`);
  };
  const REFRESH = `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Refresh shortlist"))`;
  await waitFor(`document.querySelector("#root")?.children.length > 0`, "rendu React");
  await waitFor(`(() => { const b = ${REFRESH}; return b && !b.disabled; })()`, "bouton Refresh actif");

  async function scenario(name, yahoo, ibkr, expected, { batchSize = 50 } = {}) {
    control.yahoo = yahoo;
    control.ibkr = ibkr;
    control.batchSize = batchSize;
    const before = { ...calls, blocked: calls.blocked.length, journalBodies: calls.journalBodies.length, archiveBodies: calls.archiveBodies.length };
    await evaluate(`${REFRESH}.click(), true`);
    await waitFor(
      `(() => { const s = document.querySelector('[data-testid="scan-data-status"]')?.dataset.status; return s && s !== "running" ? s : null; })()`,
      `${name} : statut terminal`
    );
    await waitFor(`(() => { const b = ${REFRESH}; return b && !b.disabled; })()`, `${name} : fin du scan`);
    await sleep(300);
    const dom = await evaluate(`(() => {
      const banner = document.querySelector('[data-testid="scan-data-status"]');
      const text = document.body.innerText;
      const section = document.querySelector("#section-opportunites")?.innerText || "";
      return {
        status: banner?.dataset.status ?? null,
        sessionId: banner?.dataset.sessionId ?? null,
        banner: banner?.innerText ?? null,
        combosNotice: !!document.querySelector('[data-testid="combos-actionability-notice"]'),
        nonValidatedBadges: (text.match(/Non validé IBKR/g) || []).length,
        spotIbkr: text.includes("$77.00"),
        spotYahoo: text.includes("$50.00"),
        yahooFailureText: /Échec Yahoo : fixture_yahoo_offline.*historique et non actionnable/s.test(text),
        topExecutables: /Top exécutables\\s*\\d+/.test(section),
        sectionPrices: [...new Set((section.match(/\\b(?:77|50)\\.00[\\s\\u00a0\\u202f]\\$/g) || []).map((p) => p.replace(/[\\s\\u00a0\\u202f]/, " ")))],
      };
    })()`);
    // Fiche détaillée de la première ligne : badge d'actionnabilité dans le DOM réel.
    const opened = await evaluate(`(() => {
      const b = [...document.querySelectorAll("#section-opportunites button")].find((x) => x.textContent.trim() === "Voir");
      if (!b) return false;
      b.click();
      return true;
    })()`);
    dom.detailBadge = null;
    if (opened) {
      dom.detailOpened = Boolean(
        await waitFor(`!!document.querySelector('[aria-label="Fermer"]')`, `${name} : fiche ouverte`, 10000).catch(() => null)
      );
      dom.detailBadge = await evaluate(`document.body.innerText.includes("Non validé IBKR") ? "Non validé IBKR" : null`);
      dom.detailExcerpt = await evaluate(`(() => { const t = document.body.innerText; const i = t.indexOf("IBKR"); return t.slice(Math.max(0, i - 200), i + 400); })()`);
      await evaluate(`(() => { document.querySelector('[aria-label="Fermer"]')?.click(); return true; })()`);
      await sleep(200);
    }
    const delta = { yahoo: calls.yahoo - before.yahoo, ibkr: calls.ibkr - before.ibkr, journal: calls.journal - before.journal,
      archive: calls.archive - before.archive };
    // Corps réellement émis par la page pendant le scénario (Journal POP et archives).
    dom.journalBodies = calls.journalBodies.slice(before.journalBodies);
    dom.archiveIntegrity = calls.archiveBodies.slice(before.archiveBodies).map((b) => b?.metadata?.integrity ?? null);
    const summarize = (body) => ({ scanSessionId: body?.scanSessionId, candidates: (body?.candidates || []).map((c) => ({
      ticker: c.ticker, safe: c.safeStrike ? { strike: c.safeStrike.strike, popOrigin: c.safeStrike.popOrigin, popStrike: c.safeStrike.popStrike } : null,
      aggressive: c.aggressiveStrike ? { strike: c.aggressiveStrike.strike } : null, admission: c.journalAdmission ?? null })) });
    dom.journalSummary = dom.journalBodies.map(summarize);
    delete dom.journalBodies;
    const checks = expected(dom, delta);
    const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([key]) => key);
    results.push({ name, dom, delta, failed });
  }

  await scenario("1. Yahoo OK + IBKR OK", "ok", "ok", (dom, delta) => ({
    "statut validated": dom.status === "validated",
    "transmis = reçus = verdicts = analysés = retenus = actionnables = affichés (>= 10)": (() => {
      const m = /(\d+) transmis · (\d+) réception attestée · (\d+) verdict observé · (\d+) analysés \(démontré\) · (\d+) retenus.*?(\d+) actionnable\(s\) validée\(s\) IBKR \/ (\d+) affichée\(s\)/.exec(dom.banner || "");
      return !!m && new Set(m.slice(1)).size === 1 && Number(m[1]) >= 10;
    })(),
    "Journal POP capturé une fois, POP du contrat (origine, strike)": delta.journal === 1 &&
      dom.journalSummary[0]?.candidates.length >= 10 &&
      dom.journalSummary[0].candidates.every((c) => c.safe?.popOrigin === "dashboard_model_on_ibkr_expected_move" && c.safe.popStrike === c.safe.strike),
    "archive validée et exécutable": dom.archiveIntegrity.length === 1 && dom.archiveIntegrity[0]?.status === "validated" && dom.archiveIntegrity[0]?.executable === true,
    "pas d'avis Combos": dom.combosNotice === false,
    "Top exécutables présents": dom.topExecutables === true,
    "spot IBKR seul affiché (77.00 $)": dom.sectionPrices.join() === "77.00 $",
    "fiche sans badge Non validé IBKR": dom.detailBadge == null,
    "1 requête Yahoo": delta.yahoo === 1,
    "1 requête IBKR": delta.ibkr === 1,
  }));
  await scenario("2. Yahoo OK + IBKR en échec", "ok", "fail", (dom, delta) => ({
    "statut ibkr_failed": dom.status === "ibkr_failed",
    "erreur IBKR dans le bandeau": /Erreur IBKR : fixture IBKR down/.test(dom.banner || ""),
    "avis Combos": dom.combosNotice === true,
    "aucun Top exécutables": dom.topExecutables === false,
    "lignes Yahoo consultables (50.00 $)": dom.sectionPrices.join() === "50.00 $",
    "une seule requête IBKR": delta.ibkr === 1,
  }));
  await scenario("3. Yahoo en échec avec cache", "offline", "ok", (dom, delta) => ({
    "statut historical": dom.status === "historical",
    "horodatage du cache": /cache du \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/.test(dom.banner || ""),
    "cause Yahoo conservée": dom.yahooFailureText === true,
    "avis Combos": dom.combosNotice === true,
    "aucune requête IBKR": delta.ibkr === 0,
    "aucun Top exécutables": dom.topExecutables === false,
    "aucun Journal POP": delta.journal === 0,
  }));
  await scenario("4. Yahoo OK + cotations IBKR figées (frozen)", "ok", "frozen", (dom, delta) => ({
    "statut incomplete": dom.status === "incomplete",
    "motif : aucun contrat principal admissible": /raison : no_admissible_primary_contract/.test(dom.banner || ""),
    "aucun Journal POP": delta.journal === 0,
    "archive marquée incomplète, financement 0 admissible": dom.archiveIntegrity.length === 1 &&
      dom.archiveIntegrity[0]?.status === "incomplete" && dom.archiveIntegrity[0]?.financiallyAdmissibleCount === 0,
    "0 actionnable sur les lignes affichées": /·\s*0 actionnable\(s\) validée\(s\) IBKR \/ \d+ affichée\(s\)/.test(dom.banner || ""),
    "avis Combos": dom.combosNotice === true,
    "aucun Top exécutables": dom.topExecutables === false,
    "valeurs IBKR consultables (77.00 $)": dom.sectionPrices.join() === "77.00 $",
    "fiche : badge Non validé IBKR": dom.detailBadge === "Non validé IBKR",
    "1 requête IBKR": delta.ibkr === 1,
  }));
  await scenario("5. 2 retenus + 4 erreurs + 4 timeouts en lots de cinq (SOL)", "ok", "mixed244", (dom, delta) => ({
    "plusieurs lots IBKR (taille 5)": delta.ibkr >= 2,
    "statut incomplete": dom.status === "incomplete",
    "motif timeouts symboles": /raison : ibkr_symbol_timeouts/.test(dom.banner || ""),
    "aucun Journal POP": delta.journal === 0,
    "archive incomplète, non exécutable": dom.archiveIntegrity.length === 1 && dom.archiveIntegrity[0]?.status === "incomplete" &&
      dom.archiveIntegrity[0]?.executable === false,
    "avis Combos": dom.combosNotice === true,
    "aucun Top exécutables": dom.topExecutables === false,
  }), { batchSize: 5 });
  await scenario("6. Timeout global Python sous HTTP 200 (SOL)", "ok", "global_timeout", (dom, delta) => ({
    "statut ibkr_failed": dom.status === "ibkr_failed",
    "cause timeout de lot conservée": /ibkr_batch_timeout/.test(dom.banner || ""),
    "jamais « réponse vide »": !/ibkr_empty_response/.test(dom.banner || ""),
    "aucun Journal POP": delta.journal === 0,
    "aucun Top exécutables": dom.topExecutables === false,
  }));
  await scenario("7. Doublon contradictoire (SOL)", "ok", "duplicate", (dom, delta) => ({
    "statut incomplete": dom.status === "incomplete",
    "conflit d'intégrité": /raison : ibkr_integrity_conflict/.test(dom.banner || ""),
    "aucun Journal POP": delta.journal === 0,
    "aucun Top exécutables": dom.topExecutables === false,
  }));
  await scenario("8. NVDA — candidat BALANCED natif", "ok", "nvda", (dom) => ({
    "session validée": dom.status === "validated",
  }));
  const nvdaCells = `Array.from(document.querySelectorAll('tr[data-ticker-card="NVDA"] td'), el => el.innerText.trim())`;
  const allNvda = await waitFor(`(${nvdaCells}).length && (${nvdaCells})`, "NVDA dans Tous");
  const filterMode = (value) => `(() => {
    const select = document.querySelector('select[title^="Filtre Mode"]');
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`;
  await evaluate(filterMode("BALANCED"));
  await sleep(150);
  const balancedNvda = await evaluate(nvdaCells);
  await evaluate(filterMode("all"));
  const nvdaFinancials = (cells) => [2, 4, 5, 6, 8, 13].map((index) => cells[index] ?? "");
  const expectedNvda = (cells) => /BALANCED/.test(cells[2]) && /120/.test(cells[4]) && /1\.01/.test(cells[5]) && cells[6] === "0.84%" && cells[8] === "1.0%";
  results.push({ name: "9. NVDA — bascule entre Tous et BALANCED", dom: { all: nvdaFinancials(allNvda), balanced: nvdaFinancials(balancedNvda) },
    failed: expectedNvda(allNvda) && expectedNvda(balancedNvda) ? [] : ["même jambe, même rendement de période et même spread"] });

  control.ibkr = "ok";
  const expiryScan = Date.parse("2026-12-08T20:59:48.000Z");
  pageClockShift = expiryScan - pageNow();
  await evaluate(`window.__wheelTestClockShift = ${pageClockShift}`);
  await evaluate(`${REFRESH}.click(), true`);
  await waitFor(`(() => { const b = ${REFRESH}; return b && !b.disabled && document.querySelector('[data-testid="scan-data-status"]')?.dataset.status === 'validated'; })()`, "scan avant clôture");
  await evaluate(`Array.from(document.querySelectorAll('#section-opportunites button')).find(b => b.textContent.trim() === 'Voir').click()`);
  const modal = `document.querySelector('[aria-label="Fermer"]')?.closest('div.fixed')`;
  const detailBefore = await waitFor(`(${modal})?.innerText`, "fiche avant clôture");
  const detailAfter = await waitFor(`(${modal})?.innerText.includes('Non validé IBKR') ? (${modal}).innerText : null`, "expiration fiche sans réouverture", 18000);
  results.push({ name: "10. Fiche ouverte pendant la clôture", dom: { before: detailBefore.includes("Actionnable"), after: detailAfter.includes("Non validé IBKR") },
    failed: detailBefore.includes("Actionnable") && !detailAfter.includes("Top exécutables") ? [] : ["badges actualisés à la clôture"] });
} finally {
  try {
    await cdp?.send("Browser.close");
  } catch {}
  cdp?.close();
  await new Promise((resolve) => {
    if (edge.exitCode != null) return resolve();
    const timer = setTimeout(() => {
      try { edge.kill(); } catch {}
      resolve();
    }, 5000);
    edge.once("exit", () => { clearTimeout(timer); resolve(); });
  });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
      break;
    } catch {
      await sleep(500); // sous-processus Edge encore en cours de fermeture
    }
  }
}

const browserVersion = os.platform();
console.log(JSON.stringify({ results, calls: { ...calls, blockedCount: calls.blocked.length }, consoleErrors: consoleErrors.slice(0, 20), platform: browserVersion }, null, 2));
const ok = results.length === 10 && results.every((r) => r.failed.length === 0);
console.log(ok ? "BROWSER CHECK: PASS" : "BROWSER CHECK: FAIL");
process.exitCode = ok ? 0 : 1;

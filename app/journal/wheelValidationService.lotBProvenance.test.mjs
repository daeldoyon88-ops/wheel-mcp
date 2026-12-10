import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createWheelValidationService } from "./wheelValidationService.js";
import { createWheelValidationStoreSqlite } from "./wheelValidationStoreSqlite.js";

const serverSource = readFileSync(new URL("../../server.js", import.meta.url), "utf8");
const scanTimestamp = "2026-12-09T18:42:25.000Z";
const expiration = "20261218";
const symbol = "MSFT";
const yahooOrigin = "yahoo_same_strike";
const modelOrigin = "dashboard_model_on_ibkr_expected_move";
const modelName = "estimateShortPutPopFromExpectedMove";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "wheel-pop-provenance-"));
  const sqlitePath = join(dir, "journal.sqlite");
  const store = createWheelValidationStoreSqlite({ sqlitePath, jsonPath: join(dir, "absent.json") });
  const service = createWheelValidationService({ store });
  const wheelValidationService = {
    ...service,
    captureFromCandidates: (candidates, options) => service.captureFromCandidates(candidates, {
      ...options, resolveSeasonalitySnapshot: () => null,
    }),
  };
  const routes = new Map();
  const app = { get: (url, handler) => routes.set(url, handler), post: (url, handler) => routes.set(url, handler) };
  const slice = (start, end) => {
    const from = serverSource.indexOf(start);
    const to = serverSource.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `Route absente: ${start}`);
    return serverSource.slice(from, to);
  };
  new Function("app", "wheelValidationService", [
    slice("function toPositiveInt(value, fallback)", "function parseLastJsonLine(stdout)"),
    slice('app.get("/journal/wheel-validation",', 'app.get("/journal/wheel-validation/stats",'),
    slice('app.post("/journal/wheel-validation/capture",', 'app.patch("/journal/wheel-validation/:id/resolution",'),
  ].join("\n"))(app, wheelValidationService);
  const invoke = async (url, body = {}) => {
    let status = 200;
    let data;
    const res = { status(code) { status = code; return this; }, json(value) { data = value; } };
    await routes.get(url)({ body }, res);
    assert.equal(status, 200, JSON.stringify(data));
    return data;
  };
  const capture = (candidate, scanSessionId = "p3-proof") => invoke("/journal/wheel-validation/capture", {
    candidates: [candidate], scanSessionId, scanTimestamp,
    selectedExpiration: expiration, captureSource: "ibkr_auto_final",
  });
  const sql = (query, ...args) => {
    const db = new DatabaseSync(sqlitePath, { readOnly: true });
    try { return db.prepare(query).all(...args); }
    finally { db.close(); }
  };
  return { store, service, capture, sql, invoke };
}

function leg({ strike, conId, bid, ask, yahoo, internal }) {
  const mid = (bid + ask) / 2;
  return {
    strike, conId, bid, ask, mid, premium: bid, popEstimate: yahoo, popProfitEstimated: internal,
    popEstimates: {
      yahoo: { value: yahoo, origin: yahooOrigin, model: "yahoo_scanner", strike },
      ibkrExpectedMove: { value: internal, origin: modelOrigin, model: modelName, strike },
    },
    validatedQuote: {
      contract: { conId, symbol, expiration, right: "P", strike, multiplier: "100", currency: "USD" },
      bid, ask, mid, marketDataType: 1, requestedMarketDataType: 1, requestId: conId + 10, generation: 2,
      bidReceivedAt: "2026-12-09T18:42:23.120Z", askReceivedAt: "2026-12-09T18:42:23.240Z", marketTimestamp: null,
    },
  };
}

function candidate() {
  return {
    symbol, expiration, source: "IBKR", currentPrice: 125, expectedMove: 8, lowerBound: 117, upperBound: 133,
    safeStrike: leg({ strike: 112, conId: 9012, bid: 1.12, ask: 1.19, yahoo: 0.53, internal: 0.9912220676593009 }),
    aggressiveStrike: leg({ strike: 119, conId: 9019, bid: 1.84, ask: 1.98, yahoo: 0.62, internal: 0.9553145379883698 }),
    ibkrDirect: { expiration, scanCompletedAt: "2026-12-09T18:42:23.000Z" },
    // Same strike, different contract; the feed row also carries a crossed book.
    ibkrSafePutRow: { strike: 112, conId: 9999, bid: 1.12, ask: 1.09, marketDataType: 3, volume: 999 },
  };
}

test("P3: la route conserve les deux estimateurs et la cotation validée de chaque jambe jusqu'au JSON relu", async () => {
  const { store, service, capture, sql, invoke } = setup();
  const historical = { id: "old", symbol, strike: { popEstimate: 0.44 }, scanTimestamp: "2025-12-09T18:42:25.000Z" };
  await store.save({ records: [historical] });
  const historicalBefore = sql("SELECT * FROM wheel_validation_records WHERE id = 'old'");
  const input = candidate();
  const result = await capture(input);
  assert.equal(result.captured, 2);
  const columns = sql("SELECT strikeMode, popEstimate, bid, ask, rawJson, option_quote_snapshot_json FROM wheel_validation_records WHERE id <> 'old'");
  assert.equal(columns.length, 2);
  for (const row of columns) {
    const expected = row.strikeMode === "safe" ? input.safeStrike : input.aggressiveStrike;
    assert.equal(row.popEstimate, expected.popProfitEstimated);
    assert.equal(row.bid, expected.bid);
    assert.equal(row.ask, expected.ask);
    const record = JSON.parse(row.rawJson);
    assert.equal(record.scanSessionId, "p3-proof");
    assert.equal(record.strike.popEstimate, row.popEstimate);
    assert.equal(record.strike.popOrigin, modelOrigin);
    assert.equal(record.strike.popModel, modelName);
    assert.equal(record.strike.popStrike, expected.strike);
    assert.deepEqual(record.strike.popEstimates, expected.popEstimates);
    const snapshot = JSON.parse(row.option_quote_snapshot_json);
    assert.equal(snapshot.contract.conId, expected.conId);
    assert.equal(snapshot.quote.bid, expected.bid);
    assert.equal(snapshot.quote.ask, expected.ask);
    assert.equal(snapshot.quote.marketDataType, 1);
    assert.equal(snapshot.quote.requestId, expected.validatedQuote.requestId);
    assert.equal(snapshot.quote.quoteTimestamp, null);
    assert.equal(snapshot.quote.bidReceivedAt, expected.validatedQuote.bidReceivedAt);
    assert.equal(snapshot.quote.askReceivedAt, expected.validatedQuote.askReceivedAt);
    assert.equal(snapshot.liquidity.volume, null);
    assert.equal(snapshot.context.popSource, modelOrigin);
    assert.equal(snapshot.context.popEstimate, row.popEstimate);
    assert.deepEqual(snapshot.context.popEstimates, expected.popEstimates);
    assert.deepEqual(record.optionQuoteSnapshot, snapshot);
  }
  const { journal } = await invoke("/journal/wheel-validation");
  const safe = journal.records.find((record) => record.strikeMode === "safe");
  assert.deepEqual(safe.strike.popEstimates, input.safeStrike.popEstimates);
  assert.ok(!Object.hasOwn(journal.records.find(({ id }) => id === "old").strike, "popEstimates"));
  const snapshots = await service.getLatestOptionSnapshots();
  const latestSafe = snapshots.records.find((row) => row.mode === "safe");
  assert.deepEqual(latestSafe.popEstimates, input.safeStrike.popEstimates);
  assert.equal(latestSafe.scanSessionId, "p3-proof");
  assert.equal(latestSafe.optionQuoteSnapshot.conId, 9012);
  assert.equal(latestSafe.optionQuoteSnapshot.bidReceivedAt, input.safeStrike.validatedQuote.bidReceivedAt);
  assert.deepEqual(sql("SELECT * FROM wheel_validation_records WHERE id = 'old'"), historicalBefore);
  assert.equal(sql("PRAGMA integrity_check")[0].integrity_check, "ok");
});

test("P3: un carnet non prouvé n'est ni substitué ni persisté; la jambe valide reste capturée", async () => {
  const { capture, sql } = setup();
  const mutations = {
    wrongContract: (quote) => { quote.contract.conId = 9999; },
    crossedBook: (quote) => { quote.ask = 1.09; },
    delayedBook: (quote) => { quote.marketDataType = 3; },
    noBidReceipt: (quote) => { quote.bidReceivedAt = null; },
    invalidRequest: (quote) => { quote.requestId = 0; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const input = candidate();
    mutate(input.safeStrike.validatedQuote);
    const result = await capture(input, name);
    assert.equal(result.captured, 1, name);
    assert.equal(result.records[0].strikeMode, "aggressive", name);
    assert.equal(result.skippedReasons.invalidValidatedQuote, 1, name);
  }
  const legacyAuto = candidate();
  for (const row of [legacyAuto.safeStrike, legacyAuto.aggressiveStrike]) {
    delete row.validatedQuote;
    delete row.popEstimates;
  }
  assert.equal((await capture(legacyAuto, "legacyAuto")).captured, 0);
  assert.equal(sql("SELECT COUNT(*) AS count FROM wheel_validation_records WHERE strikeMode = 'safe'")[0].count, 0);
  assert.equal(sql("PRAGMA integrity_check")[0].integrity_check, "ok");
});

test("P3: Yahoo au même strike est le repli, les POP d'un autre strike restent absentes", async () => {
  const { capture, sql } = setup();
  const input = candidate();
  input.safeStrike.popEstimates.ibkrExpectedMove.strike = 97;
  input.aggressiveStrike.popEstimates.yahoo.strike = 97;
  const { records } = await capture(input);
  const safe = records.find((record) => record.strikeMode === "safe");
  const aggressive = records.find((record) => record.strikeMode === "aggressive");
  assert.equal(safe.strike.popEstimate, 0.53);
  assert.equal(safe.strike.popOrigin, yahooOrigin);
  assert.equal(safe.strike.popEstimates.ibkrExpectedMove, null);
  assert.equal(aggressive.strike.popEstimate, 0.9553145379883698);
  assert.equal(aggressive.strike.popEstimates.yahoo, null);

  input.safeStrike.popEstimates.yahoo.strike = 97;
  input.aggressiveStrike.popEstimates.ibkrExpectedMove = null;
  const absent = await capture(input, "absent-pop");
  assert.equal(absent.captured, 2);
  assert.ok(absent.records.every(({ strike }) => strike.popEstimate == null && strike.popOrigin == null));
  assert.equal(sql("SELECT COUNT(*) AS count FROM wheel_validation_records WHERE popEstimate IS NULL")[0].count, 2);
  const noExpectedMove = candidate();
  noExpectedMove.expectedMove = null;
  const withoutModel = await capture(noExpectedMove, "without-expected-move");
  assert.ok(withoutModel.records.every(({ strike }) => strike.popOrigin === yahooOrigin));
  assert.equal(sql("PRAGMA integrity_check")[0].integrity_check, "ok");
});

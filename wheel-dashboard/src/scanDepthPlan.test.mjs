import assert from "node:assert/strict";
import test from "node:test";
import {
  LEGACY_CONTROL_DEFAULTS,
  SCAN_DEPTH_BASIN_FACTORS,
  SCAN_DEPTH_DEFAULT,
  SCAN_DEPTH_MAX,
  SCAN_DEPTH_MIN,
  buildLegacyPreferenceSnapshot,
  commitScanDepthInput,
  describeScanDepthMigration,
  LEGACY_PREFS_SNAPSHOT_KEY,
  parseScanDepthInput,
  planScanCapacity,
  readLegacyScanPreferences,
  resolveScanDepthBoot,
  resolveSessionBasins,
  takeNextIbkrTransmission,
} from "./scanDepthPlan.js";

const EXAMPLES = [
  [10, 30, 40, 11, 10],
  [50, 150, 200, 55, 50],
  [100, 300, 400, 110, 100],
  [150, 400, 400, 165, 150],
  [200, 400, 400, 220, 200],
  [300, 400, 400, 330, 300],
  [400, 400, 400, 400, 400],
];

test("les 391 profondeurs entières suivent les formules initiales, plafonnées à 400", () => {
  assert.equal(SCAN_DEPTH_MIN, 10);
  assert.equal(SCAN_DEPTH_MAX, 400);
  assert.equal(SCAN_DEPTH_DEFAULT, 50);
  assert.deepEqual(SCAN_DEPTH_BASIN_FACTORS, {
    strictMultiplier: 3,
    researchMultiplier: 4,
    yahooSurvivorNumerator: 11,
    yahooSurvivorDenominator: 10,
  });
  for (let depth = 10; depth <= 400; depth += 1) {
    const plan = planScanCapacity(depth);
    assert.equal(plan.scanDepth, depth);
    assert.equal(plan.ibkrMax, depth);
    assert.equal(plan.strictInitial, Math.min(400, 3 * depth));
    assert.equal(plan.researchInitial, Math.min(400, 4 * depth));
    assert.equal(plan.yahooSurvivorTarget, Math.min(400, Math.ceil((11 * depth) / 10)));
    assert.ok(plan.strictInitial <= 400 && plan.researchInitial <= 400);
    assert.ok(plan.yahooSurvivorTarget <= 400 && plan.yahooSurvivorTarget >= 1);
    assert.equal(plan.factors, SCAN_DEPTH_BASIN_FACTORS);
    assert.notEqual(plan.yahooSurvivorTarget, undefined);
  }
  for (const [depth, strictInitial, researchInitial, yahooSurvivorTarget, ibkrMax] of EXAMPLES) {
    const plan = planScanCapacity(depth);
    assert.deepEqual(
      [plan.strictInitial, plan.researchInitial, plan.yahooSurvivorTarget, plan.ibkrMax],
      [strictInitial, researchInitial, yahooSurvivorTarget, ibkrMax]
    );
  }
});

test("une profondeur invalide ne produit pas de plan", () => {
  for (const raw of ["", " ", "0", "-1", "9", "401", "50.5", "50,5", "10.0", "NaN", "abc", null, undefined, 10.5, 9, 401, Infinity, "1e2"]) {
    assert.equal(planScanCapacity(raw), null, String(raw));
    const parsed = parseScanDepthInput(raw);
    assert.equal(parsed.ok, false, String(raw));
  }
  assert.equal(parseScanDepthInput("").reason, "empty");
  assert.equal(parseScanDepthInput("   ").reason, "empty");
  assert.equal(parseScanDepthInput("0").reason, "out_of_range");
  assert.equal(parseScanDepthInput("-4").reason, "out_of_range");
  assert.equal(parseScanDepthInput("401").reason, "out_of_range");
  assert.equal(parseScanDepthInput("50.5").reason, "not_integer");
  assert.equal(parseScanDepthInput("NaN").reason, "not_integer");
  assert.equal(parseScanDepthInput(Number.NaN).reason, "not_integer");
});

test("un champ vide ou invalide ne remplace pas la profondeur déjà retenue par zéro", () => {
  for (const raw of ["", " ", "0", "-3", "7", "401", "12.5", "NaN", "abc"]) {
    const next = commitScanDepthInput(raw, 80);
    assert.equal(next.accepted, false, String(raw));
    assert.equal(next.depth, 80, String(raw));
    assert.notEqual(next.depth, 0);
  }
  const accepted = commitScanDepthInput(" 400 ", 80);
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.depth, 400);
  assert.equal(accepted.draft, null);
  assert.equal(commitScanDepthInput("080", 50).depth, 80);
});

test("les bassins ne dépassent pas le disponible et ne s'additionnent pas", () => {
  const sizes = [0, 5, 65, 150, 200, 400, 832, 1000];
  for (let depth = 10; depth <= 400; depth += 1) {
    const plan = planScanCapacity(depth);
    for (const available of sizes) {
      const strict = resolveSessionBasins({
        plan,
        poolMode: "strict_watchlist",
        availableStrict: available,
        availableResearch: 1000,
        availableFallback: 65,
        bankSize: 924,
      });
      const research = resolveSessionBasins({
        plan,
        poolMode: "research_expanded",
        availableStrict: 1000,
        availableResearch: available,
        availableFallback: 65,
      });
      const fallback = resolveSessionBasins({
        plan,
        poolMode: "fallback_65",
        availableStrict: 1000,
        availableResearch: 1000,
        availableFallback: available,
      });
      assert.equal(strict.yahooExamine, Math.min(available, plan.strictInitial, 400));
      assert.equal(research.yahooExamine, Math.min(available, plan.researchInitial, 400));
      assert.equal(fallback.initialBasin, Math.min(available, 400));
      assert.equal(fallback.yahooExamine, Math.min(available, 400));
      assert.equal(strict.yahooSurvivorTarget, plan.yahooSurvivorTarget);
      assert.equal(research.ibkrMax, depth);
      assert.ok(strict.yahooExamine <= available);
      assert.ok(research.yahooExamine <= available);
      assert.notEqual(strict.initialBasin + research.initialBasin, strict.yahooExamine);
      if (available < plan.yahooSurvivorTarget) {
        assert.ok(strict.yahooExamine <= available);
        assert.equal(strict.yahooSurvivorTarget, plan.yahooSurvivorTarget);
      }
    }
  }
  const plan = planScanCapacity(200);
  const truncated = resolveSessionBasins({
    plan,
    poolMode: "strict_watchlist",
    availableStrict: 65,
    bankSize: 924,
  });
  assert.equal(truncated.bankSize, 924);
  assert.equal(truncated.availableBasin, 65);
  assert.equal(truncated.initialBasin, 400);
  assert.equal(truncated.yahooExamine, 65);
  assert.equal(truncated.yahooSurvivorTarget, 220);
  assert.equal(truncated.ibkrMax, 200);
  const fallback = resolveSessionBasins({ plan, poolMode: "fallback_65", availableFallback: 65 });
  assert.equal(fallback.initialBasin, 65);
  assert.equal(fallback.yahooExamine, 65);
  assert.notEqual(fallback.initialBasin, plan.strictInitial);
});

test("le plafond IBKR compte les uniques, les doublons, les épinglés et les lots successifs", () => {
  for (let depth = 10; depth <= 400; depth += 1) {
    const many = Array.from({ length: depth + 25 }, (_, index) => `S${index}`);
    const sent = new Set();
    const first = takeNextIbkrTransmission(many.slice(0, 50), sent, depth);
    const second = takeNextIbkrTransmission(many.slice(50, 100), sent, depth);
    const third = takeNextIbkrTransmission(many.slice(100), sent, depth);
    const unique = [...sent];
    assert.ok(unique.length <= depth);
    assert.equal(unique.length, Math.min(many.length, depth));
    assert.equal(first.tickers.length + second.tickers.length + third.tickers.length, unique.length);
  }
  const sent = new Set();
  const duplicated = takeNextIbkrTransmission(["aapl", "AAPL", " msft ", "", "MSFT", "TQQQ"], sent, 10);
  assert.deepEqual(duplicated.tickers, ["AAPL", "MSFT", "TQQQ"]);
  const pinned = ["TQQQ", "SOXL", "TNA", "SSO", "NVDA", "NVDA", "AMD"];
  const research = takeNextIbkrTransmission(
    [...pinned, ...Array.from({ length: 20 }, (_, index) => `X${index}`)],
    new Set(),
    10
  );
  assert.equal(research.tickers.length, 10);
  assert.deepEqual(research.tickers.slice(0, 4), ["TQQQ", "SOXL", "TNA", "SSO"]);
  assert.equal(research.transmittedCount, 10);
  const short = takeNextIbkrTransmission(["AAA", "BBB"], new Set(), 50);
  assert.deepEqual(short.tickers, ["AAA", "BBB"]);
  const exact = takeNextIbkrTransmission(["A", "B", "C"], new Set(), 10);
  assert.equal(exact.tickers.length, 3);
  const sameSession = new Set();
  takeNextIbkrTransmission(["A", "B"], sameSession, 10);
  const nextLot = takeNextIbkrTransmission(["B", "C", "D"], sameSession, 10);
  assert.deepEqual(nextLot.tickers, ["C", "D"]);
  const full = new Set();
  takeNextIbkrTransmission(Array.from({ length: 10 }, (_, index) => `F${index}`), full, 10);
  assert.deepEqual(takeNextIbkrTransmission(["Z"], full, 10).tickers, []);
  const otherSession = takeNextIbkrTransmission(["A", "B", "C", "D"], new Set(), 10);
  assert.deepEqual(otherSession.tickers.slice(0, 4), ["A", "B", "C", "D"]);
});

function storage(entries) {
  const map = new Map(Object.entries(entries).map(([key, value]) => [key, value]));
  return { getItem: (key) => (map.has(key) ? map.get(key) : null), map };
}

test("migration : nouvelle installation, Depth valide, contradictions et valeurs invalides", () => {
  const fresh = describeScanDepthMigration(readLegacyScanPreferences(storage({})));
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.scanDepth, 50);
  assert.equal(fresh.notice, null);
  assert.equal(fresh.plan.strictInitial, 150);
  assert.equal(fresh.plan.researchInitial, 200);
  assert.equal(fresh.plan.yahooSurvivorTarget, 55);

  const onlyDefaultDepth = describeScanDepthMigration(readLegacyScanPreferences(storage({
    "wheel.ibkrAuditDepth": "50",
  })));
  assert.equal(onlyDefaultDepth.notice, null);
  assert.equal(onlyDefaultDepth.scanDepth, 50);

  const exact = describeScanDepthMigration(readLegacyScanPreferences(storage({
    "wheel.ibkrAuditDepth": "50",
    "wheel.topYahooReturned": "55",
    "wheel.strictWatchlistLimit": "150",
    "wheel.researchExpandedLimit": "200",
  })));
  assert.equal(exact.notice, null);

  const kept400 = describeScanDepthMigration(readLegacyScanPreferences(storage({
    "wheel.ibkrAuditDepth": "400",
  })));
  assert.equal(kept400.scanDepth, 400);
  assert.equal(kept400.depthKept, true);
  assert.match(kept400.notice, /400/);
  assert.match(kept400.notice, /Strict max historique 150/);
  assert.match(kept400.notice, /Research limit historique 200/);
  assert.match(kept400.notice, /Yahoo historique 55/);
  assert.doesNotMatch(kept400.notice, /Scan Depth effectif : 50/);

  const custom = describeScanDepthMigration(readLegacyScanPreferences(storage({
    "wheel.ibkrAuditDepth": "80",
    "wheel.strictWatchlistLimit": "150",
    "wheel.researchExpandedLimit": "320",
    "wheel.topYahooReturned": "88",
  })));
  assert.equal(custom.scanDepth, 80);
  assert.equal(custom.plan.strictInitial, 240);
  assert.equal(custom.plan.researchInitial, 320);
  assert.equal(custom.plan.yahooSurvivorTarget, 88);
  assert.equal(custom.differences.map((diff) => diff.field).join(), "strict");
  assert.match(custom.notice, /150/);
  assert.match(custom.notice, /240/);

  for (const raw of ["", "0", "-2", "9", "401", "500", "50.5", "NaN", "abc", "10.0"]) {
    const migrated = describeScanDepthMigration(readLegacyScanPreferences(storage({
      "wheel.ibkrAuditDepth": raw,
    })));
    assert.equal(migrated.scanDepth, 50, raw);
    assert.equal(migrated.depthKept, false, raw);
    assert.match(migrated.notice, /inutilisable/, raw);
  }

  const contradictory = describeScanDepthMigration(readLegacyScanPreferences(storage({
    "wheel.ibkrAuditDepth": "500",
    "wheel.strictWatchlistLimit": "401",
    "wheel.researchExpandedLimit": "1.5",
    "wheel.topYahooReturned": "0",
  })));
  assert.equal(contradictory.scanDepth, 50);
  assert.match(contradictory.notice, /500/);
  assert.match(contradictory.notice, /401/);
  const snapshot = buildLegacyPreferenceSnapshot(readLegacyScanPreferences(storage({
    "wheel.ibkrAuditDepth": "400",
    "wheel.strictWatchlistLimit": "150",
    "wheel.topYahooReturned": "80",
    "wheel.researchExpandedLimit": "300",
  })));
  assert.equal(snapshot.prefs.depthRaw, "400");
  assert.equal(snapshot.prefs.strictRaw, "150");
  assert.equal(snapshot.prefs.yahooRaw, "80");
  assert.equal(snapshot.prefs.researchRaw, "300");
  assert.equal(LEGACY_CONTROL_DEFAULTS.depth, 50);
  assert.match(kept400.notice, /Depth historique : 400/);
  assert.match(kept400.notice, /Scan Depth effectif actuel : 400/);
  assert.doesNotMatch(kept400.notice, /Scan Depth effectif : 400/);
  const moved = describeScanDepthMigration(readLegacyScanPreferences(storage({
    "wheel.ibkrAuditDepth": "400",
  })), { currentDepth: 120 });
  assert.match(moved.notice, /Depth historique : 400/);
  assert.match(moved.notice, /Scan Depth effectif actuel : 120/);
  assert.doesNotMatch(moved.notice, /Scan Depth effectif actuel : 400/);
  assert.equal(moved.fingerprint, kept400.fingerprint);
  const again = describeScanDepthMigration(readLegacyScanPreferences(storage({
    "wheel.ibkrAuditDepth": "400",
    "wheel.strictWatchlistLimit": "90",
  })), { currentDepth: 120 });
  assert.notEqual(again.fingerprint, kept400.fingerprint);
});

test("le démarrage distingue une installation neuve d'une migration historique", () => {
  const freshBoot = resolveScanDepthBoot(storage({}));
  assert.equal(freshBoot.scanDepth, 50);
  assert.equal(describeScanDepthMigration(freshBoot.migrationPrefs).notice, null);

  const freshSnapshot = buildLegacyPreferenceSnapshot({
    depthRaw: null, yahooRaw: null, strictRaw: null, researchRaw: null,
  });
  const reloaded = resolveScanDepthBoot(storage({
    "wheel.ibkrAuditDepth": "120",
    [LEGACY_PREFS_SNAPSHOT_KEY]: JSON.stringify(freshSnapshot),
  }));
  assert.equal(reloaded.historicalAbsent, true);
  assert.equal(reloaded.scanDepth, 120);
  assert.equal(describeScanDepthMigration(reloaded.migrationPrefs, { currentDepth: 120 }).notice, null);

  const migrated = resolveScanDepthBoot(storage({
    "wheel.ibkrAuditDepth": "20",
    "wheel.strictWatchlistLimit": "150",
    "wheel.researchExpandedLimit": "200",
    "wheel.topYahooReturned": "55",
    [LEGACY_PREFS_SNAPSHOT_KEY]: JSON.stringify(buildLegacyPreferenceSnapshot({
      depthRaw: "400",
      yahooRaw: null,
      strictRaw: null,
      researchRaw: null,
    })),
  }));
  assert.equal(migrated.scanDepth, 20);
  const notice = describeScanDepthMigration(migrated.migrationPrefs, { currentDepth: migrated.scanDepth });
  assert.match(notice.notice, /Depth historique : 400/);
  assert.match(notice.notice, /Scan Depth effectif actuel : 20/);
  assert.match(notice.notice, /historique/);
  assert.equal(migrated.live.depthRaw, "20");
  assert.equal(migrated.live.strictRaw, "150");

  const invalid = resolveScanDepthBoot(storage({
    "wheel.ibkrAuditDepth": "abc",
    [LEGACY_PREFS_SNAPSHOT_KEY]: JSON.stringify(buildLegacyPreferenceSnapshot({
      depthRaw: "abc", yahooRaw: "0", strictRaw: "401", researchRaw: "1.5",
    })),
  }));
  assert.equal(invalid.scanDepth, 50);
  assert.match(describeScanDepthMigration(invalid.migrationPrefs).notice, /inutilisable/);
});

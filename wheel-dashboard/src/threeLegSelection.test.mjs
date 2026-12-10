import assert from "node:assert/strict";
import test from "node:test";

import {
  BALANCED_LEG_SOURCES,
  BALANCED_NATIVE_REASON_CODES,
  MODE_GRADE_RANK,
  buildPortfolioCombos,
  getFinalDisplayRecommendation,
  resolveBalancedLegSelection,
} from "./capitalComboPortfolio.js";
import { describePrincipalAdmission, selectPrincipalThreeLeg, selectPrincipalThreeLegFromRow } from "./threeLegSelection.js";
import { buildPrincipalSessionEvaluator, CLOSED_MARKET_PARTIAL_INDICATIVE_WARNING, contractKey } from "./scanSessionIntegrity.js";
import { resolveBalancedCardViewModel, resolveDashboardModePresentation } from "./balancedModeUi.js";

const EXPIRATION = "2026-07-31";

function askForSpread(bid, spreadPct) {
  return (bid * (spreadPct + 200)) / (200 - spreadPct);
}

function makeLeg(strike, periodYieldPct, {
  spreadPct = 8,
  pop = 0.9,
  distancePct = -8,
  ticker = "TQQQ",
  dteDays = 3,
  withBook = true,
  bid = null,
  ask = null,
} = {}) {
  const leg = {
    ticker,
    symbol: ticker,
    expiration: EXPIRATION,
    right: "PUT",
    optionType: "PUT",
    strike,
    dteDays,
    distancePct,
    weeklyYield: periodYieldPct,
    popProfitEstimated: pop,
    volume: 500,
    openInterest: 1000,
    optionSymbol: `${ticker}-${strike}-P`,
    conId: Math.round(Number(strike) * 100),
    contractId: Math.round(Number(strike) * 1000),
    quoteTimestamp: "2026-07-14T15:00:00Z",
    marketDataType: "live",
    quoteSource: "IBKR",
    liquidity: { spreadPct },
    spreadPct,
  };
  if (withBook) {
    const bookBid = bid ?? (strike * periodYieldPct) / 100;
    leg.bid = bookBid;
    leg.ask = ask ?? askForSpread(bookBid, spreadPct);
    leg.mid = (leg.bid + leg.ask) / 2;
    leg.premiumUsed = bookBid;
  }
  return leg;
}

function makeCandidate({
  ticker = "TQQQ",
  price = 110,
  safeStrike = 90,
  aggressiveStrike = 100,
  safeYield = 0.6,
  aggressiveYield = 1.2,
  safeSpreadPct = 8,
  aggressiveSpreadPct = 18,
  dteDays = 3,
  chain = [],
  safePop = 0.9,
  aggressivePop = 0.9,
} = {}) {
  return {
    ticker,
    symbol: ticker,
    targetExpiration: EXPIRATION,
    dteDays,
    price,
    safeStrike: makeLeg(safeStrike, safeYield, {
      ticker,
      dteDays,
      spreadPct: safeSpreadPct,
      pop: safePop,
      withBook: true,
      optionSymbol: `${ticker}-SAFE`,
    }),
    aggressiveStrike: makeLeg(aggressiveStrike, aggressiveYield, {
      ticker,
      dteDays,
      spreadPct: aggressiveSpreadPct,
      pop: aggressivePop,
      distancePct: -8,
      withBook: true,
      optionSymbol: `${ticker}-AGG`,
    }),
    safeGrade: "A",
    aggressiveGrade: "B",
    optionsSource: "IBKR live",
    balancedPutChainAvailable: true,
    balancedPutCandidates: chain,
    hasEarningsBeforeExpiration: false,
    hasUpcomingEarningsBeforeExpiration: false,
    proFinalScore: 0.5,
    proExecutionScore: 0.8,
    proDistanceScore: 0.8,
  };
}

test("NVDA — Tous et BALANCED affichent le même contrat et ses propres rendement et spread", () => {
  const expiration = "2026-12-11";
  const nvdaLeg = (strike, bid, ask) => ({
    ...makeLeg(strike, 0, { ticker: "NVDA", bid, ask, dteDays: 2, pop: 0.96 }),
    expiration, distancePct: (strike / 132.21 - 1) * 100,
    quoteSource: "IBKR", volume: 800, openInterest: 1000,
  });
  const safeStrike = { ...nvdaLeg(117, 0.67, 0.70), weeklyYield: (0.67 / 117) * 100 };
  const aggressiveStrike = { ...nvdaLeg(123, 1.50, 1.70), weeklyYield: (1.50 / 123) * 100 };
  const balanced = nvdaLeg(120, 1.01, 1.02);
  delete balanced.weeklyYield;
  delete balanced.spreadPct;
  delete balanced.liquidity;
  const row = {
    ticker: "NVDA", symbol: "NVDA", price: 132.21, targetExpiration: expiration, dteDays: 2,
    safeStrike, aggressiveStrike, optionsSource: "IBKR live", balancedPutChainAvailable: true,
    weeklyReturn: safeStrike.weeklyYield, ibkrDirect: { putCandidates: [balanced] },
  };
  row.balancedCardViewModel = resolveBalancedCardViewModel({ candidate: row, usableCapital: 50_000 });
  const presentation = (modeFilter) => resolveDashboardModePresentation(row, { modeFilter });
  for (const modeFilter of ["all", "BALANCED"]) {
    const view = presentation(modeFilter);
    assert.equal(view.mode, "BALANCED");
    assert.equal(view.displayLeg.conId, balanced.conId);
    assert.equal(view.strike, 120);
    assert.equal(view.premium, 1.01);
    assert.equal(view.periodYieldPct.toFixed(2), "0.84");
    assert.equal(view.spreadPct.toFixed(1), "1.0");
    assert.equal(view.popPct, 96);
  }
  for (const [mode, conId, period] of [["SAFE", safeStrike.conId, "0.57"], ["AGGRESSIVE", aggressiveStrike.conId, "1.22"]]) {
    const view = presentation(mode);
    assert.equal(view.displayLeg.conId, conId);
    assert.equal(view.periodYieldPct.toFixed(2), period);
    const recommendedRow = { ...row, balancedCardViewModel: null, ibkrDirect: null,
      safeStrike: mode === "SAFE" ? safeStrike : null, aggressiveStrike: mode === "AGGRESSIVE" ? aggressiveStrike : null };
    const all = resolveDashboardModePresentation(recommendedRow);
    assert.equal(all.displayLeg.conId, conId);
    assert.equal(all.periodYieldPct.toFixed(2), period);
  }
});

function pickSignature(combos) {
  return Object.fromEntries(
    ["SAFE", "BALANCED", "AGGRESSIVE"].map((label) => [
      label,
      (combos.find((combo) => combo.label === label)?.picks ?? []).map(
        (pick) => `${pick.ticker}:${pick.strike}`,
      ),
    ]),
  );
}

test("MODE_GRADE_RANK des combinaisons reste le classement à deux jambes", () => {
  assert.equal(MODE_GRADE_RANK.AGGRESSIVE_A, 8);
  assert.equal(MODE_GRADE_RANK.AGGRESSIVE_B, 7);
  assert.equal(MODE_GRADE_RANK.SAFE_A, 6);
  assert.equal(MODE_GRADE_RANK.SAFE_B, 5);
});

test("SAFE A gagne contre AGGRESSIVE B malgré un rendement agressif plus haut", () => {
  const safeLeg = makeLeg(90, 0.6, { spreadPct: 8, pop: 0.9, distancePct: -8 });
  const aggressiveLeg = makeLeg(100, 1.8, { spreadPct: 18, pop: 0.96, distancePct: -12 });
  const principal = selectPrincipalThreeLeg({ safeLeg, aggressiveLeg });
  assert.equal(principal.finalDisplayMode, "SAFE");
  assert.equal(principal.finalDisplayGrade, "A");
  assert.equal(principal.topExecutableEligible, true);

  const comboFacing = getFinalDisplayRecommendation({
    safeStrike: safeLeg,
    aggressiveStrike: aggressiveLeg,
    safeGrade: "A",
    aggressiveGrade: "B",
  });
  assert.equal(comboFacing.finalDisplayMode, "AGGRESSIVE");
  assert.equal(comboFacing.finalDisplayGrade, "B");
});

test("BALANCED native A est la troisième jambe et ne compte qu'une fois", () => {
  const candidate = makeCandidate({
    ticker: "INTC",
    price: 110,
    safeStrike: 97.5,
    aggressiveStrike: 102,
    safeYield: 0.69,
    aggressiveYield: 1.51,
    safeSpreadPct: 8,
    aggressiveSpreadPct: 8.7,
    chain: [makeLeg(99, 0.9, { ticker: "INTC", dteDays: 3, spreadPct: 8, withBook: true })],
  });
  const engine = resolveBalancedLegSelection({ candidate });
  assert.equal(engine.source, BALANCED_LEG_SOURCES.NATIVE);
  const principal = selectPrincipalThreeLegFromRow(candidate);
  assert.equal(principal.legs.filter((leg) => leg.mode === "BALANCED").length, 1);
  assert.equal(principal.selectedLegSource, BALANCED_LEG_SOURCES.NATIVE);
  assert.equal(principal.finalDisplayMode, "BALANCED");
  assert.equal(principal.finalDisplayGrade, "A");
  assert.equal(principal.strike, 99);
  assert.equal(principal.topExecutableEligible, true);
  assert.equal(getFinalDisplayRecommendation(candidate).finalDisplayMode, "AGGRESSIVE");
});

test("un fallback SAFE ou AGGRESSIVE n'est pas une troisième jambe", () => {
  const candidate = makeCandidate({
    ticker: "SMCI",
    price: 28,
    safeStrike: 25.5,
    aggressiveStrike: 26,
    safeYield: 0.75,
    aggressiveYield: 1.08,
    safeSpreadPct: 8,
    aggressiveSpreadPct: 8,
    chain: [],
  });
  const engine = resolveBalancedLegSelection({ candidate });
  assert.equal(engine.source, BALANCED_LEG_SOURCES.FALLBACK_SAFE);
  const principal = selectPrincipalThreeLegFromRow(candidate);
  assert.equal(principal.legs.some((leg) => leg.mode === "BALANCED"), false);
  assert.equal(principal.finalDisplayMode, "AGGRESSIVE");
  assert.notEqual(principal.selectedLegSource, BALANCED_LEG_SOURCES.NATIVE);
  assert.equal(
    principal.exclusions.some(
      (item) => item.mode === "BALANCED" && item.reasonCode === BALANCED_NATIVE_REASON_CODES.FALLBACK_SAFE,
    ),
    true,
  );
});

test("le veto earnings 0 à 7 jours reste définitif même si le grade agressif prioritaire serait A", () => {
  const safeLeg = makeLeg(90, 0.6, { spreadPct: 8, pop: 0.9, distancePct: -10 });
  const aggressiveLeg = makeLeg(100, 1.2, { spreadPct: 12, pop: 0.92, distancePct: -8 });
  const withoutVeto = getFinalDisplayRecommendation({
    safeStrike: safeLeg,
    aggressiveStrike: aggressiveLeg,
    safeGrade: "A",
    aggressiveGrade: "A",
  });
  assert.equal(withoutVeto.finalDisplayMode, "AGGRESSIVE");
  assert.equal(withoutVeto.finalDisplayGrade, "A");

  for (const earningsDaysUntil of [0, 3, 7]) {
    const principal = selectPrincipalThreeLegFromRow({
      safeStrike: safeLeg,
      aggressiveStrike: aggressiveLeg,
      earningsDaysUntil,
      dteDays: 3,
    });
    assert.notEqual(principal.finalDisplayMode, "AGGRESSIVE", String(earningsDaysUntil));
    assert.equal(principal.finalDisplayMode, "SAFE");
    assert.equal(
      principal.exclusions.some((item) => item.mode === "AGGRESSIVE" && item.reasonCode === "earningsRisk"),
      true,
    );
    const comboFacing = getFinalDisplayRecommendation({
      safeStrike: safeLeg,
      aggressiveStrike: aggressiveLeg,
      safeGrade: "A",
      aggressiveGrade: "REJECT",
      recommendationDiagnostics: { earningsRisk: true },
    });
    assert.notEqual(comboFacing.finalDisplayMode, "AGGRESSIVE");
    assert.equal(comboFacing.finalDisplayGrade === "A" && comboFacing.finalDisplayMode === "AGGRESSIVE", false);
  }
});

test("earnings inconnus ne fabriquent pas un rejet", () => {
  const safeLeg = makeLeg(124, 0.63, { spreadPct: 21.71, pop: 0.909, distancePct: -7.5 });
  const aggressiveLeg = makeLeg(125, 0.82, { spreadPct: 7.55, pop: 0.891, distancePct: -6.7 });
  for (const earningsDaysUntil of [null, undefined, "", "  ", Number.NaN, "abc", 8, 30]) {
    const principal = selectPrincipalThreeLegFromRow({
      safeStrike: safeLeg,
      aggressiveStrike: aggressiveLeg,
      earningsDaysUntil,
      hasUpcomingEarningsBeforeExpiration: false,
      hasEarningsBeforeExpiration: false,
    });
    assert.equal(principal.finalDisplayMode, "AGGRESSIVE", String(earningsDaysUntil));
    assert.equal(principal.finalDisplayGrade, "A");
    assert.equal(
      principal.exclusions.some((item) => item.reasonCode === "earningsRisk"),
      false,
    );
  }
});

test("POP absente n'est pas exécutable et POP sous 85 ne entre pas dans Top", () => {
  const missingPop = selectPrincipalThreeLeg({
    safeLeg: makeLeg(90, 0.7, { spreadPct: 8, pop: null, distancePct: -8 }),
    aggressiveLeg: makeLeg(100, 0.4, { spreadPct: 40, pop: 0.9, distancePct: -8 }),
  });
  assert.equal(missingPop.executable, false);
  assert.equal(missingPop.topExecutableEligible, false);
  assert.equal(
    missingPop.exclusions.some((item) => item.reasonCode === "POP_UNKNOWN") ||
      missingPop.legs.some((leg) => leg.mode === "SAFE" && leg.executable === false),
    true,
  );

  const lowPop = selectPrincipalThreeLeg({
    safeLeg: makeLeg(90, 0.7, { spreadPct: 8, pop: 0.8, distancePct: -8 }),
    aggressiveLeg: null,
  });
  assert.equal(lowPop.finalDisplayMode, "SAFE");
  assert.equal(lowPop.finalDisplayGrade, "A");
  assert.equal(lowPop.executable, true);
  assert.equal(lowPop.topExecutableEligible, false);

  const enoughPop = selectPrincipalThreeLeg({
    safeLeg: makeLeg(90, 0.7, { spreadPct: 8, pop: 0.85, distancePct: -8 }),
    aggressiveLeg: null,
  });
  assert.equal(enoughPop.topExecutableEligible, true);
});

test("spreads 20, 20.01, 25, 30 et 35 respectent Top et le grade", () => {
  const at20 = selectPrincipalThreeLeg({
    safeLeg: makeLeg(90, 1.1, { spreadPct: 20, pop: 0.9, distancePct: -8 }),
    aggressiveLeg: null,
  });
  assert.equal(at20.finalDisplayGrade, "B");
  assert.equal(at20.topExecutableEligible, true);

  const above20 = selectPrincipalThreeLeg({
    safeLeg: makeLeg(90, 1.1, { spreadPct: 20.01, pop: 0.9, distancePct: -8 }),
    aggressiveLeg: null,
  });
  assert.equal(above20.topExecutableEligible, false);

  for (const spreadPct of [25, 30]) {
    const priority = selectPrincipalThreeLeg({
      safeLeg: makeLeg(90, 0.45, { spreadPct: 28, pop: 0.9, distancePct: -4 }),
      // Carnet exact aux frontières : pas de dépassement dû au générateur inverse.
      aggressiveLeg: makeLeg(100, 1.2, { spreadPct, pop: 0.9, distancePct: -8, bid: 200 - spreadPct, ask: 200 + spreadPct }),
    });
    assert.equal(priority.finalDisplayMode, "AGGRESSIVE", String(spreadPct));
    assert.equal(priority.finalDisplayGrade, "B");
    assert.equal(priority.executable, true);
    assert.equal(priority.topExecutableEligible, false);
  }

  const at35 = selectPrincipalThreeLeg({
    safeLeg: makeLeg(90, 0.45, { spreadPct: 35, pop: 0.9, distancePct: -8, bid: 165, ask: 235 }),
    aggressiveLeg: null,
  });
  assert.equal(at35.finalDisplayGrade, "WATCH");
  assert.equal(at35.selectionPool, "WATCH");
  assert.equal(at35.topExecutableEligible, false);
});

test("une jambe WATCH reste visible et hors Top exécutables", () => {
  const principal = selectPrincipalThreeLeg({
    safeLeg: makeLeg(90, 0.45, { spreadPct: 22, pop: 0.91, distancePct: -8 }),
    aggressiveLeg: makeLeg(100, 0.2, { spreadPct: 50, pop: 0.9, distancePct: -8 }),
  });
  assert.equal(principal.finalDisplayMode, "SAFE");
  assert.equal(principal.finalDisplayGrade, "WATCH");
  assert.equal(principal.topExecutableEligible, false);
  assert.equal(principal.selectionPool, "WATCH");
});

test("marché croisé et spread négatif ne gagnent jamais", () => {
  const crossed = makeLeg(100, 2, { spreadPct: 8, pop: 0.95, distancePct: -12, withBook: true, bid: 1.2, ask: 1 });
  const negative = makeLeg(100, 2, { spreadPct: -4, pop: 0.95, distancePct: -12, withBook: false });
  const safeLeg = makeLeg(90, 0.45, { spreadPct: 22, pop: 0.9, distancePct: -8 });
  for (const aggressiveLeg of [crossed, negative]) {
    const principal = selectPrincipalThreeLeg({ safeLeg, aggressiveLeg });
    assert.notEqual(principal.finalDisplayMode, "AGGRESSIVE");
    assert.equal(principal.selectedLeg, safeLeg);
  }
});

test("une native hors bande de rendement reste admissible", () => {
  const candidate = makeCandidate({
    ticker: "INTC",
    safeStrike: 90,
    aggressiveStrike: 100,
    safeYield: 0.52,
    aggressiveYield: 1.4,
    safeSpreadPct: 12,
    aggressiveSpreadPct: 12,
    chain: [makeLeg(95, 0.55, { ticker: "INTC", dteDays: 3, spreadPct: 8, withBook: true })],
  });
  const engine = resolveBalancedLegSelection({ candidate });
  assert.equal(engine.source, BALANCED_LEG_SOURCES.NATIVE);
  assert.equal(engine.selectedLeg.yieldBandStatus, "BELOW");
  const principal = selectPrincipalThreeLegFromRow(candidate);
  assert.equal(principal.finalDisplayMode, "BALANCED");
  assert.equal(principal.strike, 95);
  assert.equal(
    principal.exclusions.some((item) => item.mode === "BALANCED"),
    false,
  );
});

test("les combinaisons ne changent pas quand le choix principal est calculé", () => {
  const candidates = [
    makeCandidate({
      ticker: "SMCI",
      price: 28,
      safeStrike: 25.5,
      aggressiveStrike: 26,
      safeYield: 0.75,
      aggressiveYield: 1.08,
      safeSpreadPct: 8,
      aggressiveSpreadPct: 8,
      chain: [],
    }),
    makeCandidate({
      ticker: "INTC",
      price: 110,
      safeStrike: 97.5,
      aggressiveStrike: 102,
      safeYield: 0.69,
      aggressiveYield: 1.51,
      safeSpreadPct: 8,
      aggressiveSpreadPct: 8.7,
      chain: [makeLeg(99, 0.9, { ticker: "INTC", dteDays: 3, spreadPct: 8, withBook: true })],
    }),
    makeCandidate({
      ticker: "NFLX",
      price: 74,
      safeStrike: 66,
      aggressiveStrike: 68,
      safeYield: 0.65,
      aggressiveYield: 1.15,
      safeSpreadPct: 8,
      aggressiveSpreadPct: 2.5,
      chain: [],
    }),
  ];
  const before = structuredClone(candidates);
  const combosBefore = buildPortfolioCombos(candidates, 250000, 100, 10, new Set(), { optimizerV2: {} });
  for (const candidate of candidates) selectPrincipalThreeLegFromRow(candidate);
  assert.deepEqual(candidates, before);
  const combosAfter = buildPortfolioCombos(candidates, 250000, 100, 10, new Set(), { optimizerV2: {} });
  assert.deepEqual(pickSignature(combosAfter), pickSignature(combosBefore));
});

test("le veto earnings change seulement le ticker vetoé dans les combinaisons", () => {
  const base = [
    makeCandidate({
      ticker: "NFLX",
      price: 74,
      safeStrike: 66,
      aggressiveStrike: 68,
      safeYield: 0.65,
      aggressiveYield: 1.15,
      safeSpreadPct: 8,
      aggressiveSpreadPct: 2.5,
      chain: [],
    }),
    makeCandidate({
      ticker: "SMCI",
      price: 28,
      safeStrike: 25.5,
      aggressiveStrike: 26,
      safeYield: 0.75,
      aggressiveYield: 1.08,
      safeSpreadPct: 8,
      aggressiveSpreadPct: 8,
      chain: [],
    }),
  ];
  const plain = makeCandidate({ ticker: "PLAIN", aggressiveSpreadPct: 18, aggressiveYield: 1.2 });
  const veto = makeCandidate({ ticker: "VETO", aggressiveSpreadPct: 18, aggressiveYield: 1.2 });
  veto.recommendationDiagnostics = { earningsRisk: true };
  assert.equal(getFinalDisplayRecommendation(plain).finalDisplayMode, "AGGRESSIVE");
  assert.equal(getFinalDisplayRecommendation(veto).finalDisplayMode, "SAFE");

  const without = buildPortfolioCombos([...base, plain], 250000, 100, 10, new Set(), { optimizerV2: {} });
  const withVeto = buildPortfolioCombos([...base, veto], 250000, 100, 10, new Set(), { optimizerV2: {} });
  for (const label of ["SAFE", "BALANCED", "AGGRESSIVE"]) {
    const left = (without.find((combo) => combo.label === label)?.picks ?? [])
      .filter((pick) => pick.ticker !== "PLAIN")
      .map((pick) => `${pick.ticker}:${pick.strike}`);
    const right = (withVeto.find((combo) => combo.label === label)?.picks ?? [])
      .filter((pick) => pick.ticker !== "VETO")
      .map((pick) => `${pick.ticker}:${pick.strike}`);
    assert.deepEqual(right, left, `picks ${label} hors ticker vetoé`);
  }
  const vetoPicks = ["SAFE", "BALANCED", "AGGRESSIVE"].flatMap((label) =>
    (withVeto.find((combo) => combo.label === label)?.picks ?? [])
      .filter((pick) => pick.ticker === "VETO")
      .map((pick) => `${label}:${pick.strike}`),
  );
  assert.equal(vetoPicks.some((pick) => pick.startsWith("AGGRESSIVE:")), false);
});

test("D1 — quotes absentes ou invalides ne sont jamais exécutables", () => {
  const invalid = [undefined, null, 0, -1, NaN, Infinity, "", "  ", "abc", false, true];
  for (const side of ["bid", "ask"]) {
    for (const value of invalid) {
      const leg = makeLeg(90, 0.7, { withBook: true });
      leg[side] = value;
      const principal = selectPrincipalThreeLeg({ safeLeg: leg });
      assert.equal(principal.executable, false, side + "=" + String(value));
      assert.equal(principal.topExecutableEligible, false);
      assert.notEqual(principal.finalDisplayGrade, "A");
      assert.notEqual(principal.finalDisplayGrade, "B");
    }
  }
  const zero = selectPrincipalThreeLeg({ safeLeg: { ...makeLeg(90, 0.7), bid: 0, ask: 0 } });
  assert.equal(zero.executable, false);
  assert.equal(zero.topExecutableEligible, false);
});

test("D1 — spread inconnu conservé ; carnet valide prioritaire sur les métadonnées", () => {
  for (const spreadPct of [undefined, null, NaN, Infinity, "", "  ", "invalid", false, true, [], {}]) {
    const principal = selectPrincipalThreeLeg({ safeLeg: { strike: 90, weeklyYield: 0.7, popProfitEstimated: 0.9, spreadPct } });
    assert.equal(principal.spreadPct, null);
    assert.equal(principal.executable, false);
    assert.equal(principal.topExecutableEligible, false);
    assert.equal(principal.finalDisplayGrade, "WATCH");
    const validBook = selectPrincipalThreeLeg({ safeLeg: { strike: 90, weeklyYield: 0.7, popProfitEstimated: 0.9, spreadPct, bid: 1, ask: 1.1 } });
    assert.equal(validBook.executable, true);
    assert.equal(validBook.topExecutableEligible, true);
    assert.ok(validBook.spreadPct > 0 && validBook.spreadPct < 10);
  }
  const negative = selectPrincipalThreeLeg({ safeLeg: { strike: 90, weeklyYield: 0.7, popProfitEstimated: 0.9, spreadPct: -1 } });
  assert.equal(negative.executable, false);
  assert.equal(negative.topExecutableEligible, false);
});

test("D1 — frontières POP et spread avec de vrais carnets", () => {
  for (const [pop, expected] of [[0.849999, false], [0.85, true], [0.850001, true], [null, false]]) {
    const principal = selectPrincipalThreeLeg({ safeLeg: makeLeg(90, 0.7, { pop, bid: 9, ask: 11 }) });
    assert.equal(principal.spreadPct, 20);
    assert.equal(principal.topExecutableEligible, expected);
  }
  const over = selectPrincipalThreeLeg({ safeLeg: makeLeg(90, 0.7, { bid: 9, ask: 11.01 }) });
  assert.equal(over.topExecutableEligible, false);
});

test("D2 — veto natif avant classement, raison explicite et identité du fallback", () => {
  const candidate = makeCandidate({ safeStrike: 90, aggressiveStrike: 100, safeSpreadPct: 8, aggressiveSpreadPct: 18,
    chain: [makeLeg(95, 0.7, { spreadPct: 2, pop: 0.95 })] });
  assert.equal(selectPrincipalThreeLegFromRow(candidate).finalDisplayMode, "BALANCED");
  for (const reason of ["fixture_definitive_veto", true]) {
    const vetoed = selectPrincipalThreeLegFromRow({ ...candidate, recommendationDiagnostics: { definitiveRejections: { BALANCED: reason } } });
    assert.notEqual(vetoed.finalDisplayMode, "BALANCED");
    assert.equal(vetoed.exclusions.find(x => x.mode === "BALANCED").reasonCode, reason === true ? "definitiveRejection" : reason);
  }
  const fallback = selectPrincipalThreeLegFromRow({ ...candidate, balancedPutCandidates: [], recommendationDiagnostics: { definitiveRejections: { BALANCED: "fixture_definitive_veto" } } });
  assert.equal(fallback.legs.some(x => x.mode === "BALANCED"), false);
  assert.equal(fallback.finalDisplayMode, "SAFE");
  const explicit = selectPrincipalThreeLeg({ safeLeg: candidate.safeStrike, aggressiveLeg: candidate.aggressiveStrike,
    earningsRisk: true, definitiveRejections: { AGGRESSIVE: "original_reason" } });
  assert.equal(explicit.exclusions.find(x => x.mode === "AGGRESSIVE").reasonCode, "original_reason");
});

function nativeOf(leg) {
  return { source: BALANCED_LEG_SOURCES.NATIVE, selectedLeg: leg, reasonCode: "BALANCED_NATIVE_SELECTED" };
}

test("M2 — un AGGRESSIVE non admissible ne masque pas un SAFE admissible", () => {
  const safe = makeLeg(68, 0.6, { spreadPct: 3.92, pop: 0.918, distancePct: -8 });
  const aggressive = makeLeg(71, 1.2, { spreadPct: 1.98, pop: 0.822, distancePct: -6 });
  const both = selectPrincipalThreeLeg({ safeLeg: safe, aggressiveLeg: aggressive });
  assert.equal(both.finalDisplayMode, "SAFE");
  assert.equal(both.topExecutableEligible, true);
  assert.equal(both.strike, 68);
  assert.equal(both.selectedLeg, safe);
  assert.ok(both.popPct >= 85);
  assert.ok(both.spreadPct <= 20);
  const filtered = selectPrincipalThreeLeg({ safeLeg: safe, aggressiveLeg: aggressive, modeFilter: "AGGRESSIVE" });
  assert.equal(filtered.finalDisplayMode, "AGGRESSIVE");
  assert.equal(filtered.topExecutableEligible, false);
  assert.equal(filtered.strike, 71);
  assert.equal(filtered.selectedLeg, aggressive);
  assert.deepEqual(describePrincipalAdmission(filtered.admission).reasons, ["POP insuffisante"]);
});

test("M2 — BALANCED ou SAFE invalide laisse l'autre jambe admissible", () => {
  const safe = makeLeg(90, 0.7, { spreadPct: 8, pop: 0.92, distancePct: -8 });
  const balancedBad = makeLeg(92, 0.8, { spreadPct: 4, pop: 0.82, distancePct: -7 });
  const balancedGood = makeLeg(93, 0.85, { spreadPct: 5, pop: 0.91, distancePct: -7 });
  const safeBad = makeLeg(90, 0.7, { spreadPct: 8, pop: 0.8, distancePct: -8 });
  const fromSafe = selectPrincipalThreeLeg({ safeLeg: safe, balancedResolution: nativeOf(balancedBad) });
  assert.equal(fromSafe.finalDisplayMode, "SAFE");
  assert.equal(fromSafe.topExecutableEligible, true);
  assert.equal(fromSafe.strike, 90);
  const fromBalanced = selectPrincipalThreeLeg({ safeLeg: safeBad, balancedResolution: nativeOf(balancedGood) });
  assert.equal(fromBalanced.finalDisplayMode, "BALANCED");
  assert.equal(fromBalanced.topExecutableEligible, true);
  assert.equal(fromBalanced.strike, 93);
  assert.equal(fromBalanced.selectedLeg, balancedGood);
});

test("M2 — trois admissibles gardent l'ordre existant, trois non admissibles n'ont pas de Top", () => {
  const safe = makeLeg(90, 0.7, { spreadPct: 8, pop: 0.9, distancePct: -8 });
  const balanced = makeLeg(92, 0.8, { spreadPct: 4, pop: 0.91, distancePct: -8 });
  const aggressive = makeLeg(95, 1.1, { spreadPct: 6, pop: 0.9, distancePct: -8 });
  const best = selectPrincipalThreeLeg({ safeLeg: safe, aggressiveLeg: aggressive, balancedResolution: nativeOf(balanced) });
  assert.equal(best.finalDisplayMode, "BALANCED");
  assert.equal(best.strike, 92);
  assert.equal(best.topExecutableEligible, true);
  const tiedSafe = makeLeg(90, 0.7, { spreadPct: 8, pop: 0.9, distancePct: -8 });
  const tiedAgg = makeLeg(90, 0.7, { spreadPct: 8, pop: 0.9, distancePct: -8 });
  const tied = selectPrincipalThreeLeg({ safeLeg: tiedSafe, aggressiveLeg: tiedAgg });
  assert.equal(tied.finalDisplayMode, "SAFE");
  assert.equal(tied.topExecutableEligible, true);
  const none = selectPrincipalThreeLeg({
    safeLeg: makeLeg(90, 0.7, { spreadPct: 8, pop: 0.8 }),
    aggressiveLeg: makeLeg(95, 1.1, { spreadPct: 4, pop: 0.82 }),
    balancedResolution: nativeOf(makeLeg(92, 0.8, { spreadPct: 6, pop: 0.81 })),
  });
  assert.equal(none.topExecutableEligible, false);
  assert.equal(none.finalDisplayMode, "AGGRESSIVE");
  assert.equal(none.strike, 95);
  assert.deepEqual(describePrincipalAdmission(none.admission).reasons, [
    "Aucun contrat principal admissible",
    "POP insuffisante",
  ]);
});

test("M2 — veto individuel et veto sur toutes les jambes", () => {
  const safe = makeLeg(90, 0.7, { spreadPct: 8, pop: 0.9 });
  const aggressive = makeLeg(95, 1.2, { spreadPct: 4, pop: 0.92 });
  const individual = selectPrincipalThreeLeg({
    safeLeg: safe,
    aggressiveLeg: aggressive,
    definitiveRejections: { AGGRESSIVE: "fixture_veto" },
  });
  assert.equal(individual.finalDisplayMode, "SAFE");
  assert.equal(individual.topExecutableEligible, true);
  assert.equal(individual.exclusions.find((item) => item.mode === "AGGRESSIVE").reasonCode, "fixture_veto");
  const global = selectPrincipalThreeLeg({
    safeLeg: safe,
    aggressiveLeg: aggressive,
    balancedResolution: nativeOf(makeLeg(92, 0.8, { spreadPct: 5, pop: 0.9 })),
    definitiveRejections: { SAFE: "safe_veto", BALANCED: "balanced_veto", AGGRESSIVE: "agg_veto" },
  });
  assert.equal(global.topExecutableEligible, false);
  assert.ok(describePrincipalAdmission(global.admission).reasons.includes("Veto financier"));
});

test("M2 — filtre explicite, séance ouverte, séance fermée et scan indicatif", () => {
  const closedAt = Date.UTC(2026, 11, 12, 18, 0, 0);
  const openAt = Date.UTC(2026, 11, 9, 20, 0, 0);
  const safe = makeLeg(68, 0.6, { spreadPct: 4, pop: 0.918, distancePct: -8 });
  const aggressive = makeLeg(71, 1.1, { spreadPct: 2, pop: 0.891, distancePct: -6 });
  const contractFor = (leg, extra = {}) => ({
    conId: leg.conId,
    strike: leg.strike,
    bid: leg.bid,
    ask: leg.ask,
    premium: leg.premiumUsed,
    admissible: true,
    financiallyAdmissible: true,
    validUntilMs: openAt + 3_600_000,
    reasons: [],
    financialReasons: [],
    ...extra,
  });
  const baseValidation = {
    validated: true,
    financiallyEligible: true,
    validUntilMs: openAt + 3_600_000,
    provenance: { expiration: { value: "20261218" } },
    contracts: {
      SAFE: contractFor(safe),
      AGGRESSIVE: contractFor(aggressive, {
        admissible: false,
        financiallyAdmissible: false,
        reasons: ["ibkr_data_not_tradable", "contract_multiplier_mismatch"],
        financialReasons: ["contract_multiplier_mismatch"],
      }),
    },
    putCandidates: [],
  };
  const openRow = {
    safeStrike: safe,
    aggressiveStrike: aggressive,
    ibkrValidation: baseValidation,
    actionability: { actionable: true, indicative: false, atMs: openAt },
  };
  const open = selectPrincipalThreeLegFromRow(openRow, {
    evaluateSessionLeg: buildPrincipalSessionEvaluator(openRow),
  });
  assert.equal(open.finalDisplayMode, "SAFE");
  assert.equal(open.topExecutableEligible, true);
  assert.equal(open.strike, safe.strike);
  assert.equal(open.spreadPct, selectPrincipalThreeLeg({ safeLeg: safe }).spreadPct);
  const aggressiveOnly = selectPrincipalThreeLegFromRow(openRow, {
    modeFilter: "AGGRESSIVE",
    evaluateSessionLeg: buildPrincipalSessionEvaluator(openRow),
  });
  assert.equal(aggressiveOnly.finalDisplayMode, "AGGRESSIVE");
  assert.equal(aggressiveOnly.topExecutableEligible, false);
  assert.equal(aggressiveOnly.strike, aggressive.strike);
  assert.deepEqual(describePrincipalAdmission(aggressiveOnly.admission, openRow.actionability).reasons, [
    "contrat AGGRESSIVE non admissible : ibkr_data_not_tradable",
  ]);
  const closedRow = {
    ...openRow,
    actionability: { actionable: false, indicative: true, reason: "ibkr_data_not_tradable", atMs: closedAt },
  };
  const closed = selectPrincipalThreeLegFromRow(closedRow, {
    evaluateSessionLeg: buildPrincipalSessionEvaluator(closedRow),
  });
  assert.equal(closed.finalDisplayMode, "SAFE");
  assert.equal(closed.topExecutableEligible, true);
  const closedAggressive = selectPrincipalThreeLegFromRow(closedRow, {
    modeFilter: "AGGRESSIVE",
    evaluateSessionLeg: buildPrincipalSessionEvaluator(closedRow),
  });
  assert.equal(closedAggressive.topExecutableEligible, false);
  assert.deepEqual(describePrincipalAdmission(closedAggressive.admission, closedRow.actionability).reasons, [
    "contrat AGGRESSIVE non admissible : contract_multiplier_mismatch",
  ]);
  const blockedRow = {
    safeStrike: safe,
    actionability: { actionable: false, indicative: false, reason: "ibkr_failed", atMs: openAt },
  };
  const blocked = selectPrincipalThreeLegFromRow(blockedRow, {
    evaluateSessionLeg: buildPrincipalSessionEvaluator(blockedRow),
  });
  assert.equal(blocked.topExecutableEligible, false);
  assert.deepEqual(describePrincipalAdmission(blocked.admission, blockedRow.actionability).reasons, [
    "non validé IBKR : ibkr_failed",
  ]);
});

function assertSameContract(principal, presentation) {
  assert.equal(presentation.mode, "BALANCED");
  assert.equal(presentation.strike, principal.strike);
  assert.equal(presentation.grade, principal.finalDisplayGrade);
  assert.equal(presentation.premium, principal.selectedLeg.premiumUsed);
  assert.ok(Math.abs(presentation.spreadPct - principal.spreadPct) < 1e-6);
  assert.ok(Math.abs(presentation.popPct - principal.popPct) < 1e-6);
  assert.ok(Math.abs(presentation.periodYieldPct - principal.periodYieldPct) < 1e-6);
  assert.equal(presentation.legSource, principal.selectedLegSource);
}

test("M2 — filtre BALANCED juge le fallback SAFE affiché, sans remplacer la stratégie", () => {
  const candidate = makeCandidate({
    ticker: "SMCI",
    price: 28,
    safeStrike: 25.5,
    aggressiveStrike: 26,
    safeYield: 0.75,
    aggressiveYield: 1.08,
    safeSpreadPct: 8,
    aggressiveSpreadPct: 8,
    chain: [],
  });
  candidate.balancedCardViewModel = resolveBalancedCardViewModel({ candidate });
  const scan = selectPrincipalThreeLegFromRow(candidate);
  assert.equal(scan.finalDisplayMode, "AGGRESSIVE");
  assert.equal(scan.topExecutableEligible, true);
  assert.equal(
    scan.exclusions.some((item) => item.mode === "BALANCED" && item.reasonCode === BALANCED_NATIVE_REASON_CODES.FALLBACK_SAFE),
    true,
  );

  const balanced = selectPrincipalThreeLegFromRow(candidate, { modeFilter: "BALANCED" });
  const view = resolveDashboardModePresentation(candidate, { modeFilter: "BALANCED" });
  assert.equal(balanced.topExecutableEligible, true);
  assert.equal(balanced.finalDisplayMode, "SAFE");
  assert.equal(balanced.selectedLegSource, BALANCED_LEG_SOURCES.FALLBACK_SAFE);
  assert.equal(balanced.selectedLeg, candidate.safeStrike);
  assert.equal(balanced.strike, 25.5);
  assert.notEqual(balanced.strike, scan.strike);
  assert.equal(describePrincipalAdmission(balanced.admission), null);
  assertSameContract(balanced, view);

  const safe = selectPrincipalThreeLegFromRow(candidate, { modeFilter: "SAFE" });
  const aggressive = selectPrincipalThreeLegFromRow(candidate, { modeFilter: "AGGRESSIVE" });
  assert.equal(safe.topExecutableEligible, true);
  assert.equal(safe.strike, 25.5);
  assert.equal(aggressive.topExecutableEligible, true);
  assert.equal(aggressive.finalDisplayMode, "AGGRESSIVE");
  assert.equal(aggressive.strike, 26);
  assert.equal(selectPrincipalThreeLegFromRow(candidate).finalDisplayMode, "AGGRESSIVE");
});

test("M2 — BALANCED native admissible ou non, sans substitution par un fallback", () => {
  const admissible = makeCandidate({
    safeStrike: 90,
    aggressiveStrike: 100,
    safeYield: 0.6,
    aggressiveYield: 1.2,
    safeSpreadPct: 8,
    aggressiveSpreadPct: 8,
    safePop: 0.92,
    aggressivePop: 0.9,
    chain: [makeLeg(95, 0.8, { spreadPct: 4, pop: 0.91, distancePct: -7 })],
  });
  const nativeTop = selectPrincipalThreeLegFromRow(admissible, { modeFilter: "BALANCED" });
  assert.equal(nativeTop.finalDisplayMode, "BALANCED");
  assert.equal(nativeTop.selectedLegSource, BALANCED_LEG_SOURCES.NATIVE);
  assert.equal(nativeTop.topExecutableEligible, true);
  assert.equal(nativeTop.strike, 95);
  assert.equal(describePrincipalAdmission(nativeTop.admission), null);

  const rejectedNative = makeCandidate({
    safeStrike: 90,
    aggressiveStrike: 100,
    safeYield: 0.8,
    aggressiveYield: 1.2,
    safeSpreadPct: 4,
    aggressiveSpreadPct: 4,
    safePop: 0.92,
    aggressivePop: 0.9,
    chain: [makeLeg(95, 0.8, { spreadPct: 4, pop: 0.82, distancePct: -7 })],
  });
  const nativeWatch = selectPrincipalThreeLegFromRow(rejectedNative, { modeFilter: "BALANCED" });
  const safeStill = selectPrincipalThreeLegFromRow(rejectedNative, { modeFilter: "SAFE" });
  assert.equal(nativeWatch.finalDisplayMode, "BALANCED");
  assert.equal(nativeWatch.strike, 95);
  assert.equal(nativeWatch.topExecutableEligible, false);
  assert.equal(safeStill.topExecutableEligible, true);
  assert.equal(safeStill.strike, 90);
  assert.deepEqual(describePrincipalAdmission(nativeWatch.admission).reasons, ["POP insuffisante"]);
  assert.equal(describePrincipalAdmission(nativeWatch.admission).reasons.includes("Aucun contrat principal admissible"), false);
});

test("M2 — fallback non admissible garde le motif du contrat affiché", () => {
  const lowPop = makeCandidate({
    safeStrike: 68,
    aggressiveStrike: 71,
    safeYield: 0.8,
    aggressiveYield: 1.2,
    safeSpreadPct: 4,
    aggressiveSpreadPct: 4,
    safePop: 0.82,
    aggressivePop: 0.92,
    chain: [],
  });
  lowPop.balancedCardViewModel = resolveBalancedCardViewModel({ candidate: lowPop });
  const balanced = selectPrincipalThreeLegFromRow(lowPop, { modeFilter: "BALANCED" });
  const view = resolveDashboardModePresentation(lowPop, { modeFilter: "BALANCED" });
  assert.equal(view.legSource, BALANCED_LEG_SOURCES.FALLBACK_SAFE);
  assert.equal(balanced.finalDisplayMode, "SAFE");
  assert.equal(balanced.selectedLeg, lowPop.safeStrike);
  assert.equal(balanced.strike, 68);
  assert.equal(balanced.topExecutableEligible, false);
  assert.deepEqual(describePrincipalAdmission(balanced.admission).reasons, ["POP insuffisante"]);
  assertSameContract(balanced, view);
  const scan = selectPrincipalThreeLegFromRow(lowPop);
  assert.equal(scan.finalDisplayMode, "AGGRESSIVE");
  assert.equal(scan.topExecutableEligible, true);

  const aggressiveFallback = makeCandidate({
    safeStrike: 68,
    aggressiveStrike: 71,
    safeYield: 0.8,
    aggressiveYield: 1.1,
    safeSpreadPct: 25,
    aggressiveSpreadPct: 4,
    safePop: 0.92,
    aggressivePop: 0.82,
    chain: [],
  });
  const engine = resolveBalancedLegSelection({ candidate: aggressiveFallback });
  assert.equal(engine.source, BALANCED_LEG_SOURCES.FALLBACK_AGGRESSIVE);
  const aggressiveWatch = selectPrincipalThreeLegFromRow(aggressiveFallback, { modeFilter: "BALANCED" });
  assert.equal(aggressiveWatch.finalDisplayMode, "AGGRESSIVE");
  assert.equal(aggressiveWatch.selectedLegSource, BALANCED_LEG_SOURCES.FALLBACK_AGGRESSIVE);
  assert.equal(aggressiveWatch.strike, 71);
  assert.equal(aggressiveWatch.topExecutableEligible, false);
  assert.deepEqual(describePrincipalAdmission(aggressiveWatch.admission).reasons, ["POP insuffisante"]);

  const vetoed = selectPrincipalThreeLegFromRow(
    { ...aggressiveFallback, earningsDaysUntil: 2, hasEarningsBeforeExpiration: true },
    { modeFilter: "BALANCED" },
  );
  assert.equal(vetoed.finalDisplayMode, "AGGRESSIVE");
  assert.equal(vetoed.strike, 71);
  assert.equal(vetoed.topExecutableEligible, false);
  assert.deepEqual(describePrincipalAdmission(vetoed.admission).reasons, ["Veto financier"]);
});

test("M2 — fallback SAFE : séance ouverte, marché fermé, session partielle et contrat refusé", () => {
  const closedAt = Date.UTC(2026, 11, 12, 18, 0, 0);
  const openAt = Date.UTC(2026, 11, 9, 20, 0, 0);
  const safe = makeLeg(68, 0.8, { spreadPct: 4, pop: 0.9209, distancePct: -8 });
  const aggressive = makeLeg(71, 1.1, { spreadPct: 4, pop: 0.82, distancePct: -6 });
  const contractFor = (leg, extra = {}) => ({
    conId: leg.conId,
    strike: leg.strike,
    bid: leg.bid,
    ask: leg.ask,
    premium: leg.premiumUsed,
    admissible: true,
    financiallyAdmissible: true,
    validUntilMs: openAt + 3_600_000,
    reasons: [],
    financialReasons: [],
    ...extra,
  });
  const validation = {
    validated: true,
    financiallyEligible: true,
    validUntilMs: openAt + 3_600_000,
    provenance: { expiration: { value: "20261218" } },
    contracts: { SAFE: contractFor(safe), AGGRESSIVE: contractFor(aggressive) },
    putCandidates: [],
  };
  const openRow = {
    safeStrike: safe,
    aggressiveStrike: aggressive,
    ibkrValidation: validation,
    actionability: { actionable: true, indicative: false, atMs: openAt },
    balancedCardViewModel: { available: true, source: BALANCED_LEG_SOURCES.FALLBACK_SAFE, strike: safe.strike, conId: safe.conId },
  };
  const judge = (row) => selectPrincipalThreeLegFromRow(row, {
    modeFilter: "BALANCED",
    evaluateSessionLeg: buildPrincipalSessionEvaluator(row),
  });
  const open = judge(openRow);
  assert.equal(open.topExecutableEligible, true);
  assert.equal(open.finalDisplayMode, "SAFE");
  assert.equal(open.selectedLeg, safe);
  assert.equal(contractKey(open.selectedLeg), contractKey(validation.contracts.SAFE));
  assert.equal(open.selectedLeg.bid, validation.contracts.SAFE.bid);
  assert.equal(open.selectedLeg.ask, validation.contracts.SAFE.ask);
  assert.equal(open.selectedLeg.premiumUsed, validation.contracts.SAFE.premium);
  assert.equal(open.strike, 68);

  const closedRow = {
    ...openRow,
    actionability: { actionable: false, indicative: true, reason: "ibkr_data_not_tradable", atMs: closedAt },
  };
  const closed = judge(closedRow);
  assert.equal(closed.topExecutableEligible, true);
  assert.equal(closed.selectedLeg, safe);
  assert.equal(contractKey(closed.selectedLeg), contractKey(validation.contracts.SAFE));

  const partialRow = {
    ...openRow,
    actionability: {
      actionable: false,
      indicative: true,
      reason: "ibkr_symbol_timeouts",
      indicativeWarning: CLOSED_MARKET_PARTIAL_INDICATIVE_WARNING,
      atMs: closedAt,
    },
  };
  const partial = judge(partialRow);
  assert.equal(partial.topExecutableEligible, true);
  assert.equal(partial.selectedLeg, safe);
  assert.equal(partial.admission.code, null);
  assert.equal(contractKey(partial.selectedLeg), contractKey(validation.contracts.SAFE));

  const blockedRow = {
    ...openRow,
    actionability: { actionable: false, indicative: false, reason: "session_incomplete:ibkr_symbol_timeouts", atMs: closedAt },
  };
  const blocked = judge(blockedRow);
  assert.equal(blocked.topExecutableEligible, false);
  assert.equal(blocked.strike, 68);
  assert.deepEqual(describePrincipalAdmission(blocked.admission, blockedRow.actionability).reasons, [
    "non validé IBKR : session_incomplete:ibkr_symbol_timeouts",
  ]);

  const rejected = {
    ...validation,
    contracts: {
      ...validation.contracts,
      SAFE: contractFor(safe, {
        admissible: false,
        financiallyAdmissible: false,
        reasons: ["contract_multiplier_mismatch"],
        financialReasons: ["contract_multiplier_mismatch"],
      }),
    },
  };
  const rejectedRow = { ...openRow, ibkrValidation: rejected };
  const invalid = judge(rejectedRow);
  assert.equal(invalid.topExecutableEligible, false);
  assert.equal(invalid.finalDisplayMode, "SAFE");
  assert.equal(invalid.selectedLeg, safe);
  assert.equal(contractKey(invalid.selectedLeg), contractKey(rejected.contracts.SAFE));
  assert.deepEqual(describePrincipalAdmission(invalid.admission, rejectedRow.actionability).reasons, [
    "contrat SAFE non admissible : contract_multiplier_mismatch",
  ]);
  assert.equal(
    describePrincipalAdmission(invalid.admission).reasons.includes("Aucun contrat principal admissible"),
    false,
  );
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { selectPrincipalThreeLegFromRow } from './threeLegSelection.js';
import { enrichCandidateRowForDisplay, resolveBalancedCardViewModel } from './balancedModeUi.js';
import { buildPortfolioCombos, getFinalDisplayRecommendation } from './capitalComboPortfolio.js';

// Contre-exemples D1/D2/D3 et cohorte déterministe de l'audit R1 réutilisés.
// Bundle en mémoire : les mappings et composants JSX réels restent inchangés pour le test.
const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { buildSync } = require('esbuild');
const directory = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(directory, 'dashboard.jsx');
const bundled = buildSync({
  stdin: { contents: fs.readFileSync(source, 'utf8') + '\nexport { computeModeRecommendation, toDashboardCandidate_V12, buildIbkrRetainedViewModel, mergeIbkrIntoDashboardCandidate, getCreamQualityBucket, FaceplateStrikeOpportunities };', resolveDir: directory, sourcefile: source, loader: 'jsx' },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  define: { 'import.meta.env.DEV': 'false' }, logLevel: 'silent',
});
const module = { exports: {} };
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, module, module.exports);
const ui = module.exports;
const expiration = '2026-11-20';
function leg(strike, weeklyYield = .6, spreadPct = 8, pop = .9, ticker = 'TQQQ') {
  const bid = strike * weeklyYield / 100, ask = bid * (200 + spreadPct) / (200 - spreadPct);
  return { ticker, symbol: ticker, strike, weeklyYield, spreadPct, liquidity: { spreadPct },
    bid, ask, mid: (bid + ask) / 2, premiumUsed: bid, popProfitEstimated: pop, distancePct: -8,
    expiration, dteDays: 3, right: 'PUT', optionType: 'PUT', optionSymbol: `${ticker}-${strike}-P`,
    conId: strike * 100, volume: 1000, openInterest: 2000, quoteSource: 'IBKR', marketDataType: 'live' };
}
function candidate(ticker = 'TQQQ', index = 0, run = 0) {
  return { ticker, symbol: ticker, price: 110, currentPrice: 110, lowerBound: 100,
    expectedMoveLow: 100, targetExpiration: expiration, expiration, dteDays: 3,
    safeStrike: leg(90 + index, .5 + ((index + run) % 8) * .05, 4 + ((index + run) % 5) * 2, .9, ticker),
    aggressiveStrike: leg(100 + index, .9 + ((index + run) % 9) * .08, 8 + ((index + run) % 8) * 2, .9, ticker),
    safeGrade: 'A', aggressiveGrade: 'B', optionsSource: 'IBKR live',
    balancedPutChainAvailable: true, balancedPutCandidates: [],
    earningsDaysUntil: null, hasUpcomingEarningsBeforeExpiration: false, hasEarningsBeforeExpiration: false,
    proFinalScore: .5, proExecutionScore: .8, proDistanceScore: .8 };
}
function raw(diagnostics = {}) {
  return { symbol: 'TQQQ', ticker: 'TQQQ', currentPrice: 110, price: 110, lowerBound: 100,
    expectedMoveLow: 100, targetExpiration: expiration, expiration, dteDays: 3,
    earningsDaysUntil: null, hasEarningsBeforeExpiration: false, hasUpcomingEarningsBeforeExpiration: false,
    safeStrike: { strike: 90, bid: .3, ask: .35, premium: .3, premiumYield: .003, spreadPct: .25, weeklyYield: .003, popProfitEstimated: .9, liquidity: { spreadPct: 25 } },
    aggressiveStrike: { strike: 94, bid: 1.2, ask: 1.3, premium: 1.2, premiumYield: .012, spreadPct: .08, weeklyYield: .012, popProfitEstimated: .92, liquidity: { spreadPct: 8 } },
    recommendationDiagnostics: diagnostics };
}
const mappings = {
  yahoo: (input) => ui.toDashboardCandidate_V12(input, 0, expiration),
  retained: (input) => ui.buildIbkrRetainedViewModel(input),
  merged: (input) => ui.mergeIbkrIntoDashboardCandidate(input, { ...input }, 0, expiration),
};

function render(row) {
  const prepared = { ...row, balancedCardViewModel: resolveBalancedCardViewModel({ candidate: row }) };
  const enriched = enrichCandidateRowForDisplay(prepared);
  const html = renderToStaticMarkup(React.createElement(ui.FaceplateStrikeOpportunities, { item: enriched }));
  return { html, row: enriched, rings: [...html.matchAll(/ring-2 ring-(emerald|amber)-300/g)].map((match) => match[1]) };
}

test('D1 indépendant — aucun Top ni anneau A/B avec spread inconnu ou carnet invalide', () => {
  for (const spread of [null, undefined, NaN, Infinity, -1]) {
    for (const book of [{}, { bid: 0, ask: 0 }, { bid: 1, ask: .9 }, { bid: false, ask: 1 }, { bid: 1, ask: NaN }]) {
      const safe = { ...leg(90), bid: undefined, ask: undefined, ...book, spreadPct: spread, liquidity: { spreadPct: spread } };
      const row = { ticker: 'TQQQ', safeStrike: safe, aggressiveStrike: null };
      const principal = selectPrincipalThreeLegFromRow(row);
      assert.equal(principal.executable, false);
      assert.equal(principal.topExecutableEligible, false);
      assert.notEqual(ui.getCreamQualityBucket(row).bucket, 'topExecutable');
      assert.ok(!render(row).rings.includes('emerald'));
    }
  }
  const valid = { ticker: 'TQQQ', safeStrike: { ...leg(90), spreadPct: null, liquidity: { spreadPct: null } } };
  assert.equal(selectPrincipalThreeLegFromRow(valid).topExecutableEligible, true);
  assert.equal(ui.getCreamQualityBucket(valid).bucket, 'topExecutable');
});

test('D2 indépendant — BALANCED native réelle, veto définitif et fallback de véritable identité', () => {
  const row = { ...candidate(), safeStrike: leg(90, .6, 8), aggressiveStrike: leg(94, 1.2, 18), balancedPutCandidates: [leg(92, .7, 2, .95)] };
  const open = selectPrincipalThreeLegFromRow(row);
  assert.equal(open.finalDisplayMode, 'BALANCED');
  assert.equal(open.selectedLegSource, 'BALANCED_NATIVE');
  assert.equal(open.strike, 92);
  assert.deepEqual(render(row).rings, ['emerald']);
  for (const reason of ['native_safety_veto', true]) {
    const blocked = { ...row, recommendationDiagnostics: { definitiveRejections: { BALANCED: reason } } };
    const principal = selectPrincipalThreeLegFromRow(blocked);
    assert.notEqual(principal.finalDisplayMode, 'BALANCED');
    assert.ok(principal.exclusions.some((x) => x.mode === 'BALANCED' && x.reasonCode === (reason === true ? 'definitiveRejection' : reason)));
    assert.equal(principal.selectedLegSource, principal.finalDisplayMode);
    assert.equal(principal.strike, 90);
    assert.deepEqual(render(blocked).rings, ['emerald']);
  }
  const noNative = selectPrincipalThreeLegFromRow({ ...row, balancedPutCandidates: [] });
  assert.equal(noNative.finalDisplayMode, 'SAFE');
  assert.equal(noNative.selectedLegSource, 'SAFE');
});

test('D3 indépendant — les trois mappings conservent vetos et raisons, jusqu’au rendu', () => {
  for (const [name, map] of Object.entries(mappings)) {
    for (const diagnostics of [{ earningsRisk: true }, { definitiveRejections: { AGGRESSIVE: 'earningsRisk' } },
      { definitiveRejections: { AGGRESSIVE: 'non_earnings_safety_veto' } },
      { definitiveRejections: { SAFE: 'safe_safety_veto', AGGRESSIVE: 'aggressive_safety_veto' } }]) {
      const input = raw(diagnostics), before = structuredClone(input), mapped = map(input);
      assert.ok(mapped, name);
      assert.deepEqual(input, before, name + ' input unchanged');
      const principal = selectPrincipalThreeLegFromRow(mapped);
      assert.notEqual(principal.finalDisplayMode, 'AGGRESSIVE', name);
      if (diagnostics.definitiveRejections?.SAFE) assert.equal(principal.finalDisplayMode, 'REJECT', name);
      for (const [mode, reason] of Object.entries(diagnostics.definitiveRejections ?? {})) {
        assert.equal(mapped.recommendationDiagnostics.definitiveRejections[mode], reason, name);
        assert.ok(principal.exclusions.some((x) => x.mode === mode && x.reasonCode === reason), name);
      }
      assert.notEqual(ui.getCreamQualityBucket(mapped).bucket, 'topExecutable', name);
      assert.ok(!render(mapped).rings.includes('emerald'), name);
    }
  }
});

test('D3 — fusion Yahoo ET IBKR, y compris raisons concurrentes et flags IBKR seuls', () => {
  const pairs = [
    [raw({ definitiveRejections: { AGGRESSIVE: 'yahoo_veto' } }), raw({})],
    [raw({}), raw({ definitiveRejections: { AGGRESSIVE: 'ibkr_veto' } })],
    [raw({ definitiveRejections: { AGGRESSIVE: 'first_reason' } }), raw({ definitiveRejections: { SAFE: 'safe_reason', AGGRESSIVE: 'second_reason' } })],
    [raw({}), { ...raw({}), hasEarningsBeforeExpiration: true }],
  ];
  for (const [yahoo, ibkr] of pairs) {
    const mapped = ui.mergeIbkrIntoDashboardCandidate(yahoo, ibkr, 0, expiration);
    assert.notEqual(selectPrincipalThreeLegFromRow(mapped).finalDisplayMode, 'AGGRESSIVE');
    for (const reason of Object.values(yahoo.recommendationDiagnostics.definitiveRejections ?? {}).concat(Object.values(ibkr.recommendationDiagnostics.definitiveRejections ?? {}))) {
      assert.ok(JSON.stringify(mapped.recommendationDiagnostics).includes(reason));
    }
  }
});

test('Earnings Null Guard R1 — 0/3/7, 8/30, null et inconnu traversent chaque mapping', () => {
  for (const [name, map] of Object.entries(mappings)) {
    for (const days of [0, 3, 7, 8, 30, null, undefined, 'inconnue']) {
      const mapped = map({ ...raw(), earningsDaysUntil: days });
      const risk = typeof days === 'number' && days <= 7;
      assert.equal(mapped.recommendationDiagnostics.earningsRisk, risk, name + ':' + days);
      assert.equal(selectPrincipalThreeLegFromRow(mapped).finalDisplayMode === 'AGGRESSIVE', !risk, name + ':' + days);
    }
    for (const flag of ['hasEarningsBeforeExpiration', 'hasUpcomingEarningsBeforeExpiration']) {
      const mapped = map({ ...raw(), earningsDaysUntil: 30, [flag]: true });
      assert.equal(mapped.recommendationDiagnostics.earningsRisk, true, name);
      assert.notEqual(selectPrincipalThreeLegFromRow(mapped).finalDisplayMode, 'AGGRESSIVE', name);
    }
  }
});

test('anneaux réellement rendus — SAFE/AGGRESSIVE A/B et WATCH sur la jambe choisie', () => {
  for (const [safe, aggressive, mode, color] of [
    [leg(90, .6, 8), leg(94, 1.2, 18), 'SAFE', 'emerald'],
    [leg(90, .3, 25), leg(94, 1.2, 12), 'AGGRESSIVE', 'emerald'],
    [leg(90, .6, 25), null, 'SAFE', 'amber'],
  ]) {
    const row = { ...candidate(), safeStrike: safe, aggressiveStrike: aggressive };
    assert.equal(selectPrincipalThreeLegFromRow(row).finalDisplayMode, mode);
    assert.deepEqual(render(row).rings, [color]);
  }
});

test('combinaisons — 24 cohortes déterministes, classement et montants inchangés après projection', () => {
  const symbols = ['TQQQ', 'SOFI', 'INTC', 'NFLX', 'SMCI', 'ORCL', 'AAPL', 'MSFT', 'HOOD', 'AMD'];
  for (let run = 0; run < 24; run++) {
    const rows = symbols.map((ticker, i) => candidate(ticker, i, run));
    if (run % 2) rows.reverse();
    const before = structuredClone(rows), capital = [25500, 50000, 250000][run % 3], positions = [3, 5, 10][run % 3];
    const original = buildPortfolioCombos(rows, capital, 100, positions, new Set(), { optimizerV2: {} });
    for (const row of rows) {
      selectPrincipalThreeLegFromRow(row);
      render(row);
      ui.computeModeRecommendation({ safeStrike: row.safeStrike, aggressiveStrike: row.aggressiveStrike, spot: row.price, lowerBound: 100, candidate: row });
    }
    assert.deepEqual(rows, before);
    assert.deepEqual(buildPortfolioCombos(rows, capital, 100, positions, new Set(), { optimizerV2: {} }), original);
  }
  const veto = { ...candidate(), recommendationDiagnostics: { earningsRisk: true } };
  assert.notEqual(getFinalDisplayRecommendation(veto).finalDisplayMode, 'AGGRESSIVE');
});


test('D1 — les trois mappings ne réadmettent aucun carnet invalide', () => {
  for (const [name, map] of Object.entries(mappings)) {
    const positive = map(raw());
    assert.equal(positive.finalDisplayMode, 'AGGRESSIVE', name + ' positive mode');
    assert.ok(['A', 'B'].includes(positive.finalDisplayGrade), name + ' positive grade');
    for (const book of [{ bid: undefined, ask: undefined }, { bid: 0, ask: 0 },
      { bid: 1.2, ask: 1.1 }, { bid: false, ask: 1.3 }, { bid: true, ask: 1.3 },
      { bid: '', ask: 1.3 }, { bid: 1.2, ask: NaN }, { bid: -1, ask: 1.3 }]) {
      const input = raw();
      input.safeStrike = { ...input.safeStrike, ...book };
      input.aggressiveStrike = { ...input.aggressiveStrike, ...book };
      const mapped = map(input);
      assert.ok(!['A', 'B'].includes(mapped.finalDisplayGrade), name + ':' + String(book.bid));
      const principal = selectPrincipalThreeLegFromRow(mapped);
      assert.equal(principal.executable, false, name);
      assert.equal(principal.topExecutableEligible, false, name);
      assert.notEqual(ui.getCreamQualityBucket(mapped).bucket, 'topExecutable', name);
    }
  }
});

test('Top affiché — frontières POP 85 % / spread 20 %, WATCH et POP inconnue', () => {
  for (const [pop, ask, expected] of [[.849999, 11, false], [.85, 11, true],
    [.850001, 11, true], [.9, 11.00001, false], [null, 11, false]]) {
    const safeStrike = { ...leg(90, .7, 20, pop), bid: 9, ask };
    const row = { ticker: 'TQQQ', safeStrike, aggressiveStrike: null };
    assert.equal(selectPrincipalThreeLegFromRow(row).topExecutableEligible, expected);
    assert.equal(ui.getCreamQualityBucket(row).bucket === 'topExecutable', expected);
  }
  const watch = { ticker: 'TQQQ', safeStrike: leg(90, .6, 25), aggressiveStrike: null };
  assert.equal(selectPrincipalThreeLegFromRow(watch).finalDisplayGrade, 'WATCH');
  assert.notEqual(ui.getCreamQualityBucket(watch).bucket, 'topExecutable');
});

test('D2/D3 — la native et ses rejets traversent les trois calculs réels de mapping', () => {
  for (const [name, map] of Object.entries(mappings)) {
    const input = raw();
    input.safeStrike = { ...input.safeStrike, weeklyYield: .006, premiumYield: .006, bid: .54, ask: .585 };
    input.aggressiveStrike = { ...input.aggressiveStrike, bid: 1.128, ask: 1.35 };
    input.optionsSource = 'IBKR live';
    input.balancedPutChainAvailable = true;
    input.balancedPutCandidates = [leg(92, .7, 2, .95)];
    const open = map(input);
    assert.equal(open.finalDisplayMode, 'BALANCED', name);
    for (const reason of ['native_safety_veto', true]) {
      const blocked = map({ ...input, recommendationDiagnostics: { definitiveRejections: { BALANCED: reason } } });
      assert.notEqual(blocked.finalDisplayMode, 'BALANCED', name);
      assert.equal(blocked.recommendationDiagnostics.definitiveRejections.BALANCED, reason, name);
      const principal = blocked.principalSelection ?? blocked.recommendationDiagnostics.principalSelection;
      assert.ok(principal.exclusions.some((x) => x.mode === 'BALANCED' && x.reasonCode === (reason === true ? 'definitiveRejection' : reason)), name);
    }
  }
});

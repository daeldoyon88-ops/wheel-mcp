import assert from "node:assert/strict";
import test from "node:test";
import {
  describePrincipalAdmission,
  formatNoAdmissiblePrimaryRefusal,
  selectPrincipalThreeLegFromRow,
} from "./threeLegSelection.js";
import { buildPrincipalSessionEvaluator } from "./scanSessionIntegrity.js";
import { buildPortfolioCombos } from "./capitalComboPortfolio.js";
import {
  bindBalancedComboAdmission,
  compareContractIdentities,
  describeBalancedComboAdmission,
  identitiesEqual,
  quoteRegimeLabel,
  readComboEngineFact,
  readStoredContractIdentity,
} from "./b9AdmissionDisplay.js";

function contract(reasons, financialReasons = reasons, extra = {}) {
  return {
    admissible: reasons.length === 0,
    financiallyAdmissible: financialReasons.length === 0,
    reasons,
    financialReasons,
    ...extra,
  };
}

test("B9.2 — le motif principal affiche le sous-motif observé de chaque contrat", () => {
  const validation = {
    contracts: {
      SAFE: contract(["quote_live_unconfirmed", "quote_bid_event_unproven"]),
      AGGRESSIVE: contract(["quote_delayed"]),
    },
  };
  const text = formatNoAdmissiblePrimaryRefusal(validation, { indicative: false, financialMotifs: false });
  assert.equal(
    text,
    "Aucun contrat principal admissible — SAFE : cotation live non confirmée — AGRESSIF : cotation différée",
  );
  const row = {
    safeStrike: { strike: 13, bid: 0.09, ask: 0.1, premiumUsed: 0.09, weeklyYield: 0.69, spreadPct: 10.5, popProfitEstimated: 0.947, distancePct: -3.7, conId: 7 },
    aggressiveStrike: { strike: 13.5, bid: 0.12, ask: 0.14, premiumUsed: 0.12, weeklyYield: 0.8, spreadPct: 15, popProfitEstimated: 0.9, distancePct: -2, conId: 8 },
    ibkrValidation: validation,
    actionability: { actionable: false, indicative: false, reason: "no_admissible_primary_contract" },
  };
  const principal = selectPrincipalThreeLegFromRow(row, {
    evaluateSessionLeg: buildPrincipalSessionEvaluator(row),
  });
  const described = describePrincipalAdmission(principal.admission, row.actionability, validation);
  assert.equal(described.reasons[0], text);
  assert.equal(described.reasons.includes("non validé IBKR : no_admissible_primary_contract"), false);
});

test("B9.2 — hors séance, le sous-motif vient des motifs financiers", () => {
  const validation = {
    contracts: {
      SAFE: contract(["quote_live_unconfirmed"], ["bid_invalid"]),
      AGGRESSIVE: contract(["quote_delayed"], []),
    },
  };
  const text = formatNoAdmissiblePrimaryRefusal(validation, { indicative: false, financialMotifs: true });
  assert.equal(text, "Aucun contrat principal admissible — SAFE : bid absent ou invalide");
});

test("B9.2 — un motif de session reste tel quel", () => {
  const described = describePrincipalAdmission(
    { code: "SESSION_VALIDATION_INSUFFICIENT", mode: "SAFE", detail: "ibkr_failed", noneAdmissible: true, consideredCount: 1 },
    { actionable: false, indicative: false, reason: "ibkr_failed" },
    { contracts: { SAFE: contract(["quote_live_unconfirmed"]), AGGRESSIVE: contract(["quote_delayed"]) } },
  );
  assert.deepEqual(described.reasons, ["non validé IBKR : ibkr_failed"]);
});

test("B9.2 — deux refus de contrat différents restent distingués sans changer le choix", () => {
  const validation = {
    validated: true,
    financiallyEligible: true,
    validUntilMs: Date.now() + 60_000,
    contracts: {
      SAFE: contract(["quote_live_unconfirmed"]),
      AGGRESSIVE: contract(["book_crossed"]),
    },
    putCandidates: [],
    provenance: { expiration: { value: "20261211" } },
  };
  const row = {
    safeStrike: { strike: 13, bid: 0.09, ask: 0.1, premiumUsed: 0.09, weeklyYield: 0.8, spreadPct: 10, popProfitEstimated: 0.95, distancePct: -4, conId: 7 },
    aggressiveStrike: { strike: 14, bid: 0.2, ask: 0.1, premiumUsed: 0.2, weeklyYield: 1.2, spreadPct: 8, popProfitEstimated: 0.9, distancePct: -2, conId: 8 },
    ibkrValidation: validation,
    actionability: { actionable: true, indicative: false, atMs: Date.now() },
  };
  const principal = selectPrincipalThreeLegFromRow(row, {
    evaluateSessionLeg: buildPrincipalSessionEvaluator(row),
  });
  assert.equal(principal.topExecutableEligible, false);
  const described = describePrincipalAdmission(principal.admission, row.actionability, validation);
  assert.equal(described.reasons.filter((reason) => reason.includes("quote_live_unconfirmed") || reason.includes("book_crossed")).length, 2);
});

test("B9.3 — un contrat non validé n'est pas présenté comme refusé par l'optimiseur", () => {
  const admission = describeBalancedComboAdmission({
    viewModel: { available: true, primaryReason: "FALLBACK_SAFE" },
    actionability: { actionable: false, indicative: false, reason: "no_admissible_primary_contract" },
    inEngine: false,
    engineFact: { diagnosticsPresent: true, selected: false, inScoredPool: false, optimizerReason: null, prePoolBlocker: null },
  });
  assert.equal(admission.locallyInteresting, true);
  assert.equal(admission.executionLabel, "non établie");
  assert.equal(admission.sessionValidated, false);
  assert.equal(admission.poolLabel, "non");
  assert.equal(admission.optimizerLabel, "non évalué");
  assert.equal(admission.motif, "no_admissible_primary_contract");
  assert.equal(JSON.stringify(admission).includes("GREEDY_NOT_SELECTED"), false);
});

function establishedContract(overrides = {}) {
  return {
    established: true,
    missing: [],
    symbol: "AAPL",
    expiration: "20261218",
    right: "P",
    strike: 70,
    conId: "c:700012",
    conIdNumber: 700012,
    tradingClass: "AAPL",
    multiplier: "100",
    sessionId: "sess-1",
    quoteType: "live",
    admissible: true,
    financiallyAdmissible: true,
    reasons: [],
    financialReasons: [],
    ...overrides,
  };
}

function matched(contract = establishedContract()) {
  return { relation: "match", displayed: contract, evaluated: contract };
}

test("B9.3 — un contrat réellement transmis et non retenu garde le motif du moteur", () => {
  const combos = [{
    label: "BALANCED",
    picks: [{ ticker: "AAPL", strike: 71, conId: 700002 }],
    capDiagnosticsV2: {
      scoredPoolTickers: ["AAPL", "SOFI"],
      scoredPoolNotSelected: [{ ticker: "SOFI", finalAllocationReason: "NON_SELECTED_LOWER_MARGINAL_SCORE", rejectionReason: "not_selected_greedy_lower_marginalScore", selectedLeg: 70 }],
      rejectedBeforeAllocation: [],
    },
  }];
  const fact = readComboEngineFact(combos, "BALANCED", "sofi");
  const admission = describeBalancedComboAdmission({
    viewModel: { available: true },
    actionability: { actionable: true, indicative: false },
    inEngine: true,
    engineFact: fact,
    identity: matched(establishedContract({ symbol: "SOFI", tradingClass: "SOFI" })),
  });
  assert.equal(admission.executionLabel, "validée IBKR");
  assert.equal(admission.poolLabel, "oui");
  assert.equal(admission.optimizerLabel, "non retenu (NON_SELECTED_LOWER_MARGINAL_SCORE)");
  assert.equal(admission.motif, "NON_SELECTED_LOWER_MARGINAL_SCORE");
});

test("B9.3 — hors séance, l'exécution reste indicative", () => {
  const admission = describeBalancedComboAdmission({
    viewModel: { available: true },
    actionability: { actionable: false, indicative: true },
    inEngine: true,
    engineFact: { diagnosticsPresent: true, selected: true, inScoredPool: true, optimizerReason: null, prePoolBlocker: null },
    identity: matched(establishedContract({ admissible: false, financiallyAdmissible: true, quoteType: "live" })),
  });
  assert.equal(admission.executionLabel, "indicative — marché fermé");
  assert.equal(admission.sessionValidated, false);
  assert.equal(admission.optimizerLabel, "sélectionné");
  assert.equal(admission.poolLabel, "oui");
});

test("B9.3 — un blocage avant le scored pool n'est pas une décision d'optimiseur", () => {
  const fact = readComboEngineFact([{
    label: "Équilibré",
    picks: [],
    capDiagnosticsV2: {
      scoredPoolTickers: [],
      scoredPoolNotSelected: [],
      rejectedBeforeAllocation: [{ ticker: "SOFI", primaryBlocker: "CAPITAL_INSUFFICIENT" }],
    },
  }], "BALANCED", "SOFI");
  const admission = describeBalancedComboAdmission({
    viewModel: { available: true },
    actionability: { actionable: true },
    inEngine: true,
    engineFact: fact,
    identity: matched(),
  });
  assert.equal(admission.poolLabel, "non");
  assert.equal(admission.optimizerLabel, "non évalué");
  assert.equal(admission.motif, "CAPITAL_INSUFFICIENT");
});

function storedRecord({
  strike,
  conId,
  expiration = "20261218",
  quoteType = "live",
  admissible = true,
  financiallyAdmissible = true,
  reasons = [],
  tradingClass = "AAPL",
  multiplier = "100",
  right = "P",
  symbol = "AAPL",
  bid = null,
  ask = null,
  premium = null,
  generation = null,
  bidReceivedAt = null,
  askReceivedAt = null,
  requestId = null,
  quoteReceivedAt = null,
  contract,
} = {}) {
  return {
    present: true,
    admissible,
    financiallyAdmissible,
    reasons,
    financialReasons: [],
    strike,
    conId,
    quoteType,
    bid,
    ask,
    premium,
    generation,
    bidReceivedAt,
    askReceivedAt,
    requestId,
    quoteReceivedAt,
    contract: contract === undefined
      ? { symbol, expiration, right, strike, conId, tradingClass, multiplier }
      : contract,
  };
}

function validationOf({ safe, aggressive, puts = [], sessionId = "sess-1", symbol = "AAPL" } = {}) {
  return { sessionId, symbol, contracts: { SAFE: safe, AGGRESSIVE: aggressive }, putCandidates: puts };
}

test("B9.3 — sans identité de contrat, une décision du moteur n'est pas transférée", () => {
  const admission = describeBalancedComboAdmission({
    viewModel: { available: true },
    actionability: { actionable: true },
    inEngine: true,
    engineFact: { diagnosticsPresent: true, selected: true, inScoredPool: true, optimizerReason: null, prePoolBlocker: null },
  });
  assert.equal(admission.identityRelation, "insufficient");
  assert.equal(admission.executionLabel, "non établie");
  assert.equal(admission.poolLabel, "non établi");
  assert.equal(admission.optimizerLabel, "non évalué");
  assert.equal(admission.provenanceLabel, "Diagnostic non établi");
  assert.equal(JSON.stringify(admission).includes("sélectionné"), false);
});

test("B9.3 — même contrat : provenance, validation, pool et optimiseur du contrat affiché", () => {
  const contract = establishedContract();
  const admission = describeBalancedComboAdmission({
    viewModel: { available: true, source: "BALANCED_NATIVE" },
    actionability: { actionable: true, indicative: false },
    inEngine: true,
    engineFact: { diagnosticsPresent: true, selected: true, inScoredPool: true, optimizerReason: null, prePoolBlocker: null },
    identity: matched(contract),
  });
  assert.equal(admission.identityRelation, "match");
  assert.equal(admission.provenanceLabel, "Marché live");
  assert.equal(admission.executionLabel, "validée IBKR");
  assert.equal(admission.poolLabel, "oui");
  assert.equal(admission.optimizerLabel, "sélectionné");
  assert.equal(admission.distinctContract, null);
  assert.match(admission.displayedContractLabel, /AAPL 70,00 \$/);
});

test("B9.3 — contrat affiché différent : les diagnostics du moteur restent sur l'autre contrat", () => {
  const displayed = establishedContract({
    strike: 69.5,
    conId: "c:700014",
    conIdNumber: 700014,
    quoteType: "delayed",
    admissible: false,
    financiallyAdmissible: true,
    reasons: ["quote_delayed"],
  });
  const evaluated = establishedContract({ strike: 70, conId: "c:700012", conIdNumber: 700012 });
  const admission = describeBalancedComboAdmission({
    viewModel: { available: true, source: "BALANCED_NATIVE", strike: 69.5 },
    actionability: { actionable: true, indicative: false },
    inEngine: true,
    engineFact: { diagnosticsPresent: true, selected: true, inScoredPool: true, optimizerReason: null, prePoolBlocker: null },
    identity: { relation: "distinct", displayed, evaluated },
  });
  assert.equal(admission.provenanceLabel, "Cotation différée");
  assert.equal(admission.executionLabel, "non admissible IBKR");
  assert.equal(admission.poolLabel, "non");
  assert.equal(admission.optimizerLabel, "non évalué");
  assert.equal(admission.motif, null);
  assert.match(admission.displayedContractLabel, /Contrat affiché : AAPL 69,50 \$/);
  assert.match(admission.distinctContract.heading, /Contrat distinct sélectionné par le Combo : AAPL 70,00 \$/);
  assert.match(admission.distinctContract.heading, /conId 700012/);
  assert.equal(admission.distinctContract.executionLabel, "validée IBKR");
  assert.equal(admission.distinctContract.poolLabel, "oui");
  assert.equal(admission.distinctContract.optimizerLabel, "sélectionné");
  assert.equal(admission.distinctContract.provenanceLabel, "Marché live");
});

test("B9.3 — même ticker, strikes, échéances ou conId différents ne correspondent pas", () => {
  const base = establishedContract();
  assert.equal(compareContractIdentities(base, establishedContract({ strike: 69.5, conId: "c:700014", conIdNumber: 700014 })), "distinct");
  assert.equal(compareContractIdentities(base, establishedContract({ expiration: "20261224" })), "distinct");
  assert.equal(compareContractIdentities(base, establishedContract({ conId: "c:700099", conIdNumber: 700099 })), "distinct");
  assert.equal(compareContractIdentities(base, establishedContract({ sessionId: "sess-2" })), "distinct");
  assert.equal(compareContractIdentities(base, establishedContract({ tradingClass: "AAPL2" })), "distinct");
  assert.equal(compareContractIdentities(base, establishedContract({ multiplier: "10" })), "distinct");
  assert.equal(compareContractIdentities(base, establishedContract({ right: "C" })), "distinct");
  assert.equal(identitiesEqual(base, establishedContract()), true);
});

test("B9.3 — identité incomplète : diagnostic non établi, jamais le ticker seul", () => {
  const validation = validationOf({
    safe: storedRecord({ strike: 68, conId: 700001, tradingClass: "" }),
    aggressive: storedRecord({ strike: 71, conId: 700002 }),
    puts: [storedRecord({ strike: 70, conId: 700012 })],
  });
  const missingClass = readStoredContractIdentity(validation, { conId: 700001, strike: 68, symbol: "AAPL" }, "SAFE");
  assert.equal(missingClass.established, false);
  assert.ok(missingClass.missing.includes("tradingClass"));
  const noConId = readStoredContractIdentity(validation, { strike: 70, symbol: "AAPL" }, "BALANCED_NATIVE");
  assert.equal(noConId.established, false);
  const noSession = readStoredContractIdentity(
    { ...validation, sessionId: "" },
    { conId: 700012, strike: 70, symbol: "AAPL" },
    "BALANCED_NATIVE",
  );
  assert.equal(noSession.established, false);
  assert.equal(compareContractIdentities(missingClass, establishedContract()), "insufficient");
});

test("B9.3 — les régimes de cotation repris du validateur", () => {
  assert.equal(quoteRegimeLabel("live"), "Marché live");
  assert.equal(quoteRegimeLabel("delayed"), "Cotation différée");
  assert.equal(quoteRegimeLabel("frozen"), "Cotation gelée");
  assert.equal(quoteRegimeLabel("delayed_frozen"), "Cotation différée gelée");
  assert.equal(quoteRegimeLabel("unconfirmed"), "Données non confirmées");
  assert.equal(quoteRegimeLabel("live", { indicative: true }), "Résultats indicatifs hors séance");
});

test("B9.3 — Fallback SAFE et Fallback AGRESSIF suivent le contrat, pas le nom de la source", () => {
  for (const source of ["BALANCED_NATIVE", "BALANCED_FALLBACK_SAFE", "BALANCED_FALLBACK_AGGRESSIVE"]) {
    const admission = describeBalancedComboAdmission({
      viewModel: { available: true, source },
      actionability: { actionable: true },
      inEngine: true,
      engineFact: { diagnosticsPresent: true, selected: true, inScoredPool: true, optimizerReason: null, prePoolBlocker: null },
      identity: matched(),
    });
    assert.equal(admission.identityRelation, "match");
    assert.equal(admission.optimizerLabel, "sélectionné");
    assert.equal(admission.executionLabel, "validée IBKR");
  }
});

test("B9.3 — contrat différé sur une ligne globalement validée", () => {
  const displayed = establishedContract({
    strike: 69.5,
    conId: "c:700014",
    conIdNumber: 700014,
    quoteType: "delayed",
    admissible: false,
    reasons: ["quote_delayed"],
  });
  const evaluated = establishedContract();
  const admission = describeBalancedComboAdmission({
    viewModel: { available: true, strike: 69.5 },
    actionability: { actionable: true, indicative: false },
    inEngine: true,
    engineFact: {
      diagnosticsPresent: true,
      selected: false,
      inScoredPool: true,
      optimizerReason: "CONTRACT_SIZE_TOO_LARGE",
      prePoolBlocker: null,
    },
    identity: { relation: "distinct", displayed, evaluated },
  });
  assert.equal(admission.executionLabel, "non admissible IBKR");
  assert.equal(admission.provenanceLabel, "Cotation différée");
  assert.equal(admission.poolLabel, "non");
  assert.equal(admission.optimizerLabel, "non évalué");
  assert.equal(admission.distinctContract.optimizerLabel, "non retenu (CONTRACT_SIZE_TOO_LARGE)");
  assert.equal(admission.distinctContract.poolLabel, "oui");
  assert.match(admission.distinctContract.heading, /transmis au pool/);
});

test("B9.3 — contrat transmis au pool mais non retenu, ou exclu avant le pool", () => {
  const kept = describeBalancedComboAdmission({
    viewModel: { available: true },
    actionability: { actionable: true },
    inEngine: true,
    engineFact: { diagnosticsPresent: true, selected: false, inScoredPool: true, optimizerReason: "NON_SELECTED_LOWER_MARGINAL_SCORE", prePoolBlocker: null },
    identity: matched(),
  });
  assert.equal(kept.poolLabel, "oui");
  assert.equal(kept.optimizerLabel, "non retenu (NON_SELECTED_LOWER_MARGINAL_SCORE)");
  const excluded = describeBalancedComboAdmission({
    viewModel: { available: true },
    actionability: { actionable: true },
    inEngine: true,
    engineFact: { diagnosticsPresent: true, selected: false, inScoredPool: false, optimizerReason: null, prePoolBlocker: "CAPITAL_INSUFFICIENT" },
    identity: matched(),
  });
  assert.equal(excluded.poolLabel, "non");
  assert.equal(excluded.optimizerLabel, "non évalué");
  assert.equal(excluded.motif, "CAPITAL_INSUFFICIENT");
});

test("B9.3 — diagnostics désactivés et combo indicatif hors séance", () => {
  const disabled = describeBalancedComboAdmission({
    viewModel: { available: true },
    actionability: { actionable: true },
    inEngine: true,
    engineFact: { diagnosticsPresent: false, selected: false, inScoredPool: false, optimizerReason: null, prePoolBlocker: null },
    identity: matched(),
  });
  assert.equal(disabled.poolLabel, "non établi");
  assert.equal(disabled.optimizerLabel, "non évalué");
  const indicative = describeBalancedComboAdmission({
    viewModel: { available: true },
    actionability: { actionable: false, indicative: true },
    inEngine: true,
    engineFact: { diagnosticsPresent: true, selected: true, inScoredPool: true, optimizerReason: null, prePoolBlocker: null },
    identity: matched(establishedContract({ admissible: false, financiallyAdmissible: true })),
  });
  assert.equal(indicative.executionLabel, "indicative — marché fermé");
  assert.equal(indicative.provenanceLabel, "Résultats indicatifs hors séance");
  assert.equal(indicative.sessionValidated, false);
});

test("B9.3 — un pick SAFE ou AGRESSIF ne valide pas le contrat BALANCED", () => {
  const combos = [
    { label: "SAFE", picks: [{ ticker: "AAPL", strike: 68, conId: 700001 }], capDiagnosticsV2: { scoredPoolTickers: ["AAPL"], scoredPoolNotSelected: [], rejectedBeforeAllocation: [] } },
    { label: "BALANCED", picks: [], capDiagnosticsV2: { scoredPoolTickers: [], scoredPoolNotSelected: [], rejectedBeforeAllocation: [] } },
    { label: "AGGRESSIVE", picks: [{ ticker: "AAPL", strike: 71, conId: 700002 }], capDiagnosticsV2: { scoredPoolTickers: ["AAPL"], scoredPoolNotSelected: [], rejectedBeforeAllocation: [] } },
  ];
  const balanced = readComboEngineFact(combos, "BALANCED", "AAPL");
  const aggressive = readComboEngineFact(combos, "AGGRESSIVE", "AAPL");
  assert.equal(balanced.selected, false);
  assert.equal(aggressive.selected, true);
  const admission = describeBalancedComboAdmission({
    viewModel: { available: true, source: "BALANCED_NATIVE" },
    actionability: { actionable: true },
    inEngine: true,
    engineFact: balanced,
    identity: matched(establishedContract({ strike: 69.5, conId: "c:700014", conIdNumber: 700014 })),
  });
  assert.equal(admission.optimizerLabel, "non évalué");
  assert.notEqual(admission.optimizerLabel, "sélectionné");
});

test("B9.3 — le lecteur de contrat retrouve l'enregistrement du validateur et refuse un conflit", () => {
  const delayed = storedRecord({
    strike: 69.5,
    conId: 700014,
    quoteType: "delayed",
    admissible: false,
    reasons: ["quote_delayed"],
  });
  const live = storedRecord({ strike: 70, conId: 700012, quoteType: "live" });
  const validation = validationOf({
    safe: storedRecord({ strike: 68, conId: 700001 }),
    aggressive: storedRecord({ strike: 71, conId: 700002 }),
    puts: [delayed, live],
  });
  const displayed = readStoredContractIdentity(validation, { conId: 700014, strike: 69.5, symbol: "AAPL", expiration: "20261218" }, "BALANCED_NATIVE");
  const evaluated = readStoredContractIdentity(validation, { conId: 700012, strike: 70, symbol: "AAPL" }, "BALANCED_NATIVE");
  assert.equal(displayed.established, true);
  assert.equal(displayed.quoteType, "delayed");
  assert.equal(displayed.admissible, false);
  assert.equal(compareContractIdentities(displayed, evaluated), "distinct");
  const conflicted = validationOf({
    puts: [
      storedRecord({ strike: 70, conId: 700012, expiration: "20261218" }),
      storedRecord({ strike: 70, conId: 700012, expiration: "20270115" }),
    ],
  });
  const conflict = readStoredContractIdentity(conflicted, { conId: 700012, strike: 70, symbol: "AAPL" }, "BALANCED_NATIVE");
  assert.equal(conflict.established, false);
});

test("B9.3 — BALANCED Fallback AGRESSIF : le moteur et la fiche parlent du même contrat, ou d'un autre", () => {
  const aggressive = {
    strike: 71,
    bid: 1.2,
    ask: 1.25,
    premiumUsed: 1.2,
    mid: 1.225,
    periodYield: 1.69,
    weeklyYield: 1.69,
    weeklyNormalizedYield: 3.94,
    dteDays: 3,
    distancePct: -7.8,
    popProfitEstimated: 0.85,
    conId: 700002,
    expiration: "20261218",
    right: "P",
    liquidity: { spreadPct: 4 },
    source: "IBKR live",
  };
  const safe = { strike: 68, bid: null, premiumUsed: null, dteDays: 3 };
  const candidate = {
    ticker: "AAPL",
    symbol: "AAPL",
    dteDays: 3,
    targetExpiration: "2026-12-18",
    optionsSource: "IBKR live",
    safeStrike: safe,
    aggressiveStrike: aggressive,
    hasEarningsBeforeExpiration: false,
    hasUpcomingEarningsBeforeExpiration: false,
  };
  const combos = buildPortfolioCombos([candidate], 100000, 100, 10, new Set(), { optimizerV2: {} });
  const balanced = combos.find((row) => row.label === "BALANCED");
  const pick = balanced?.picks?.find((row) => row.ticker === "AAPL");
  assert.equal(pick?.strike, 71);
  assert.equal(pick?.balancedLegSource, "BALANCED_FALLBACK_AGGRESSIVE");
  const validation = validationOf({
    safe: storedRecord({ strike: 68, conId: 800001, admissible: false, quoteType: "delayed", reasons: ["quote_delayed"] }),
    aggressive: storedRecord({ strike: 71, conId: 700002 }),
    puts: [storedRecord({ strike: 69.5, conId: 700014, quoteType: "delayed", admissible: false, reasons: ["quote_delayed"] })],
  });
  const same = bindBalancedComboAdmission({
    viewModel: { available: true, source: "BALANCED_FALLBACK_AGGRESSIVE", strike: 71, conId: 700002, expiration: "20261218" },
    actionability: { actionable: true, indicative: false },
    inEngine: true,
    combos,
    validation,
    engineRow: candidate,
    usableCapital: 100000,
    ticker: "AAPL",
    displayedSourceLeg: aggressive,
  });
  assert.equal(same.identityRelation, "match");
  assert.equal(same.executionLabel, "validée IBKR");
  assert.equal(same.poolLabel, "oui");
  assert.equal(same.optimizerLabel, "sélectionné");
  assert.equal(same.distinctContract, null);
  const other = bindBalancedComboAdmission({
    viewModel: { available: true, source: "BALANCED_NATIVE", strike: 69.5, conId: 700014, expiration: "20261218" },
    actionability: { actionable: true, indicative: false },
    inEngine: true,
    combos,
    validation,
    engineRow: candidate,
    usableCapital: 100000,
    ticker: "AAPL",
  });
  assert.equal(other.identityRelation, "distinct");
  assert.equal(other.executionLabel, "non admissible IBKR");
  assert.equal(other.provenanceLabel, "Cotation différée");
  assert.equal(other.poolLabel, "non");
  assert.equal(other.optimizerLabel, "non évalué");
  assert.match(other.distinctContract.heading, /Contrat distinct sélectionné par le Combo : AAPL 71,00 \$/);
  assert.equal(other.distinctContract.optimizerLabel, "sélectionné");
  assert.equal(other.distinctContract.conId, 700002);
});

test("B9.3 — bind ne déduit pas le contrat depuis le ticker lorsque la jambe moteur est inconnue", () => {
  const admission = bindBalancedComboAdmission({
    viewModel: { available: true, source: "BALANCED_NATIVE", strike: 69.5, conId: 700014 },
    actionability: { actionable: true },
    inEngine: true,
    combos: [{
      label: "BALANCED",
      picks: [{ ticker: "AAPL", strike: 70, conId: 700012 }],
      capDiagnosticsV2: { scoredPoolTickers: ["AAPL"], scoredPoolNotSelected: [], rejectedBeforeAllocation: [] },
    }],
    validation: validationOf({ puts: [storedRecord({ strike: 69.5, conId: 700014, quoteType: "delayed", admissible: false })] }),
    engineRow: null,
    usableCapital: 25500,
    ticker: "AAPL",
  });
  assert.equal(admission.identityRelation, "insufficient");
  assert.equal(admission.executionLabel, "non admissible IBKR");
  assert.equal(admission.sessionValidated, false);
  assert.equal(admission.provenanceLabel, "Cotation différée");
  assert.equal(admission.poolLabel, "non établi");
  assert.equal(admission.optimizerLabel, "non évalué");
  assert.equal(JSON.stringify({
    pool: admission.poolLabel,
    opt: admission.optimizerLabel,
    exec: admission.executionLabel,
  }).includes("sélectionné"), false);
});

test("CE93-1 — sans décision Combos, le contrat différé n'hérite pas de la ligne validée", () => {
  const delayed = storedRecord({
    strike: 69.5,
    conId: 700014,
    quoteType: "delayed",
    admissible: false,
    financiallyAdmissible: true,
    reasons: ["quote_delayed"],
  });
  const validation = validationOf({
    safe: storedRecord({ strike: 68, conId: 700001 }),
    aggressive: storedRecord({ strike: 71, conId: 700002 }),
    puts: [delayed],
  });
  const scenarios = [
    { name: "combo absent", combos: [] },
    { name: "pool vide, diagnostics absents", combos: [{ label: "BALANCED", picks: [] }] },
    {
      name: "pool vide, diagnostics actifs",
      combos: [{
        label: "BALANCED",
        picks: [],
        capDiagnosticsV2: { scoredPoolTickers: [], scoredPoolNotSelected: [], rejectedBeforeAllocation: [] },
      }],
    },
  ];
  for (const scenario of scenarios) {
    const native = bindBalancedComboAdmission({
      viewModel: { available: true, source: "BALANCED_NATIVE", strike: 69.5, conId: 700014, expiration: "20261218" },
      actionability: { actionable: true, indicative: false },
      inEngine: true,
      combos: scenario.combos,
      validation,
      engineRow: null,
      usableCapital: 5000,
      ticker: "AAPL",
    });
    assert.equal(native.identityRelation, "legacy", scenario.name);
    assert.equal(native.executionLabel, "non admissible IBKR", scenario.name);
    assert.equal(native.sessionValidated, false, scenario.name);
    assert.equal(native.provenanceLabel, "Cotation différée", scenario.name);
    assert.notEqual(native.executionLabel, "validée IBKR", scenario.name);
    // Le repli ne va pas chercher ce put dans la chaîne : son slot est un autre contrat.
    for (const source of ["BALANCED_FALLBACK_SAFE", "BALANCED_FALLBACK_AGGRESSIVE"]) {
      const fallback = bindBalancedComboAdmission({
        viewModel: { available: true, source, strike: 69.5, conId: 700014, expiration: "20261218" },
        actionability: { actionable: true, indicative: false },
        inEngine: true,
        combos: scenario.combos,
        validation,
        engineRow: null,
        usableCapital: 5000,
        ticker: "AAPL",
      });
      assert.equal(fallback.executionLabel, "non établie", `${source} / ${scenario.name}`);
      assert.equal(fallback.provenanceLabel, "Diagnostic non établi", `${source} / ${scenario.name}`);
      assert.notEqual(fallback.executionLabel, "validée IBKR", `${source} / ${scenario.name}`);
      assert.notEqual(fallback.provenanceLabel, "Marché live", `${source} / ${scenario.name}`);
    }
  }
});

test("B9.3 — invariant : l'exécution affichée est celle du contrat affiché, sur chaque branche", () => {
  const delayed = establishedContract({
    strike: 69.5,
    conId: "c:700014",
    conIdNumber: 700014,
    quoteType: "delayed",
    admissible: false,
    financiallyAdmissible: true,
    reasons: ["quote_delayed"],
  });
  const live = establishedContract();
  const selectedFact = {
    diagnosticsPresent: true,
    selected: true,
    inScoredPool: true,
    optimizerReason: null,
    prePoolBlocker: null,
  };
  const quietFact = {
    diagnosticsPresent: false,
    selected: false,
    inScoredPool: false,
    optimizerReason: null,
    prePoolBlocker: null,
  };
  const relations = ["match", "distinct", "legacy", "insufficient"];
  const sources = ["BALANCED_NATIVE", "BALANCED_FALLBACK_SAFE", "BALANCED_FALLBACK_AGGRESSIVE"];
  for (const relation of relations) {
    for (const source of sources) {
      for (const engineFact of [selectedFact, quietFact]) {
        const rejected = describeBalancedComboAdmission({
          viewModel: { available: true, source, strike: 69.5 },
          actionability: { actionable: true, indicative: false },
          inEngine: true,
          engineFact,
          identity: { relation, displayed: delayed, evaluated: live },
        });
        assert.equal(rejected.executionLabel, "non admissible IBKR", `${relation} ${source} rejeté`);
        assert.equal(rejected.sessionValidated, false, `${relation} ${source} rejeté`);
        assert.equal(rejected.provenanceLabel, "Cotation différée", `${relation} ${source} rejeté`);
        assert.notEqual(rejected.executionLabel, "validée IBKR");

        const unknown = describeBalancedComboAdmission({
          viewModel: { available: true, source },
          actionability: { actionable: true, indicative: true },
          inEngine: true,
          engineFact,
          identity: { relation, displayed: { established: false, missing: ["conId"] }, evaluated: live },
        });
        assert.equal(unknown.executionLabel, "non établie", `${relation} ${source} incomplet`);
        assert.equal(unknown.sessionValidated, false, `${relation} ${source} incomplet`);
        assert.equal(unknown.indicative, false, `${relation} ${source} incomplet`);

        const admitted = describeBalancedComboAdmission({
          viewModel: { available: true, source, strike: 70 },
          actionability: { actionable: true, indicative: false },
          inEngine: engineFact === selectedFact,
          engineFact,
          identity: { relation, displayed: live, evaluated: live },
        });
        assert.equal(admitted.executionLabel, "validée IBKR", `${relation} ${source} admissible`);
        assert.equal(admitted.sessionValidated, true, `${relation} ${source} admissible`);
      }
    }
  }
});

function fullObservation(overrides = {}) {
  return storedRecord({
    strike: 68,
    conId: 700001,
    bid: 0.9,
    ask: 0.94,
    premium: 0.9,
    generation: 4,
    bidReceivedAt: "2026-12-10T15:00:00.000Z",
    askReceivedAt: "2026-12-10T15:00:01.000Z",
    requestId: 41,
    quoteReceivedAt: "2026-12-10T15:00:02.000Z",
    ...overrides,
  });
}

function legFrom(record, extra = {}) {
  const contract = record?.contract ?? {};
  return {
    conId: extra.conId === undefined ? record?.conId : extra.conId,
    strike: extra.strike === undefined ? record?.strike : extra.strike,
    expiration: extra.expiration === undefined ? contract.expiration : extra.expiration,
    symbol: extra.symbol === undefined ? contract.symbol ?? "AAPL" : extra.symbol,
    right: extra.right === undefined ? contract.right ?? "P" : extra.right,
    tradingClass: extra.tradingClass === undefined ? contract.tradingClass : extra.tradingClass,
    multiplier: extra.multiplier === undefined ? contract.multiplier : extra.multiplier,
    bid: extra.bid === undefined ? record?.bid : extra.bid,
    ask: extra.ask === undefined ? record?.ask : extra.ask,
    premium: extra.premium === undefined ? record?.premium : extra.premium,
    generation: extra.generation === undefined ? record?.generation : extra.generation,
    bidReceivedAt: extra.bidReceivedAt === undefined ? record?.bidReceivedAt : extra.bidReceivedAt,
    askReceivedAt: extra.askReceivedAt === undefined ? record?.askReceivedAt : extra.askReceivedAt,
    requestId: extra.requestId === undefined ? record?.requestId : extra.requestId,
    sessionId: extra.sessionId,
    quoteType: extra.quoteType,
  };
}

test("B9.3 — aucune observation n'hérite de la cotation, de la preuve ou de la validation d'une autre", () => {
  const live = fullObservation({
    quoteType: "live",
    admissible: true,
    financiallyAdmissible: true,
    bid: 0.95,
    ask: 1,
    premium: 0.95,
    generation: 9,
    bidReceivedAt: "2026-12-10T16:00:00.000Z",
    askReceivedAt: "2026-12-10T16:00:01.000Z",
    requestId: 99,
    quoteReceivedAt: "2026-12-10T16:00:02.000Z",
  });
  const delayed = fullObservation({
    quoteType: "delayed",
    admissible: false,
    financiallyAdmissible: true,
    reasons: ["quote_delayed"],
  });
  const open = { actionable: true, indicative: false };
  const closed = { actionable: false, indicative: true };
  const quietCombos = [{
    label: "BALANCED",
    picks: [],
    capDiagnosticsV2: { scoredPoolTickers: [], scoredPoolNotSelected: [], rejectedBeforeAllocation: [] },
  }];
  const selectedCombos = [{
    label: "BALANCED",
    picks: [{ ticker: "AAPL", strike: 68, conId: 700001 }],
    capDiagnosticsV2: { scoredPoolTickers: ["AAPL"], scoredPoolNotSelected: [], rejectedBeforeAllocation: [] },
  }];

  const expectOwn = (identity, record, label) => {
    assert.equal(identity.established, true, label);
    assert.equal(identity.quoteType ?? null, record.quoteType ?? null, `${label} régime`);
    assert.equal(identity.admissible, record.admissible === true, `${label} admissible`);
    assert.equal(identity.bid ?? null, record.bid ?? null, `${label} bid`);
    assert.equal(identity.generation ?? null, record.generation ?? null, `${label} génération`);
  };

  // Même conId, carnets différents : le repli SAFE lit le slot SAFE, pas la chaîne live.
  const safeDelayed = fullObservation({ quoteType: "delayed", admissible: false, financiallyAdmissible: true, reasons: ["quote_delayed"] });
  const chainLive = live;
  const splitValidation = validationOf({
    safe: safeDelayed,
    aggressive: fullObservation({ strike: 71, conId: 700002, bid: 1.2, ask: 1.25, premium: 1.2 }),
    puts: [chainLive, fullObservation({ strike: 71, conId: 700002, bid: 1.2, ask: 1.25, premium: 1.2 })],
  });
  const safeIdentity = readStoredContractIdentity(splitValidation, legFrom(safeDelayed), "BALANCED_FALLBACK_SAFE");
  expectOwn(safeIdentity, safeDelayed, "repli SAFE");
  assert.notEqual(safeIdentity.quoteType, "live");
  assert.equal(safeIdentity.admissible, false);

  // Preuve SAFE incomplète : on ne va pas chercher la chaîne qui a la « meilleure » preuve.
  const incompleteSafe = fullObservation({
    quoteType: "delayed",
    admissible: false,
    financiallyAdmissible: false,
    reasons: ["quote_delayed"],
    tradingClass: "",
  });
  const inherited = readStoredContractIdentity(
    validationOf({ safe: incompleteSafe, puts: [chainLive] }),
    legFrom(incompleteSafe, { tradingClass: "" }),
    "SAFE",
  );
  assert.equal(inherited.established, false, "preuve incomplète");
  assert.ok(inherited.missing.includes("tradingClass"));
  assert.notEqual(inherited.quoteType, "live");
  assert.notEqual(inherited.admissible, true);

  // Sans source, l'ancienne recherche croisée ne doit pas se réveiller.
  const noSource = readStoredContractIdentity(
    validationOf({ safe: incompleteSafe, puts: [chainLive] }),
    legFrom(chainLive),
  );
  assert.equal(noSource.established, false, "source absente");
  assert.notEqual(noSource.admissible, true);

  // Contrat de preuve absent, identité contradictoire, session différente.
  const noContract = readStoredContractIdentity(
    validationOf({ safe: fullObservation({ conId: null, contract: null, admissible: false, quoteType: "delayed" }), puts: [chainLive] }),
    { conId: 700001, strike: 68, symbol: "AAPL", bid: 0.9, ask: 0.94 },
    "SAFE",
  );
  assert.equal(noContract.established, false, "contrat absent");
  assert.notEqual(noContract.quoteType, "live");

  const contradicted = readStoredContractIdentity(splitValidation, legFrom(safeDelayed, { tradingClass: "AAPL2" }), "SAFE");
  assert.equal(contradicted.established, false, "identité contradictoire");
  const otherSession = readStoredContractIdentity(splitValidation, legFrom(safeDelayed, { sessionId: "sess-2" }), "SAFE");
  assert.equal(otherSession.established, false, "session différente");
  assert.notEqual(otherSession.admissible, true);

  // Même conId dans la chaîne : générations, horodatages, régimes. Jamais le plus « prouvé ».
  const older = fullObservation({ generation: 2, quoteType: "delayed", admissible: false, reasons: ["quote_delayed"] });
  const newer = fullObservation({
    generation: 8,
    quoteType: "live",
    admissible: true,
    bidReceivedAt: "2026-12-10T18:00:00.000Z",
    askReceivedAt: "2026-12-10T18:00:01.000Z",
    quoteReceivedAt: "2026-12-10T18:00:02.000Z",
  });
  const chain = validationOf({ puts: [older, newer] });
  const ambiguous = readStoredContractIdentity(chain, { conId: 700001, strike: 68, symbol: "AAPL" }, "BALANCED_NATIVE");
  assert.equal(ambiguous.established, false, "plusieurs observations");
  assert.notEqual(ambiguous.admissible, true);
  const exactOlder = readStoredContractIdentity(chain, legFrom(older), "BALANCED_NATIVE");
  expectOwn(exactOlder, older, "génération ancienne");
  assert.equal(exactOlder.admissible, false);
  const exactNewer = readStoredContractIdentity(chain, legFrom(newer), "BALANCED_NATIVE");
  expectOwn(exactNewer, newer, "génération récente");
  assert.equal(exactNewer.admissible, true);

  const stamped = validationOf({
    puts: [
      fullObservation({ bidReceivedAt: "2026-12-10T15:00:00.000Z", quoteType: "delayed", admissible: false, reasons: ["quote_delayed"] }),
      fullObservation({ bidReceivedAt: "2026-12-10T18:00:00.000Z", quoteType: "live", admissible: true }),
    ],
  });
  const byStamp = readStoredContractIdentity(
    stamped,
    legFrom(stamped.putCandidates[0]),
    "BALANCED_NATIVE",
  );
  assert.equal(byStamp.quoteType, "delayed");
  assert.equal(byStamp.admissible, false);

  // SAFE et AGGRESSIVE restent chacun dans leur slot, même conId, carnets différents.
  const safeSlot = fullObservation({ quoteType: "delayed", admissible: false, reasons: ["quote_delayed"], bid: 0.9, ask: 0.94, premium: 0.9 });
  const aggSlot = fullObservation({ quoteType: "live", admissible: true, bid: 1.1, ask: 1.16, premium: 1.1, generation: 3 });
  const both = validationOf({ safe: safeSlot, aggressive: aggSlot, puts: [live] });
  expectOwn(readStoredContractIdentity(both, legFrom(safeSlot), "SAFE"), safeSlot, "slot SAFE");
  expectOwn(readStoredContractIdentity(both, legFrom(aggSlot), "AGGRESSIVE"), aggSlot, "slot AGGRESSIVE");
  expectOwn(readStoredContractIdentity(both, legFrom(safeSlot), "BALANCED_FALLBACK_SAFE"), safeSlot, "repli du slot SAFE");
  expectOwn(readStoredContractIdentity(both, legFrom(aggSlot), "BALANCED_FALLBACK_AGGRESSIVE"), aggSlot, "repli du slot AGGRESSIVE");
  const aggressiveKept = bindBalancedComboAdmission({
    viewModel: {
      available: true,
      source: "BALANCED_FALLBACK_AGGRESSIVE",
      strike: aggSlot.strike,
      conId: aggSlot.conId,
      expiration: "20261218",
      bid: aggSlot.bid,
      ask: aggSlot.ask,
      premium: aggSlot.premium,
    },
    actionability: open,
    inEngine: false,
    combos: [],
    validation: both,
    ticker: "AAPL",
    displayedSourceLeg: legFrom(aggSlot),
  });
  assert.equal(aggressiveKept.executionLabel, "validée IBKR");
  assert.equal(aggressiveKept.provenanceLabel, "Marché live");
  assert.equal(aggressiveKept.sessionValidated, true);

  const modes = [
    ["BALANCED_FALLBACK_SAFE", safeSlot],
    ["BALANCED_NATIVE", older],
  ];
  const comboStates = [
    ["combo absent", []],
    ["pool vide", quietCombos],
    ["diagnostics absents", [{ label: "BALANCED", picks: [] }]],
    ["combo sélectionné sur le même conId", selectedCombos],
  ];
  for (const [source, record] of modes) {
    for (const [comboName, combos] of comboStates) {
      for (const [marketName, actionability] of [["marché ouvert", open], ["marché fermé", closed]]) {
        const admission = bindBalancedComboAdmission({
          viewModel: {
            available: true,
            source,
            strike: record.strike,
            conId: record.conId,
            expiration: record.contract.expiration,
            bid: record.bid,
            ask: record.ask,
            premium: record.premium,
          },
          actionability,
          inEngine: comboName !== "combo absent",
          combos,
          validation: source === "BALANCED_NATIVE" ? chain : both,
          engineRow: null,
          usableCapital: 25500,
          ticker: "AAPL",
          displayedSourceLeg: {
            strike: record.strike,
            conId: record.conId,
            bid: record.bid,
            ask: record.ask,
            premiumUsed: record.premium,
            expiration: record.contract.expiration,
            generation: record.generation,
            bidReceivedAt: record.bidReceivedAt,
            askReceivedAt: record.askReceivedAt,
            requestId: record.requestId,
          },
        });
        const label = `${source} / ${comboName} / ${marketName}`;
        assert.notEqual(admission.executionLabel, "validée IBKR", label);
        assert.notEqual(admission.provenanceLabel, "Marché live", label);
        if (marketName === "marché fermé" && record.financiallyAdmissible === true && record.contract.tradingClass) {
          assert.equal(admission.executionLabel, "indicative — marché fermé", label);
          assert.equal(admission.provenanceLabel, "Résultats indicatifs hors séance", label);
          assert.equal(admission.sessionValidated, false, label);
        } else if (record.contract.tradingClass) {
          assert.equal(admission.executionLabel, "non admissible IBKR", label);
          assert.equal(admission.provenanceLabel, "Cotation différée", label);
        }
        if (comboName === "combo sélectionné sur le même conId") {
          assert.notEqual(admission.optimizerLabel, "sélectionné", label);
          assert.notEqual(admission.poolLabel, "oui", label);
        }
      }
    }
  }

  // Observation complète, unique et live : la validation reste.
  const sole = fullObservation({ strike: 69.5, conId: 700014, bid: 1.04, ask: 1.08, premium: 1.04 });
  const positive = bindBalancedComboAdmission({
    viewModel: {
      available: true,
      source: "BALANCED_NATIVE",
      strike: 69.5,
      conId: 700014,
      expiration: "20261218",
      bid: 1.04,
      ask: 1.08,
      premium: 1.04,
    },
    actionability: open,
    inEngine: true,
    combos: [{
      label: "BALANCED",
      picks: [{ ticker: "AAPL", strike: 69.5, conId: 700014 }],
      capDiagnosticsV2: { scoredPoolTickers: ["AAPL"], scoredPoolNotSelected: [], rejectedBeforeAllocation: [] },
    }],
    validation: validationOf({
      safe: safeSlot,
      aggressive: aggSlot,
      puts: [sole],
    }),
    engineRow: null,
    usableCapital: 100000,
    ticker: "AAPL",
  });
  assert.equal(positive.executionLabel, "validée IBKR");
  assert.equal(positive.provenanceLabel, "Marché live");
  assert.equal(positive.sessionValidated, true);
  // Sans la jambe moteur, le pick du combo ne devient pas à lui seul « sélectionné ».
  assert.equal(positive.identityRelation, "insufficient");
  assert.notEqual(positive.optimizerLabel, "sélectionné");
  assert.equal(positive.poolLabel, "non établi");

  // Résultat partiel hors séance : financièrement refusé, jamais live.
  const partial = bindBalancedComboAdmission({
    viewModel: {
      available: true,
      source: "BALANCED_NATIVE",
      strike: 68,
      conId: 700001,
      expiration: "20261218",
      bid: 0.9,
      ask: 0.94,
      premium: 0.9,
    },
    actionability: closed,
    inEngine: false,
    combos: [],
    validation: validationOf({
      puts: [fullObservation({ financiallyAdmissible: false, admissible: false, quoteType: "delayed", reasons: ["quote_delayed"] })],
    }),
    ticker: "AAPL",
  });
  assert.equal(partial.executionLabel, "non admissible IBKR");
  assert.equal(partial.provenanceLabel, "Cotation différée");
  assert.notEqual(partial.provenanceLabel, "Marché live");
  assert.notEqual(partial.executionLabel, "validée IBKR");
});

import { buildCapitalComboCandidate, resolveBalancedLegSelection } from "./capitalComboPortfolio.js";
import { compactExpiration, contractKey } from "./scanSessionIntegrity.js";

const COMBO_BUCKET_ALIASES = Object.freeze({
  SAFE: Object.freeze(["SAFE", "Conservateur"]),
  BALANCED: Object.freeze(["BALANCED", "Équilibré"]),
  AGGRESSIVE: Object.freeze(["AGGRESSIVE", "Agressif"]),
});

/**
 * Plafond de spread déjà appliqué par le moteur BALANCED (correctif institutionnel v3)
 * avant son appel à resolveBalancedLegSelection. Sert seulement à relire la jambe
 * que le moteur a déjà choisie. N'alloue rien et ne change aucun seuil.
 */
const BALANCED_ENGINE_MAX_SPREAD_PCT = 22;

function comboForBucket(combos, bucketKey) {
  const aliases = COMBO_BUCKET_ALIASES[bucketKey] ?? [bucketKey];
  return (Array.isArray(combos) ? combos : []).find((row) => aliases.includes(row?.label)) ?? null;
}

function sameTicker(left, right) {
  const a = String(left ?? "").trim().toUpperCase();
  const b = String(right ?? "").trim().toUpperCase();
  return a !== "" && a === b;
}

function blank(value) {
  return value == null || String(value).trim() === "";
}

function upper(value) {
  return blank(value) ? "" : String(value).trim().toUpperCase();
}

function normalizeRight(value) {
  const text = upper(value);
  if (text === "P" || text === "PUT") return "P";
  if (text === "C" || text === "CALL") return "C";
  return "";
}

function sameStrike(left, right) {
  const a = Number(left);
  const b = Number(right);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-9;
}

function strikeOf(value) {
  if (value == null || value === "") return null;
  if (typeof value === "object") return Number.isFinite(Number(value.strike)) ? Number(value.strike) : null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function formatStrike(strike) {
  const number = Number(strike);
  if (!Number.isFinite(number)) return "n/d";
  return `${number.toFixed(2).replace(".", ",")} $`;
}

function insufficient(missing) {
  return {
    established: false,
    missing,
    symbol: "",
    expiration: "",
    right: "",
    strike: null,
    conId: null,
    conIdNumber: null,
    tradingClass: "",
    multiplier: "",
    sessionId: "",
    quoteType: null,
    admissible: null,
    financiallyAdmissible: null,
    reasons: [],
    financialReasons: [],
  };
}

function identityFromRecord(validation, record) {
  const contract = record?.contract && typeof record.contract === "object" ? record.contract : null;
  const symbol = upper(contract?.symbol || validation?.symbol);
  const expiration = compactExpiration(contract?.expiration) ?? "";
  const right = normalizeRight(contract?.right);
  const strike = Number(record?.strike);
  const key = contractKey(record);
  const tradingClass = upper(contract?.tradingClass);
  const multiplier = blank(contract?.multiplier) ? "" : String(contract.multiplier).trim();
  const sessionId = blank(validation?.sessionId) ? "" : String(validation.sessionId).trim();
  const missing = [];
  if (!symbol) missing.push("symbol");
  if (!expiration) missing.push("expiration");
  if (!right) missing.push("right");
  if (!Number.isFinite(strike) || strike <= 0) missing.push("strike");
  if (!key) missing.push("conId");
  if (!tradingClass) missing.push("tradingClass");
  if (!multiplier) missing.push("multiplier");
  if (!sessionId) missing.push("sessionId");
  if (missing.length) return insufficient(missing);
  return {
    established: true,
    missing: [],
    symbol,
    expiration,
    right,
    strike,
    conId: key,
    conIdNumber: record?.conId ?? null,
    tradingClass,
    multiplier,
    sessionId,
    quoteType: record?.quoteType ?? null,
    admissible: record?.admissible === true,
    financiallyAdmissible: record?.financiallyAdmissible === true,
    reasons: Array.isArray(record?.reasons) ? record.reasons : [],
    financialReasons: Array.isArray(record?.financialReasons) ? record.financialReasons : [],
    bid: record?.bid ?? null,
    ask: record?.ask ?? null,
    premium: record?.premium ?? null,
    generation: record?.generation ?? null,
    bidReceivedAt: record?.bidReceivedAt ?? null,
    askReceivedAt: record?.askReceivedAt ?? null,
    requestId: record?.requestId ?? null,
    quoteReceivedAt: record?.quoteReceivedAt ?? null,
  };
}

function known(value) {
  return !blank(value);
}

/** Valeur absente et valeur vide se comparent ensemble. Deux nombres se comparent au même seuil que le strike. */
function sameObservationValue(left, right) {
  const a = known(left) ? left : null;
  const b = known(right) ? right : null;
  if (a == null && b == null) return true;
  if (typeof a === "number" || typeof b === "number") return sameStrike(a, b);
  return a === b;
}

function legEvidence(leg) {
  if (leg?.quoteEvidence && typeof leg.quoteEvidence === "object") return leg.quoteEvidence;
  if (leg?.raw?.quoteEvidence && typeof leg.raw.quoteEvidence === "object") return leg.raw.quoteEvidence;
  return null;
}

function shownQuote(leg, field) {
  if (known(leg?.[field])) return leg[field];
  const evidence = legEvidence(leg);
  if (field === "generation") return evidence?.subscription?.generation ?? null;
  if (field === "requestId") return evidence?.subscription?.reqId ?? null;
  if (field === "bidReceivedAt") return evidence?.priceEvents?.bid?.receivedAt ?? null;
  if (field === "askReceivedAt") return evidence?.priceEvents?.ask?.receivedAt ?? null;
  if (field === "bid") return leg?.raw?.bid ?? null;
  if (field === "ask") return leg?.raw?.ask ?? null;
  if (field === "premium") return leg?.premiumUsed ?? leg?.primeUsed ?? leg?.raw?.premiumUsed ?? leg?.raw?.primeUsed ?? null;
  return null;
}

/**
 * Une source, un enregistrement. SAFE et AGGRESSIVE sont un seul slot.
 * Le natif ne lit que la chaîne. Aucune source ne complète la preuve d'une autre.
 */
function recordsForSource(validation, source) {
  const mode = source === "SAFE" || source === "BALANCED_FALLBACK_SAFE"
    ? "SAFE"
    : source === "AGGRESSIVE" || source === "BALANCED_FALLBACK_AGGRESSIVE"
      ? "AGGRESSIVE"
      : source === "BALANCED" || source === "BALANCED_NATIVE"
        ? "BALANCED"
        : null;
  if (!mode) return null;
  if (mode === "BALANCED") {
    return (validation?.putCandidates ?? []).filter((put) => put && put.present !== false);
  }
  const record = validation?.contracts?.[mode];
  return record && record.present !== false ? [record] : [];
}

function recordContradictsLeg(record, leg) {
  const recordKey = contractKey(record);
  const legKey = contractKey(leg);
  if (recordKey && legKey && recordKey !== legKey) return true;
  if (known(record?.strike) && known(leg?.strike) && !sameStrike(record.strike, leg.strike)) return true;
  const contract = record?.contract && typeof record.contract === "object" ? record.contract : null;
  if (contract) {
    if (known(leg?.symbol) && known(contract.symbol) && upper(leg.symbol) !== upper(contract.symbol)) return true;
    if (known(leg?.expiration) && known(contract.expiration)) {
      const legExpiration = compactExpiration(leg.expiration);
      const recordExpiration = compactExpiration(contract.expiration);
      if (legExpiration && recordExpiration && legExpiration !== recordExpiration) return true;
    }
    if (known(leg?.right) && known(contract.right)) {
      const legRight = normalizeRight(leg.right);
      const recordRight = normalizeRight(contract.right);
      if (legRight && recordRight && legRight !== recordRight) return true;
    }
    if (known(leg?.tradingClass) && known(contract.tradingClass) && upper(leg.tradingClass) !== upper(contract.tradingClass)) return true;
    if (known(leg?.multiplier) && known(contract.multiplier) && String(leg.multiplier).trim() !== String(contract.multiplier).trim()) return true;
  }
  const pairs = [
    [record?.bid, shownQuote(leg, "bid")],
    [record?.ask, shownQuote(leg, "ask")],
    [record?.premium, shownQuote(leg, "premium")],
    [record?.generation, shownQuote(leg, "generation")],
    [record?.bidReceivedAt, shownQuote(leg, "bidReceivedAt")],
    [record?.askReceivedAt, shownQuote(leg, "askReceivedAt")],
    [record?.requestId, shownQuote(leg, "requestId")],
    [record?.quoteType, leg?.quoteType],
  ];
  return pairs.some(([stored, shown]) => known(shown) && known(stored) && !sameObservationValue(stored, shown));
}

/** Deux lignes de la même source sont la même observation seulement si la cotation et la preuve coïncident. */
function sameStoredObservation(left, right) {
  if (contractKey(left) !== contractKey(right) || !sameStrike(left?.strike, right?.strike)) return false;
  const fields = ["bid", "ask", "premium", "quoteType", "generation", "bidReceivedAt", "askReceivedAt", "requestId", "quoteReceivedAt"];
  if (fields.some((field) => !sameObservationValue(left?.[field], right?.[field]))) return false;
  if ((left?.admissible === true) !== (right?.admissible === true)) return false;
  if ((left?.financiallyAdmissible === true) !== (right?.financiallyAdmissible === true)) return false;
  const leftContract = left?.contract && typeof left.contract === "object" ? left.contract : {};
  const rightContract = right?.contract && typeof right.contract === "object" ? right.contract : {};
  return upper(leftContract.symbol) === upper(rightContract.symbol)
    && (compactExpiration(leftContract.expiration) ?? "") === (compactExpiration(rightContract.expiration) ?? "")
    && normalizeRight(leftContract.right) === normalizeRight(rightContract.right)
    && upper(leftContract.tradingClass) === upper(rightContract.tradingClass)
    && String(leftContract.multiplier ?? "").trim() === String(rightContract.multiplier ?? "").trim();
}

/**
 * Identité de l'observation déjà consignée pour UNE source.
 * SAFE, AGGRESSIVE et chaque repli ne lisent que leur slot.
 * Le natif ne lit que la chaîne, et seulement l'observation qui correspond.
 * Une preuve incomplète n'autorise pas la lecture d'une autre ligne du même conId.
 */
export function readStoredContractIdentity(validation, leg, source) {
  const key = contractKey(leg);
  if (!validation || !key || !(Number(leg?.strike) > 0)) {
    return insufficient(["conId", "strike"]);
  }
  const records = recordsForSource(validation, source);
  if (!records) return insufficient(["source"]);
  const pool = records.filter((record) => !recordContradictsLeg(record, leg));
  if (!pool.length) return insufficient(["validatorRecord"]);
  if (pool.length > 1 && pool.some((record) => !sameStoredObservation(pool[0], record))) {
    return insufficient(["conflictingRecords"]);
  }
  const identity = identityFromRecord(validation, pool[0]);
  if (identity.established && known(leg?.sessionId) && String(leg.sessionId).trim() !== identity.sessionId) {
    return insufficient(["legConflict"]);
  }
  return identity;
}

function sameDisplayedObservation(left, right) {
  if (!identitiesEqual(left, right)) return false;
  const fields = [
    "quoteType", "admissible", "financiallyAdmissible", "bid", "ask", "premium",
    "generation", "bidReceivedAt", "askReceivedAt", "requestId", "quoteReceivedAt",
  ];
  return fields.every((field) => sameObservationValue(left?.[field], right?.[field]));
}

export function identitiesEqual(left, right) {
  if (!left?.established || !right?.established) return false;
  return left.symbol === right.symbol
    && left.expiration === right.expiration
    && left.right === right.right
    && sameStrike(left.strike, right.strike)
    && left.conId === right.conId
    && left.tradingClass === right.tradingClass
    && left.multiplier === right.multiplier
    && left.sessionId === right.sessionId;
}

export function compareContractIdentities(left, right) {
  if (!left?.established || !right?.established) return "insufficient";
  return identitiesEqual(left, right) ? "match" : "distinct";
}

/** Libellé de régime déjà décidé par le validateur. N'en invente pas un nouveau. */
export function quoteRegimeLabel(quoteType, { indicative = false, contractKnown = false } = {}) {
  if (indicative === true) return "Résultats indicatifs hors séance";
  if (quoteType === "live") return "Marché live";
  if (quoteType === "delayed") return "Cotation différée";
  if (quoteType === "frozen") return "Cotation gelée";
  if (quoteType === "delayed_frozen") return "Cotation différée gelée";
  if (
    quoteType === "unconfirmed"
    || quoteType === "unknown"
    || quoteType === "unverified"
    || contractKnown === true
  ) {
    return "Données non confirmées";
  }
  return null;
}

export function contractColumnMarketLabel(item, mode) {
  const indicative = item?.actionability?.indicative === true;
  const contract = mode === "AGGRESSIVE"
    ? item?.ibkrValidation?.contracts?.AGGRESSIVE
    : item?.ibkrValidation?.contracts?.SAFE;
  if (!contract && indicative !== true) return null;
  return quoteRegimeLabel(contract?.quoteType ?? null, {
    indicative,
    contractKnown: Boolean(contract),
  });
}

/**
 * Lecture seule des décisions déjà produites par le moteur Combos.
 * N'infère pas qu'un contrat a été optimisé. Le ticker ne prouve pas le contrat.
 */
export function readComboEngineFact(combos, bucketKey, ticker) {
  const combo = comboForBucket(combos, bucketKey);
  const diagnostics = combo?.capDiagnosticsV2 ?? null;
  const pick = Array.isArray(combo?.picks)
    ? combo.picks.find((row) => sameTicker(row?.ticker, ticker)) ?? null
    : null;
  const scored = Array.isArray(diagnostics?.scoredPoolTickers) ? diagnostics.scoredPoolTickers : [];
  const notSelected = Array.isArray(diagnostics?.scoredPoolNotSelected)
    ? diagnostics.scoredPoolNotSelected.find((row) => sameTicker(row?.ticker, ticker))
    : null;
  const prePool = Array.isArray(diagnostics?.rejectedBeforeAllocation)
    ? diagnostics.rejectedBeforeAllocation.find((row) => sameTicker(row?.ticker, ticker))
    : null;
  return {
    diagnosticsPresent: diagnostics != null,
    selected: pick != null,
    inScoredPool: scored.some((row) => sameTicker(row, ticker)),
    optimizerReason: notSelected?.finalAllocationReason ?? notSelected?.rejectionReason ?? null,
    prePoolBlocker: prePool?.primaryBlocker ?? null,
    recordedStrike: strikeOf(pick?.strike ?? notSelected?.selectedLeg),
    recordedConId: pick?.conId ?? pick?.contractId ?? null,
  };
}

function engineBalancedResolution(engineRow, usableCapital) {
  if (!engineRow || typeof engineRow !== "object") return null;
  const capital = Number(usableCapital);
  const built = buildCapitalComboCandidate(engineRow, Number.isFinite(capital) ? capital : 0);
  return resolveBalancedLegSelection({
    candidate: built,
    maxSpreadPct: BALANCED_ENGINE_MAX_SPREAD_PCT,
  });
}

/** Relit la jambe BALANCED déjà résolue pour la ligne projetée transmise au moteur. */
export function resolveEngineBalancedLeg(engineRow, usableCapital) {
  return engineBalancedResolution(engineRow, usableCapital)?.selectedLeg ?? null;
}

function engineDecision(engineFact) {
  return engineFact?.selected === true
    || engineFact?.inScoredPool === true
    || Boolean(engineFact?.prePoolBlocker);
}

function executionForContract(contract, actionability) {
  const indicativeSession = actionability?.indicative === true;
  const actionable = actionability?.actionable === true;
  if (indicativeSession && contract?.financiallyAdmissible === true) {
    return { sessionValidated: false, indicative: true, executionLabel: "indicative — marché fermé" };
  }
  if (contract?.admissible === true && actionable) {
    return { sessionValidated: true, indicative: false, executionLabel: "validée IBKR" };
  }
  if (contract?.admissible !== true) {
    return { sessionValidated: false, indicative: false, executionLabel: "non admissible IBKR" };
  }
  return { sessionValidated: false, indicative: false, executionLabel: "non validée IBKR" };
}

/** Le libellé d'exécution suit le contrat affiché. Sans preuve individuelle, il n'est pas établi. */
function executionForDisplayed(displayed, actionability) {
  if (displayed?.established !== true) {
    return { sessionValidated: false, indicative: false, executionLabel: "non établie" };
  }
  return executionForContract(displayed, actionability);
}

function poolFromEngine({ viewModel, actionability, inEngine, engineFact }) {
  let poolAdmitted = false;
  let poolLabel = "non";
  let optimizerLabel = "non évalué";
  let motif = null;
  if (inEngine !== true) {
    motif = actionability?.reason ?? viewModel?.primaryReason ?? null;
  } else if (engineFact?.selected === true) {
    poolAdmitted = true;
    poolLabel = "oui";
    optimizerLabel = "sélectionné";
  } else if (engineFact?.inScoredPool === true) {
    poolAdmitted = true;
    poolLabel = "oui";
    optimizerLabel = engineFact.optimizerReason
      ? `non retenu (${engineFact.optimizerReason})`
      : "non retenu (motif indisponible)";
    motif = engineFact.optimizerReason ?? null;
  } else if (engineFact?.prePoolBlocker) {
    motif = engineFact.prePoolBlocker;
  } else if (engineFact?.diagnosticsPresent === false) {
    poolLabel = "non établi";
    motif = actionability?.reason ?? null;
  } else {
    motif = actionability?.reason ?? viewModel?.primaryReason ?? null;
  }
  return { poolAdmitted, poolLabel, optimizerLabel, motif };
}

function displayedProvenance(displayed, execution) {
  if (displayed?.established !== true) return "Diagnostic non établi";
  return quoteRegimeLabel(displayed.quoteType, {
    indicative: execution?.indicative === true,
    contractKnown: true,
  });
}

function contractHeading(prefix, identity) {
  if (!identity?.established) return prefix;
  const expiration = identity.expiration ? ` · échéance ${identity.expiration}` : "";
  const conId = identity.conIdNumber != null ? ` · conId ${identity.conIdNumber}` : "";
  return `${prefix} : ${identity.symbol} ${formatStrike(identity.strike)}${expiration}${conId}`;
}

function describeDistinctContract(evaluated, actionability, engineFact) {
  const execution = executionForContract(evaluated, actionability);
  const pool = poolFromEngine({
    viewModel: null,
    actionability,
    inEngine: true,
    engineFact,
  });
  const role = engineFact?.selected === true
    ? "sélectionné"
    : engineFact?.prePoolBlocker
      ? "exclu avant le pool"
      : engineFact?.inScoredPool === true
        ? "transmis au pool"
        : "évalué";
  return {
    heading: contractHeading(`Contrat distinct ${role} par le Combo`, evaluated),
    symbol: evaluated.symbol,
    strike: evaluated.strike,
    expiration: evaluated.expiration,
    conId: evaluated.conIdNumber,
    tradingClass: evaluated.tradingClass,
    multiplier: evaluated.multiplier,
    sessionId: evaluated.sessionId,
    provenanceLabel: quoteRegimeLabel(evaluated.quoteType, {
      indicative: execution.indicative,
      contractKnown: true,
    }),
    executionLabel: execution.executionLabel,
    poolLabel: pool.poolLabel,
    optimizerLabel: pool.optimizerLabel,
    motif: pool.motif,
  };
}

/**
 * Étapes d'admissibilité affichées sur la fiche.
 * Le moteur, le classement et l'allocation ne sont pas recalculés.
 * Sans correspondance exacte de contrat, aucun diagnostic du moteur n'est transféré.
 */
export function describeBalancedComboAdmission({
  viewModel = null,
  actionability = null,
  inEngine = false,
  engineFact = null,
  identity = null,
} = {}) {
  const locallyInteresting = viewModel?.available === true;
  const relation = identity?.relation
    ?? (inEngine === true && engineDecision(engineFact) ? "insufficient" : "legacy");
  const displayed = identity?.displayed ?? null;
  const evaluated = identity?.evaluated ?? null;

  if (relation === "insufficient") {
    const execution = executionForDisplayed(displayed, actionability);
    const known = displayed?.established === true;
    return {
      locallyInteresting,
      ...execution,
      poolAdmitted: false,
      poolLabel: "non établi",
      optimizerLabel: "non évalué",
      motif: "identité du contrat non établie",
      provenanceLabel: displayedProvenance(displayed, execution),
      identityRelation: "insufficient",
      displayedContractLabel: known ? contractHeading("Contrat affiché", displayed) : null,
      distinctContract: null,
    };
  }

  if (relation === "distinct") {
    const execution = executionForDisplayed(displayed, actionability);
    return {
      locallyInteresting,
      sessionValidated: execution.sessionValidated,
      indicative: execution.indicative,
      executionLabel: execution.executionLabel,
      poolAdmitted: false,
      poolLabel: "non",
      optimizerLabel: "non évalué",
      motif: null,
      provenanceLabel: displayedProvenance(displayed, execution),
      identityRelation: "distinct",
      displayedContractLabel: contractHeading("Contrat affiché", displayed),
      distinctContract: evaluated?.established
        ? describeDistinctContract(evaluated, actionability, engineFact)
        : null,
    };
  }

  if (relation === "match") {
    const execution = executionForDisplayed(displayed, actionability);
    const pool = poolFromEngine({ viewModel, actionability, inEngine, engineFact });
    return {
      locallyInteresting,
      ...execution,
      ...pool,
      provenanceLabel: displayedProvenance(displayed, execution),
      identityRelation: "match",
      displayedContractLabel: displayed?.established === true ? contractHeading("Contrat affiché", displayed) : null,
      distinctContract: null,
    };
  }

  const execution = executionForDisplayed(displayed, actionability);
  const pool = poolFromEngine({ viewModel, actionability, inEngine, engineFact });
  const known = displayed?.established === true;
  return {
    locallyInteresting,
    ...execution,
    ...pool,
    provenanceLabel: displayedProvenance(displayed, execution),
    identityRelation: "legacy",
    displayedContractLabel: known ? contractHeading("Contrat affiché", displayed) : null,
    distinctContract: null,
  };
}

/**
 * Relie la carte BALANCED au contrat réellement lu par le moteur Combos.
 * Le strike affiché n'est pas remplacé. La sélection du moteur n'est pas recalculée.
 */
export function bindBalancedComboAdmission({
  viewModel = null,
  actionability = null,
  inEngine = false,
  combos = null,
  validation = null,
  engineRow = null,
  usableCapital = null,
  ticker = null,
  displayedSourceLeg = null,
} = {}) {
  const symbol = upper(ticker || viewModel?.symbol || validation?.symbol);
  const engineFact = readComboEngineFact(combos, "BALANCED", symbol);
  let engineLeg = null;
  let engineSource = null;
  if (inEngine === true && engineRow) {
    const resolution = engineBalancedResolution(engineRow, usableCapital);
    engineLeg = resolution?.selectedLeg ?? null;
    engineSource = resolution?.source ?? null;
    const recordedStrike = strikeOf(engineFact.recordedStrike);
    const recordedKey = contractKey({ conId: engineFact.recordedConId });
    if (engineLeg && recordedStrike != null && !sameStrike(engineLeg.strike, recordedStrike)) {
      engineLeg = null;
    } else if (engineLeg && recordedKey && contractKey(engineLeg) !== recordedKey) {
      engineLeg = null;
    }
  }
  const evidence = displayedSourceLeg?.quoteEvidence ?? displayedSourceLeg?.raw?.quoteEvidence ?? null;
  const displayed = readStoredContractIdentity(validation, {
    // La carte fallback réutilise la jambe SAFE/AGRESSIF mappée : le conId
    // canonique reste sur la jambe brute, pas sur le view-model aplati.
    conId: viewModel?.conId
      ?? viewModel?.contractId
      ?? displayedSourceLeg?.conId
      ?? displayedSourceLeg?.raw?.conId
      ?? evidence?.contract?.conId
      ?? null,
    strike: viewModel?.strike ?? displayedSourceLeg?.strike ?? null,
    expiration: viewModel?.expiration ?? displayedSourceLeg?.expiration ?? displayedSourceLeg?.raw?.expiration ?? evidence?.contract?.expiration ?? null,
    symbol,
    right: viewModel?.right ?? displayedSourceLeg?.right ?? displayedSourceLeg?.raw?.right ?? evidence?.contract?.right ?? null,
    tradingClass: viewModel?.tradingClass ?? displayedSourceLeg?.tradingClass ?? displayedSourceLeg?.raw?.tradingClass ?? evidence?.contract?.tradingClass ?? null,
    multiplier: viewModel?.multiplier ?? displayedSourceLeg?.multiplier ?? displayedSourceLeg?.raw?.multiplier ?? evidence?.contract?.multiplier ?? null,
    bid: viewModel?.bid ?? displayedSourceLeg?.bid ?? displayedSourceLeg?.raw?.bid ?? null,
    ask: viewModel?.ask ?? displayedSourceLeg?.ask ?? displayedSourceLeg?.raw?.ask ?? null,
    premium: viewModel?.premium ?? displayedSourceLeg?.premiumUsed ?? displayedSourceLeg?.primeUsed ?? displayedSourceLeg?.premium ?? null,
    generation: displayedSourceLeg?.generation ?? evidence?.subscription?.generation ?? null,
    bidReceivedAt: displayedSourceLeg?.bidReceivedAt ?? evidence?.priceEvents?.bid?.receivedAt ?? null,
    askReceivedAt: displayedSourceLeg?.askReceivedAt ?? evidence?.priceEvents?.ask?.receivedAt ?? null,
    requestId: displayedSourceLeg?.requestId ?? evidence?.subscription?.reqId ?? null,
    quoteType: viewModel?.quoteType ?? displayedSourceLeg?.quoteType ?? null,
    quoteEvidence: evidence,
  }, viewModel?.source ?? null);
  const evaluated = engineLeg
    ? readStoredContractIdentity(validation, engineLeg, engineSource)
    : insufficient(["engineLeg"]);
  let relation = "legacy";
  if (inEngine === true) {
    if (displayed.established && evaluated.established) {
      relation = sameDisplayedObservation(displayed, evaluated) ? "match" : "distinct";
    } else if (engineDecision(engineFact)) {
      relation = "insufficient";
    }
  }
  return describeBalancedComboAdmission({
    viewModel,
    actionability,
    inEngine,
    engineFact,
    identity: { relation, displayed, evaluated },
  });
}

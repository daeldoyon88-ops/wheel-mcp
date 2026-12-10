import {
  BALANCED_LEG_SOURCES,
  BALANCED_NATIVE_REASON_CODES,
  getAggressivePriorityGrade,
  getLegDistancePct,
  getLegPeriodYieldPct,
  gradeLeg,
  normalizeOptionalPopDecimal,
  resolveBalancedLegSelection,
  resolveLegSpreadDiagnostics,
} from "./capitalComboPortfolio.js";

const IDENTITY_ORDER = Object.freeze({
  SAFE: 0,
  BALANCED: 1,
  AGGRESSIVE: 2,
});

const TOP_MIN_POP_PCT = 85;
const TOP_MAX_SPREAD_PCT = 20;

function readKnownEarningsDayCount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function rowHasEarningsVeto(row) {
  if (row?.recommendationDiagnostics?.earningsRisk === true) return true;
  if (row?.hasUpcomingEarningsBeforeExpiration === true) return true;
  if (row?.hasEarningsBeforeExpiration === true) return true;
  const days = readKnownEarningsDayCount(row?.earningsDaysUntil);
  return days != null && days >= 0 && days <= 7;
}

function readDefinitiveRejections(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value;
}

function vetoForMode(mode, { earningsRisk = false, definitiveRejections = null } = {}) {
  const code = definitiveRejections?.[mode];
  if (typeof code === "string" && code.trim()) {
    return { veto: true, vetoCode: code.trim() };
  }
  if (code === true) return { veto: true, vetoCode: "definitiveRejection" };
  if (mode === "AGGRESSIVE" && earningsRisk === true) {
    return { veto: true, vetoCode: "earningsRisk" };
  }
  return { veto: false, vetoCode: null };
}

export function resolveThreeLegR1Veto(row, mode) {
  return vetoForMode(mode, {
    earningsRisk: rowHasEarningsVeto(row),
    definitiveRejections: readDefinitiveRejections(row?.recommendationDiagnostics?.definitiveRejections),
  });
}

function nativeResolutionFromRow(row) {
  if (row?.balancedResolution && typeof row.balancedResolution === "object") {
    return row.balancedResolution;
  }
  const engine = resolveBalancedLegSelection({ candidate: row });
  if (engine?.source === BALANCED_LEG_SOURCES.NATIVE && engine.selectedLeg) return engine;
  const viewModel = row?.balancedCardViewModel;
  if (
    viewModel?.available === true &&
    viewModel?.source === BALANCED_LEG_SOURCES.NATIVE &&
    Number.isFinite(Number(viewModel?.strike))
  ) {
    return {
      source: BALANCED_LEG_SOURCES.NATIVE,
      selectedLeg: {
        strike: viewModel.strike,
        bid: viewModel.bid ?? null,
        ask: viewModel.ask ?? null,
        mid: viewModel.mid ?? null,
        premiumUsed: viewModel.premium ?? null,
        weeklyYield: viewModel.periodYieldPct ?? null,
        distancePct: viewModel.distancePct ?? null,
        popProfitEstimated: viewModel.popDecimal ?? null,
        spreadPct: viewModel.spreadPct ?? null,
        volume: viewModel.volume ?? null,
        openInterest: viewModel.openInterest ?? null,
        liquidity: { spreadPct: viewModel.spreadPct ?? null },
        optionSymbol: viewModel.optionSymbol ?? null,
        conId: viewModel.conId ?? null,
      },
      reasonCode: viewModel.primaryReason ?? BALANCED_NATIVE_REASON_CODES.SELECTED,
      primaryReason: viewModel.primaryReason ?? BALANCED_NATIVE_REASON_CODES.SELECTED,
    };
  }
  return engine;
}

/** Carnet requis pour l'exécution ; les métriques conservées ne remplacent pas une quote. */
export function resolvePrincipalLegMarketState(leg) {
  const positiveQuote = (value) => {
    const number = readKnownEarningsDayCount(value);
    return number != null && number > 0 ? number : null;
  };
  const bid = positiveQuote(leg?.bid);
  const ask = positiveQuote(leg?.ask);
  const bookValid = bid != null && ask != null && ask >= bid;
  const original = resolveLegSpreadDiagnostics(leg);
  // R3 : un carnet valide prime. Un carnet invalide ne peut fabriquer un spread calculé.
  const providedSpread = readKnownEarningsDayCount(leg?.liquidity?.spreadPct ?? leg?.spreadPct);
  const spreadDiag = bookValid
    ? original
    : resolveLegSpreadDiagnostics({
        ...leg,
        bid: undefined,
        ask: undefined,
        spreadPct: providedSpread,
        liquidity: { ...leg?.liquidity, spreadPct: providedSpread },
      });
  const rejectionReason = original.rejectionReason ?? spreadDiag.rejectionReason ?? null;
  const rawSpread = spreadDiag.spreadPct;
  const spreadPct = rawSpread != null && Number.isFinite(Number(rawSpread))
    ? Number(rawSpread)
    : null;
  const spreadRejected = Boolean(rejectionReason) || (spreadPct != null && spreadPct < 0);
  return { bookValid, spreadPct, spreadRejected, rejectionReason };
}

function evaluateLeg(mode, leg, { veto = false, vetoCode = null, allowPriority = false, source = null } = {}) {
  if (!leg || !Number.isFinite(Number(leg.strike))) {
    return {
      mode,
      present: false,
      admissible: false,
      executable: false,
      grade: "REJECT",
      reasonCode: "MISSING",
      veto: false,
      source: source ?? mode,
      leg: null,
    };
  }

  const market = resolvePrincipalLegMarketState(leg);
  const { spreadPct, spreadRejected } = market;
  const marketExecutable = market.bookValid && spreadPct != null && !spreadRejected;
  const periodYieldPct = getLegPeriodYieldPct(leg);
  const popDecimal = normalizeOptionalPopDecimal(leg.popProfitEstimated ?? leg.popEstimate);
  const popPct = popDecimal == null ? null : popDecimal * 100;
  const distancePct = getLegDistancePct(leg);
  const priority =
    allowPriority && !veto && marketExecutable
      ? getAggressivePriorityGrade({
          spreadPct,
          weeklyYieldPct: periodYieldPct,
          popDecimal,
          distancePct,
        })
      : null;
  const baseGrade = spreadRejected
    ? "REJECT"
    : !marketExecutable
      ? "WATCH"
      : gradeLeg({
        spreadPct,
        weeklyYieldPct: periodYieldPct,
        popDecimal,
      });
  const grade = veto ? "REJECT" : priority ?? baseGrade;
  const popKnown = Number.isFinite(popPct);
  const spreadFinite = spreadPct != null && spreadPct >= 0 && !spreadRejected;
  const gradeExecutable = grade === "A" || grade === "B";
  const admissible = !veto && !spreadRejected && grade !== "REJECT";
  const executable = admissible && gradeExecutable && popKnown && spreadFinite && marketExecutable;
  let reasonCode = null;
  if (veto) reasonCode = vetoCode || "earningsRisk";
  else if (market.rejectionReason) reasonCode = market.rejectionReason;
  else if (spreadPct != null && spreadPct < 0) reasonCode = "NEGATIVE_SPREAD_PCT";
  else if (grade === "REJECT") reasonCode = "GRADE_REJECT";
  else if (gradeExecutable && !popKnown) reasonCode = "POP_UNKNOWN";

  return {
    mode,
    present: true,
    admissible,
    executable,
    grade,
    popKnown,
    popPct,
    spreadPct,
    spreadFinite,
    distancePct: Number.isFinite(distancePct) ? distancePct : null,
    periodYieldPct: Number.isFinite(periodYieldPct) ? periodYieldPct : null,
    strike: Number(leg.strike),
    veto,
    reasonCode,
    source: source ?? mode,
    leg,
  };
}

function sameMeasuredNumber(left, right) {
  return Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= 1e-9;
}

function comparePrincipalLegs(left, right) {
  const gradeRank = (grade) => (grade === "A" ? 0 : grade === "B" ? 1 : 2);
  const gradeDelta = gradeRank(left.grade) - gradeRank(right.grade);
  if (gradeDelta) return gradeDelta;
  const leftSpread = Number.isFinite(left.spreadPct) ? left.spreadPct : Number.POSITIVE_INFINITY;
  const rightSpread = Number.isFinite(right.spreadPct) ? right.spreadPct : Number.POSITIVE_INFINITY;
  if (!sameMeasuredNumber(leftSpread, rightSpread)) return leftSpread - rightSpread;
  const leftPop = Number.isFinite(left.popPct) ? left.popPct : Number.NEGATIVE_INFINITY;
  const rightPop = Number.isFinite(right.popPct) ? right.popPct : Number.NEGATIVE_INFINITY;
  if (leftPop !== rightPop) return rightPop - leftPop;
  const leftDistance = Number.isFinite(left.distancePct) ? left.distancePct : Number.POSITIVE_INFINITY;
  const rightDistance = Number.isFinite(right.distancePct) ? right.distancePct : Number.POSITIVE_INFINITY;
  if (leftDistance !== rightDistance) return leftDistance - rightDistance;
  const leftYield = Number.isFinite(left.periodYieldPct) ? left.periodYieldPct : Number.NEGATIVE_INFINITY;
  const rightYield = Number.isFinite(right.periodYieldPct) ? right.periodYieldPct : Number.NEGATIVE_INFINITY;
  if (leftYield !== rightYield) return rightYield - leftYield;
  const leftStrike = Number.isFinite(left.strike) ? left.strike : Number.POSITIVE_INFINITY;
  const rightStrike = Number.isFinite(right.strike) ? right.strike : Number.POSITIVE_INFINITY;
  if (leftStrike !== rightStrike) return leftStrike - rightStrike;
  return (IDENTITY_ORDER[left.mode] ?? 9) - (IDENTITY_ORDER[right.mode] ?? 9);
}

function normalizeModeFilter(modeFilter) {
  const mode = String(modeFilter ?? "all").trim().toUpperCase();
  if (mode === "SAFE" || mode === "BALANCED" || mode === "AGGRESSIVE") return mode;
  return null;
}

/** Porte Top déjà utilisée pour le gagnant. Appliquée à chaque jambe avant le choix. */
function topGateFailure(entry) {
  if (entry?.veto === true) {
    return { code: "FINANCIAL_VETO", detail: entry.reasonCode || "veto" };
  }
  if (entry?.spreadPct != null && Number.isFinite(entry.spreadPct) && (entry.spreadPct > TOP_MAX_SPREAD_PCT || entry.spreadPct < 0)) {
    return { code: "SPREAD_ABOVE_TOP", detail: entry.spreadPct };
  }
  if (entry?.popKnown !== true || !(entry.popPct >= TOP_MIN_POP_PCT)) {
    return { code: "POP_BELOW_TOP", detail: entry?.popKnown === true ? entry.popPct : null };
  }
  if (entry?.executable !== true || (entry.grade !== "A" && entry.grade !== "B")) {
    return { code: "GRADE_NOT_ADMISSIBLE", detail: entry?.grade ?? null };
  }
  if (!(Number.isFinite(entry.spreadPct) && entry.spreadPct >= 0 && entry.spreadPct <= TOP_MAX_SPREAD_PCT)) {
    return { code: "SPREAD_ABOVE_TOP", detail: entry?.spreadPct ?? null };
  }
  return null;
}

function sessionFailure(entry, evaluateSessionLeg) {
  if (typeof evaluateSessionLeg !== "function") return null;
  const result = evaluateSessionLeg(entry);
  if (result === true || result?.ok === true) return null;
  if (result && typeof result === "object") {
    return { code: result.reasonCode || "CONTRACT_NOT_ADMISSIBLE", detail: result.detail ?? null };
  }
  return { code: "CONTRACT_NOT_ADMISSIBLE", detail: null };
}

function poolOf(entry) {
  if (!entry) return "NONE";
  if (entry.executable) return "EXECUTABLE";
  if (entry.admissible && entry.grade === "WATCH") return "WATCH";
  if (entry.admissible) return "SURVEILLANCE";
  return "NONE";
}

function emptySelection(exclusions, admission = null) {
  return {
    finalDisplayMode: "REJECT",
    finalDisplayGrade: "REJECT",
    selectedLeg: null,
    selectedLegSource: null,
    executable: false,
    topExecutableEligible: false,
    spreadPct: null,
    popPct: null,
    distancePct: null,
    periodYieldPct: null,
    strike: null,
    selectionPool: "NONE",
    legs: [],
    exclusions,
    admission: admission ?? { noneAdmissible: true, code: "NONE_ADMISSIBLE", mode: null, detail: null, consideredCount: 0 },
  };
}

const OBSERVED_REASON_LABELS = Object.freeze({
  quote_live_unconfirmed: "cotation live non confirmée",
  quote_delayed: "cotation différée",
  quote_frozen: "cotation gelée",
  quote_delayed_frozen: "cotation différée gelée",
  quote_unknown: "type de cotation inconnu",
  bid_invalid: "bid absent ou invalide",
  ask_invalid: "ask absent ou invalide",
  book_crossed: "carnet croisé",
  quote_evidence_missing: "preuve de cotation absente",
  quote_subscription_unproven: "souscription non prouvée",
  quote_live_regime_unproven: "régime live non prouvé",
  quote_bid_event_unproven: "bid non prouvé pour cette souscription",
  quote_ask_event_unproven: "ask non prouvé pour cette souscription",
  contract_missing: "contrat absent",
  premium_not_contract_bid: "prime différente du bid",
  spread_incoherent: "spread incohérent",
  spread_not_computable: "spread non calculable",
});

const CONTRACT_MODE_LABELS = Object.freeze({
  SAFE: "SAFE",
  AGGRESSIVE: "AGRESSIF",
  BALANCED: "BALANCED",
});

function labelObservedReason(code) {
  const text = String(code ?? "").trim();
  if (!text) return "motif inconnu";
  const bare = text.startsWith("contract:") ? text.slice("contract:".length) : text;
  return OBSERVED_REASON_LABELS[bare] ?? bare;
}

function usesFinancialContractReasons(actionability) {
  return actionability?.indicative === true || actionability?.financialMotifs === true;
}

function firstObservedContractReason(reasons) {
  if (!Array.isArray(reasons)) return null;
  for (const reason of reasons) {
    if (reason == null || reason === "") continue;
    const text = String(reason);
    if (text === "no_admissible_primary_contract") continue;
    return text.startsWith("contract:") ? text.slice("contract:".length) : text;
  }
  return null;
}

function observedContractRefusals(validation, actionability) {
  const financial = usesFinancialContractReasons(actionability);
  const contracts = validation?.contracts ?? {};
  const out = [];
  for (const mode of ["SAFE", "AGGRESSIVE"]) {
    const contract = contracts[mode];
    if (!contract || typeof contract !== "object") continue;
    const admissible = financial ? contract.financiallyAdmissible === true : contract.admissible === true;
    if (admissible) continue;
    const code = firstObservedContractReason(financial ? contract.financialReasons : contract.reasons);
    if (code) out.push({ mode, code });
  }
  return out;
}

/** Phrase du motif principal et des sous-motifs déjà produits par le validateur. */
export function formatNoAdmissiblePrimaryRefusal(validation, actionability = null) {
  const refusals = observedContractRefusals(validation, actionability);
  if (!refusals.length) return null;
  const parts = refusals.map((row) => `${CONTRACT_MODE_LABELS[row.mode] ?? row.mode} : ${labelObservedReason(row.code)}`);
  return `Aucun contrat principal admissible — ${parts.join(" — ")}`;
}

/**
 * Motif de surveillance aligné sur la décision réelle.
 * Les libellés de session reprennent le texte déjà affiché par le Lot B.
 */
export function describePrincipalAdmission(admission, actionability = null, validation = null) {
  if (!admission?.code) return null;
  const mode = admission.mode || "principal";
  const prefix = admission.noneAdmissible && admission.consideredCount > 1
    ? ["Aucun contrat principal admissible"]
    : [];
  if (admission.code === "SESSION_VALIDATION_INSUFFICIENT") {
    const detail = admission.detail ?? actionability?.reason ?? "motif inconnu";
    const precise = detail === "no_admissible_primary_contract"
      ? formatNoAdmissiblePrimaryRefusal(validation, actionability)
      : null;
    return {
      bucket: "watchOnly",
      label: "Non actionnable — validation IBKR requise",
      reasons: precise ? [precise] : [...prefix, `non validé IBKR : ${detail}`],
    };
  }
  if (admission.code === "CONTRACT_NOT_ADMISSIBLE") {
    const others = admission.consideredCount > 1
      ? observedContractRefusals(validation, actionability)
        .filter((row) => row.mode !== mode && row.code !== (admission.detail ?? null))
      : [];
    const reasons = [...prefix, `contrat ${mode} non admissible : ${admission.detail ?? "contrat_non_admissible"}`];
    for (const row of others) {
      reasons.push(`contrat ${CONTRACT_MODE_LABELS[row.mode] ?? row.mode} non admissible : ${row.code}`);
    }
    return {
      bucket: "watchOnly",
      label: "Non actionnable — contrat principal non validé IBKR",
      reasons,
    };
  }
  const labels = {
    SPREAD_ABOVE_TOP: "Spread supérieur au seuil du Top",
    POP_BELOW_TOP: "POP insuffisante",
    GRADE_NOT_ADMISSIBLE: "Grade non admissible",
    FINANCIAL_VETO: "Veto financier",
    NONE_ADMISSIBLE: "Aucun contrat principal admissible",
  };
  const specific = labels[admission.code] || "Aucun contrat principal admissible";
  const reasons = admission.code === "NONE_ADMISSIBLE" ? ["Aucun contrat principal admissible"] : [...prefix, specific];
  return { bucket: null, label: null, reasons };
}

function finiteStrike(leg) {
  const strike = Number(leg?.strike);
  return Number.isFinite(strike) ? strike : null;
}

function legFromBalancedViewModel(viewModel) {
  if (finiteStrike(viewModel) == null) return null;
  return {
    strike: viewModel.strike,
    bid: viewModel.bid ?? null,
    ask: viewModel.ask ?? null,
    mid: viewModel.mid ?? null,
    premiumUsed: viewModel.premium ?? null,
    weeklyYield: viewModel.periodYieldPct ?? null,
    distancePct: viewModel.distancePct ?? null,
    popProfitEstimated: viewModel.popDecimal ?? null,
    spreadPct: viewModel.spreadPct ?? null,
    volume: viewModel.volume ?? null,
    openInterest: viewModel.openInterest ?? null,
    liquidity: { spreadPct: viewModel.spreadPct ?? null },
    optionSymbol: viewModel.optionSymbol ?? null,
    conId: viewModel.conId ?? null,
  };
}

function sameDisplayedContract(strategyLeg, rowLeg) {
  const strategyStrike = finiteStrike(strategyLeg);
  const rowStrike = finiteStrike(rowLeg);
  if (strategyStrike == null || rowStrike == null || strategyStrike !== rowStrike) return false;
  const strategyConId = strategyLeg.conId ?? strategyLeg.contractId ?? null;
  const rowConId = rowLeg.conId ?? rowLeg.contractId ?? null;
  if (strategyConId == null || rowConId == null) return strategyConId == null;
  return Number(strategyConId) === Number(rowConId);
}

/**
 * Contrat réellement retenu par la stratégie BALANCED quand il n'y a pas de
 * native. Le filtre juge ce contrat (SAFE ou AGGRESSIVE), sans en choisir un autre.
 */
function resolveBalancedFallbackContract(resolution, candidate, safeLeg, aggressiveLeg) {
  if (resolution?.source === BALANCED_LEG_SOURCES.NATIVE) return null;
  const fromResolution = (mode, source) => {
    const rowLeg = mode === "SAFE" ? safeLeg : aggressiveLeg;
    const strategyLeg = resolution?.selectedLeg;
    const leg = sameDisplayedContract(strategyLeg, rowLeg) ? rowLeg : strategyLeg;
    if (finiteStrike(leg) == null) return null;
    return { mode, leg, source, allowPriority: mode === "AGGRESSIVE" };
  };
  if (resolution?.source === BALANCED_LEG_SOURCES.FALLBACK_SAFE) {
    return fromResolution("SAFE", resolution.source);
  }
  if (resolution?.source === BALANCED_LEG_SOURCES.FALLBACK_AGGRESSIVE) {
    return fromResolution("AGGRESSIVE", resolution.source);
  }
  const viewModel = candidate?.balancedCardViewModel;
  if (viewModel?.available !== true) return null;
  if (viewModel.source === BALANCED_LEG_SOURCES.FALLBACK_SAFE) {
    const leg = sameDisplayedContract({ strike: viewModel.strike, conId: viewModel.conId }, safeLeg)
      ? safeLeg
      : legFromBalancedViewModel(viewModel);
    if (finiteStrike(leg) == null) return null;
    return { mode: "SAFE", leg, source: viewModel.source, allowPriority: false };
  }
  if (viewModel.source === BALANCED_LEG_SOURCES.FALLBACK_AGGRESSIVE) {
    const leg = sameDisplayedContract({ strike: viewModel.strike, conId: viewModel.conId }, aggressiveLeg)
      ? aggressiveLeg
      : legFromBalancedViewModel(viewModel);
    if (finiteStrike(leg) == null) return null;
    return { mode: "AGGRESSIVE", leg, source: viewModel.source, allowPriority: true };
  }
  return null;
}

/**
 * Choix principal du scan. Ne modifie pas le classement des combinaisons.
 * Seule une jambe BALANCED_NATIVE peut occuper la troisième place.
 * Sous le filtre BALANCED, le contrat jugé est celui de la stratégie :
 * native, ou le fallback SAFE / AGGRESSIVE déjà retenu.
 */
export function selectPrincipalThreeLeg({
  safeLeg = null,
  aggressiveLeg = null,
  balancedResolution = null,
  candidate = null,
  earningsRisk = false,
  definitiveRejections = null,
  modeFilter = "all",
  evaluateSessionLeg = null,
} = {}) {
  const resolution = balancedResolution ?? (candidate ? nativeResolutionFromRow(candidate) : null);
  const rejections = readDefinitiveRejections(definitiveRejections);
  const safeVeto = vetoForMode("SAFE", { definitiveRejections: rejections });
  const balancedVeto = vetoForMode("BALANCED", { definitiveRejections: rejections });
  const aggressiveVeto = vetoForMode("AGGRESSIVE", { earningsRisk, definitiveRejections: rejections });
  const entries = [
    evaluateLeg("SAFE", safeLeg, safeVeto),
    evaluateLeg("AGGRESSIVE", aggressiveLeg, { ...aggressiveVeto, allowPriority: true }),
  ];

  const exclusions = [];
  const requestedMode = normalizeModeFilter(modeFilter);
  const nativeSource = resolution?.source ?? null;
  const nativeLeg =
    nativeSource === BALANCED_LEG_SOURCES.NATIVE && resolution?.selectedLeg ? resolution.selectedLeg : null;
  const fallbackContract = requestedMode === "BALANCED" && !nativeLeg
    ? resolveBalancedFallbackContract(resolution, candidate, safeLeg, aggressiveLeg)
    : null;
  if (nativeLeg) {
    entries.push(
      evaluateLeg("BALANCED", nativeLeg, {
        ...balancedVeto,
        source: BALANCED_LEG_SOURCES.NATIVE,
      }),
    );
  } else if (!fallbackContract) {
    exclusions.push({
      mode: "BALANCED",
      reasonCode:
        resolution?.reasonCode ||
        resolution?.primaryReason ||
        BALANCED_NATIVE_REASON_CODES.CHAIN_MISSING,
    });
  }

  const presentEntries = entries.filter((entry) => entry.present);
  let considered;
  if (requestedMode === "BALANCED" && !nativeLeg) {
    if (!fallbackContract) {
      considered = [];
    } else {
      const existing = presentEntries.find(
        (entry) => entry.mode === fallbackContract.mode && entry.leg === fallbackContract.leg,
      );
      const veto = fallbackContract.mode === "AGGRESSIVE" ? aggressiveVeto : safeVeto;
      const judged = existing
        ? { ...existing, source: fallbackContract.source }
        : evaluateLeg(fallbackContract.mode, fallbackContract.leg, {
            ...veto,
            allowPriority: fallbackContract.allowPriority === true,
            source: fallbackContract.source,
          });
      considered = judged?.present ? [judged] : [];
    }
  } else if (requestedMode) {
    considered = presentEntries.filter((entry) => entry.mode === requestedMode);
  } else {
    considered = presentEntries;
  }
  const failureByMode = new Map();
  const admissible = [];
  for (const entry of considered) {
    const gate = topGateFailure(entry);
    if (gate) {
      failureByMode.set(entry.mode, gate);
      continue;
    }
    const session = sessionFailure(entry, evaluateSessionLeg);
    if (session) {
      failureByMode.set(entry.mode, session);
      continue;
    }
    admissible.push(entry);
  }

  let winner = null;
  let selectionPool = "NONE";
  let topExecutableEligible = false;
  if (admissible.length > 0) {
    winner = admissible.slice().sort(comparePrincipalLegs)[0];
    selectionPool = "EXECUTABLE";
    topExecutableEligible = true;
  } else if (requestedMode) {
    winner = considered[0] ?? null;
    selectionPool = poolOf(winner);
  } else {
    const executablePool = presentEntries.filter((entry) => entry.executable);
    const watchPool = presentEntries.filter((entry) => entry.admissible && entry.grade === "WATCH");
    const surveillancePool = presentEntries.filter(
      (entry) => entry.admissible && !entry.executable && entry.grade !== "WATCH",
    );
    if (executablePool.length > 0) {
      winner = executablePool.slice().sort(comparePrincipalLegs)[0];
      selectionPool = "EXECUTABLE";
    } else if (watchPool.length > 0) {
      winner = watchPool.slice().sort(comparePrincipalLegs)[0];
      selectionPool = "WATCH";
    } else     if (surveillancePool.length > 0) {
      winner = surveillancePool.slice().sort(comparePrincipalLegs)[0];
      selectionPool = "SURVEILLANCE";
    }
  }

  for (const entry of presentEntries) {
    if (winner && (entry === winner || (entry.mode === winner.mode && entry.leg === winner.leg))) continue;
    if (requestedMode && entry.mode !== requestedMode) {
      exclusions.push({ mode: entry.mode, reasonCode: "FILTER_EXCLUDED" });
      continue;
    }
    const failure = failureByMode.get(entry.mode);
    exclusions.push({
      mode: entry.mode,
      reasonCode: entry.reasonCode || failure?.code || "OUTRANKED",
    });
  }
  exclusions.sort(
    (left, right) => (IDENTITY_ORDER[left.mode] ?? 9) - (IDENTITY_ORDER[right.mode] ?? 9),
  );

  const winnerFailure = winner ? failureByMode.get(winner.mode) ?? null : null;
  const consideredFailures = considered.map((entry) => failureByMode.get(entry.mode)).filter(Boolean);
  const unexplainedFailure = winnerFailure
    ?? consideredFailures.find((failure) => failure.code === "FINANCIAL_VETO")
    ?? consideredFailures[0]
    ?? null;
  const admission = topExecutableEligible
    ? { noneAdmissible: false, code: null, mode: winner.mode, detail: null, consideredCount: considered.length }
    : {
        noneAdmissible: true,
        code: unexplainedFailure?.code ?? "NONE_ADMISSIBLE",
        mode: winner?.mode ?? requestedMode ?? null,
        detail: unexplainedFailure?.detail ?? null,
        consideredCount: considered.length,
      };

  if (!winner) return emptySelection(exclusions, admission);

  return {
    finalDisplayMode: winner.mode,
    finalDisplayGrade: winner.grade,
    selectedLeg: winner.leg,
    selectedLegSource: winner.source,
    executable: winner.executable === true,
    topExecutableEligible,
    spreadPct: winner.spreadPct,
    popPct: winner.popPct,
    distancePct: winner.distancePct,
    periodYieldPct: winner.periodYieldPct,
    strike: winner.strike,
    selectionPool,
    legs: presentEntries.map((entry) => ({
      mode: entry.mode,
      grade: entry.grade,
      executable: entry.executable,
      source: entry.source,
      spreadPct: entry.spreadPct,
      popPct: entry.popPct,
    })),
    exclusions,
    admission,
  };
}

export function selectPrincipalThreeLegFromRow(row, options = {}) {
  const diagnostics = row?.recommendationDiagnostics ?? null;
  return selectPrincipalThreeLeg({
    safeLeg: row?.safeStrike ?? null,
    aggressiveLeg: row?.aggressiveStrike ?? null,
    candidate: row,
    earningsRisk: rowHasEarningsVeto(row),
    definitiveRejections: diagnostics?.definitiveRejections ?? null,
    modeFilter: options.modeFilter ?? "all",
    evaluateSessionLeg: options.evaluateSessionLeg ?? null,
  });
}

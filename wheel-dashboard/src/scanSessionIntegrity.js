import { resolveThreeLegR1Veto } from "./threeLegSelection.js";

// Lot B — intégrité des sessions de scan, verdicts IBKR et provenance des contrats.
//
// Module pur : aucun réseau, aucun état React, aucune formule financière. Il fournit
//   1. une identité unique par session de scan et des paramètres figés au lancement ;
//   2. la partition exacte des symboles transmis à IBKR en six catégories finales, les
//      causes de lot (timeout global, avertissement, enveloppe incohérente) et les doublons ;
//   3. le statut terminal d'une session dérivé des résultats observés (fonction partagée
//      par les chemins automatique et manuel) ;
//   4. la validation PAR CONTRAT (SAFE, AGGRESSIVE, chaîne de puts BALANCED) : identité,
//      type de cotation réellement signalé par TWS, carnet, prime, spread, fraîcheur ;
//   5. une validité qui expire avec le temps (fin de séance régulière NY ou expiration) ;
//   6. la projection « exécutable » d'une ligne (seuls les contrats admissibles) pour les
//      consommateurs (Top Wheel, Combos, Journal POP) et l'admission Journal par jambe ;
//   7. une surcouche de provenance qui remplace les champs de premier niveau hérités de
//      Yahoo (spot, expected move, bornes) par les valeurs IBKR de la même ligne.
//
// Frontière d'observation : le frontend voit ce qu'il a transmis et ce que le backend a
// répondu. Une absence de réponse n'est jamais un rejet financier ; un libellé de cotation
// absent n'est jamais « live » ; la valeur par défaut Ticker.marketDataType = 1 d'ib_async
// n'est jamais une preuve. IBKR (reqMktData) ne fournit pas d'heure de marché pour bid/ask :
// la seule heure disponible est l'heure de réception côté client (Ticker.time).

/** États internes du statut des données (informations de statut, pas des modes utilisateur). */
export const SCAN_DATA_STATUS = Object.freeze({
  IDLE: "idle",
  RUNNING: "running",
  VALIDATED: "validated",
  INCOMPLETE: "incomplete",
  INVALIDATED: "invalidated",
  YAHOO_FAILED: "yahoo_failed",
  IBKR_FAILED: "ibkr_failed",
  HISTORICAL: "historical",
});

/**
 * Statuts pour lesquels des lignes validées IBKR de la session peuvent être actionnables.
 * Une session incomplète (erreurs, timeouts, réponses manquantes, conflits) n'est jamais
 * actionnable : ses lignes validées restent consultables avec la mention d'incomplétude.
 */
const ACTIONABLE_SESSION_STATUSES = new Set([SCAN_DATA_STATUS.VALIDATED]);

export const IBKR_VERDICT_CATEGORIES = Object.freeze([
  "confirmedRetained",
  "confirmedFinancialRejected",
  "error",
  "timeout",
  "noVerdict",
  "integrityConflict",
]);

const QUOTE_TYPE_BY_CODE = Object.freeze({ 1: "live", 2: "frozen", 3: "delayed", 4: "delayed_frozen" });
const QUOTE_CODE_BY_LABEL = Object.freeze({ live: 1, frozen: 2, delayed: 3, delayed_frozen: 4 });
const KNOWN_QUOTE_LABELS = new Set(["live", "frozen", "delayed", "delayed_frozen"]);
/** Sources de spot issues d'une cotation courante (jamais la clôture précédente). */
const CURRENT_UNDERLYING_SOURCES = new Set(["marketPrice", "last", "mid"]);
const REQUIRED_OPTION_MULTIPLIER = "100";

const pad = (value, width = 2) => String(value).padStart(width, "0");
const normalizeSymbol = (value) => String(value ?? "").trim().toUpperCase();

function finiteOrNull(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function positiveOrNull(value) {
  const number = finiteOrNull(value);
  return number != null && number > 0 ? number : null;
}

function sameNumber(left, right) {
  const a = finiteOrNull(left);
  const b = finiteOrNull(right);
  return a != null && b != null && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

/** Expiration normalisée en YYYYMMDD (accepte YYYY-MM-DD ou YYYYMMDD). */
export function compactExpiration(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!/^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(text)) return null;
  const compact = text.replaceAll("-", "");
  const iso = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6)}`;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(iso) ? compact : null;
}

/** Lit un champ de la ligne IBKR mappée par le serveur, sinon de la ligne Python brute. */
function rowField(row, key) {
  if (row && row[key] !== undefined) return row[key];
  return row?.raw && typeof row.raw === "object" ? row.raw[key] : undefined;
}

// ---------------------------------------------------------------------------
// 1. Sessions
// ---------------------------------------------------------------------------
let sessionSequence = 0;

/**
 * Identifiant unique de session. Le préfixe YYYYMMDD_HHMMSS (heure locale) reste celui de
 * l'ancien formatScanSessionId ; le suffixe (millisecondes, type, séquence, aléa) empêche
 * deux scans lancés dans la même seconde de partager un identifiant (archives et Journal
 * POP sont indexés par scanSessionId).
 */
export function createScanSessionId(kind = "auto", date = new Date(), entropy = Math.random) {
  sessionSequence = (sessionSequence + 1) % 46656;
  const base =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const tag = kind === "manual" ? "m" : kind === "manual_test" ? "t" : "a";
  const random = Math.floor(Math.abs(Number(entropy()) || 0) * 1679616)
    .toString(36)
    .padStart(4, "0")
    .slice(-4);
  return `${base}_${pad(date.getMilliseconds(), 3)}${tag}${sessionSequence.toString(36).padStart(3, "0")}${random}`;
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function clonePlain(value) {
  if (Array.isArray(value)) return value.map(clonePlain);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined && typeof entry !== "function") out[key] = clonePlain(entry);
    }
    return out;
  }
  return value;
}

/** Session figée : identité, type (auto / manual / manual_test), paramètres effectifs copiés. */
export function createScanSession({ kind = "auto", params = {}, date = new Date() } = {}) {
  return deepFreeze({
    id: createScanSessionId(kind, date),
    kind,
    startedAt: date.toISOString(),
    params: clonePlain(params),
  });
}

/**
 * Identifiant de la session dont les lignes validées peuvent être actionnables, ou null.
 * Seule une session terminée et complète (VALIDATED) avec au moins une ligne validée l'est.
 * @param {{ id?: string, status?: string, actionable?: boolean } | null} sessionState
 */
export function resolveActionableSessionId(sessionState) {
  if (!sessionState || !sessionState.id) return null;
  if (sessionState.actionable !== true) return null;
  return ACTIONABLE_SESSION_STATUSES.has(sessionState.status) ? sessionState.id : null;
}

function validationStillValid(validation, nowMs) {
  const until = finiteOrNull(validation?.validUntilMs);
  const now = finiteOrNull(nowMs) ?? Date.now();
  return until != null && now < until;
}

/**
 * Barrière commune : une ligne n'est actionnable que si elle porte une validation IBKR
 * réussie appartenant à la session actionnable courante ET encore valide à `nowMs`
 * (la validation mémorisée expire sans nouveau scan).
 */
export function isRowActionableForSession(row, actionableSessionId, nowMs = Date.now()) {
  const validation = row?.ibkrValidation;
  return Boolean(
    actionableSessionId &&
      validation &&
      validation.validated === true &&
      validation.sessionId === actionableSessionId &&
      row?.scanSessionId === actionableSessionId &&
      validationStillValid(validation, nowMs)
  );
}

/** Motif identifiable de non-actionnabilité d'une ligne. */
export function resolveRowActionabilityReason(row, sessionState, nowMs = Date.now()) {
  const actionableSessionId = resolveActionableSessionId(sessionState);
  if (isRowActionableForSession(row, actionableSessionId, nowMs)) return null;
  if (!sessionState || !sessionState.id) return "no_scan_session";
  if (sessionState.status === SCAN_DATA_STATUS.RUNNING) return "scan_running";
  if (sessionState.status === SCAN_DATA_STATUS.HISTORICAL) return "historical_cache";
  if (sessionState.status === SCAN_DATA_STATUS.YAHOO_FAILED) return "yahoo_failed";
  if (sessionState.status === SCAN_DATA_STATUS.IBKR_FAILED) return "ibkr_failed";
  if (sessionState.status === SCAN_DATA_STATUS.INVALIDATED) return "session_invalidated";
  if (!row?.ibkrValidation) return "ibkr_validation_missing";
  if (row.ibkrValidation.sessionId !== sessionState.id || row?.scanSessionId !== sessionState.id) {
    return "other_session";
  }
  if (row.ibkrValidation.validated !== true) {
    return row.ibkrValidation.reasons?.[0] ?? "ibkr_validation_failed";
  }
  if (sessionState.status === SCAN_DATA_STATUS.INCOMPLETE) {
    return `session_incomplete:${sessionState.statusReason ?? "unknown"}`;
  }
  if (!validationStillValid(row.ibkrValidation, nowMs)) return "validation_expired";
  return sessionState.actionable === true ? "session_not_actionable" : "session_not_validated";
}

/** Prochaine échéance (ms) à laquelle une validation mémorisée des lignes expire, ou null. */
export function nextValidationExpiryMs(rows, nowMs = Date.now()) {
  let next = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    const until = finiteOrNull(row?.ibkrValidation?.validUntilMs);
    if (until != null && until > nowMs && (next == null || until < next)) next = until;
  }
  return next;
}

// ---------------------------------------------------------------------------
// 2. Séance régulière NY (09:30–16:00, lundi–vendredi). Jours fériés et fermetures
//    anticipées NON modélisés (limite documentée) : une cotation reçue un jour férié est
//    normalement signalée frozen par TWS et donc refusée par le contrôle du type.
// ---------------------------------------------------------------------------
const NY_TIME_ZONE = "America/New_York";
let nyFormatter = null;

function nyParts(ms) {
  if (!nyFormatter) {
    nyFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: NY_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
  }
  const parts = {};
  for (const part of nyFormatter.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: parts.weekday,
  };
}

function nyOffsetMs(ms) {
  const p = nyParts(ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Instant UTC (ms) d'une heure murale NY donnée. */
function nyWallClockToUtcMs(year, month, day, hour, minute) {
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0);
  let utc = wall - nyOffsetMs(wall);
  utc = wall - nyOffsetMs(utc);
  return utc;
}

function parseIsoMs(value) {
  if (value == null || value === "") return { ms: null, status: "missing" };
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) return { ms: null, status: "invalid" };
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? { ms, status: "ok" } : { ms: null, status: "invalid" };
}

/** Séance régulière NY contenant `ms`, ou null (week-end, avant 09:30, à partir de 16:00). */
export function resolveNyRegularSession(ms) {
  if (!Number.isFinite(ms)) return null;
  const p = nyParts(ms);
  if (p.weekday === "Sat" || p.weekday === "Sun") return null;
  const openMs = nyWallClockToUtcMs(p.year, p.month, p.day, 9, 30);
  const closeMs = nyWallClockToUtcMs(p.year, p.month, p.day, 16, 0);
  if (ms < openMs || ms >= closeMs) return null;
  return { ymd: `${p.year}${pad(p.month)}${pad(p.day)}`, openMs, closeMs };
}

/** Avertissement unique des recommandations hors séance. Ce n'est pas une validation temps réel. */
export const CLOSED_MARKET_INDICATIVE_WARNING = "Données indicatives — marché fermé";
/** Incomplétude isolable : les contrats admissibles restent consultables, la session non. */
export const CLOSED_MARKET_PARTIAL_INDICATIVE_WARNING = "Données indicatives — scan partiel — marché fermé";

/** Avertissement indicatif selon la complétude réelle de la session. */
export function closedMarketIndicativeWarning(sessionState) {
  if (sessionState?.indicative === true && sessionState.financialComplete === false) {
    return CLOSED_MARKET_PARTIAL_INDICATIVE_WARNING;
  }
  return CLOSED_MARKET_INDICATIVE_WARNING;
}

/**
 * Prochaine borne de la séance régulière déjà modélisée : clôture si la séance est ouverte,
 * sinon prochaine ouverture (lundi–vendredi 09:30 NY). Aucune nouvelle durée de fraîcheur.
 */
export function nextNyMarketBoundaryMs(nowMs) {
  if (!Number.isFinite(nowMs)) return null;
  const open = resolveNyRegularSession(nowMs);
  if (open) return open.closeMs;
  const p = nyParts(nowMs);
  for (let add = 0; add < 8; add += 1) {
    const stamp = new Date(Date.UTC(p.year, p.month - 1, p.day + add, 12, 0, 0));
    const openMs = nyWallClockToUtcMs(stamp.getUTCFullYear(), stamp.getUTCMonth() + 1, stamp.getUTCDate(), 9, 30);
    if (openMs <= nowMs) continue;
    if (resolveNyRegularSession(openMs + 60_000)) return openMs;
  }
  return null;
}

/** Jour calendaire NY (YYYYMMDD) d'un instant. */
export function nyDateKey(ms) {
  if (!Number.isFinite(ms)) return null;
  const p = nyParts(ms);
  return `${p.year}${pad(p.month)}${pad(p.day)}`;
}

/**
 * Contexte technique Yahoo réutilisé par une autre session (panneau manuel) : garanti
 * seulement s'il provient d'une session Yahoo réelle (jamais du cache historique) du même
 * jour de marché NY. Sinon la ligne reste consultable mais hors cohorte validée du Journal.
 */
export function isTechnicalContextGuaranteed(provenance, nowMs = Date.now()) {
  if (!provenance || provenance.reused !== true) return true;
  if (provenance.origin !== "yahoo_session") return false;
  const captured = Date.parse(String(provenance.capturedAt ?? ""));
  if (!Number.isFinite(captured)) return false;
  return nyDateKey(captured) === nyDateKey(nowMs);
}

/** Clôture régulière (16:00 NY) du jour d'expiration YYYYMMDD. */
function expirationCloseMs(expirationCompact) {
  if (!expirationCompact) return null;
  const year = Number(expirationCompact.slice(0, 4));
  const month = Number(expirationCompact.slice(4, 6));
  const day = Number(expirationCompact.slice(6, 8));
  return nyWallClockToUtcMs(year, month, day, 16, 0);
}

/**
 * Fraîcheur démontrable d'une cotation, à partir des seules données disponibles :
 * - tickTime (réception client du dernier paquet du ticker, horloge Python) doit être dans la
 *   fenêtre de cotation du scan [startedAt, endedAt] mesurée sur la même horloge ;
 * - elle ne peut pas être postérieure à l'instant de validation (horloge du navigateur ;
 *   suppose des horloges synchronisées, un serveur en avance bloque explicitement) ;
 * - elle doit appartenir à une séance régulière NY ;
 * - validUntil = min(clôture de cette séance, clôture du jour d'expiration).
 * Aucun âge maximal intra-séance n'est inventé (décision propriétaire).
 */
export function resolveQuoteFreshness({ tickTime, quoteWindow, expirationCompact, nowMs }) {
  const reasons = [];
  const tick = parseIsoMs(tickTime);
  const started = parseIsoMs(quoteWindow?.startedAt);
  const ended = parseIsoMs(quoteWindow?.endedAt);
  if (tick.status === "missing") reasons.push("quote_timestamp_missing");
  else if (tick.status === "invalid") reasons.push("quote_timestamp_invalid");
  if (started.status !== "ok" || ended.status !== "ok") reasons.push("quote_window_missing");
  let validUntilMs = null;
  if (tick.ms != null) {
    if (started.ms != null && tick.ms < started.ms) reasons.push("quote_timestamp_stale");
    if (ended.ms != null && tick.ms > ended.ms) reasons.push("quote_timestamp_future");
    else if (Number.isFinite(nowMs) && tick.ms > nowMs) reasons.push("quote_timestamp_future");
    const session = resolveNyRegularSession(tick.ms);
    if (!session) {
      reasons.push("quote_outside_regular_session");
    } else {
      const expiryClose = expirationCloseMs(expirationCompact);
      if (expiryClose == null) reasons.push("expiration_missing");
      else if (expiryClose <= tick.ms) reasons.push("contract_expired");
      validUntilMs = expiryClose == null ? session.closeMs : Math.min(session.closeMs, expiryClose);
      if (Number.isFinite(nowMs) && nowMs >= validUntilMs) reasons.push("validation_expired");
    }
  }
  return { fresh: reasons.length === 0, reasons, tickMs: tick.ms, validUntilMs: reasons.length === 0 ? validUntilMs : null };
}

/**
 * Motifs de fraîcheur qui ne sont que l'horloge de séance régulière. Ils bloquent la
 * validation temps réel, pas l'admissibilité financière, tant que le contrat n'est pas échu.
 * `contract_expired`, un horodatage incohérent ou une fenêtre absente restent refusés.
 */
function financialFreshnessReasons(freshness, expirationCompact, nowMs) {
  const expiryClose = expirationCloseMs(expirationCompact);
  const contractStillOpen = expiryClose != null && (!Number.isFinite(nowMs) || nowMs < expiryClose);
  if (!contractStillOpen) return freshness.reasons;
  const sessionClock = new Set(["quote_outside_regular_session"]);
  if (!freshness.reasons.includes("contract_expired")) sessionClock.add("validation_expired");
  return freshness.reasons.filter((reason) => !sessionClock.has(reason));
}

// ---------------------------------------------------------------------------
// 3. Type de cotation
// ---------------------------------------------------------------------------
function normalizeQuoteLabel(label, code) {
  const text = String(label ?? "").trim().toLowerCase();
  const fromCode = QUOTE_TYPE_BY_CODE[Number(code)] ?? null;
  if (text.startsWith("mixed")) return "mixed";
  if (KNOWN_QUOTE_LABELS.has(text)) {
    // Code et libellé contradictoires : traité comme inconnu, jamais l'un des deux au hasard.
    if (code != null && code !== "" && fromCode && fromCode !== text) return "contradiction";
    return text;
  }
  if (text && text !== "null" && text !== "undefined") return fromCode ? "contradiction" : "unknown";
  return fromCode ?? "unknown";
}

/**
 * Type de cotation AGRÉGÉ de la ligne (affichage seulement ; l'admission se fait par
 * contrat sur le callback réellement reçu). Le libellé reçu « live » provient de
 * Ticker.marketDataType, dont la valeur par défaut est 1 : il n'est jamais une preuve.
 */
export function resolveIbkrQuoteType(row) {
  const received = normalizeQuoteLabel(row?.marketDataTypeReceivedLabel, row?.marketDataTypeReceived);
  const requested = normalizeQuoteLabel(row?.marketDataTypeRequestedLabel, row?.marketDataTypeRequested);
  if (received === "contradiction" || requested === "contradiction") {
    return { quoteType: "unknown", received, requested, evidence: "code_label_contradiction" };
  }
  if (received === "frozen" || received === "delayed" || received === "delayed_frozen" || received === "mixed") {
    return { quoteType: received, received, requested, evidence: "ibkr_market_data_type_reported" };
  }
  if (received === "live") {
    return { quoteType: "unverified", received, requested, evidence: "ticker_attribute_defaults_to_live" };
  }
  return { quoteType: "unknown", received, requested, evidence: "market_data_type_not_reported" };
}

/** Type réellement signalé par TWS pour un contrat : dernier callback marketDataType reçu. */
export function resolveContractQuoteType(evidence) {
  const callbacks = Array.isArray(evidence?.marketDataTypeCallbacks)
    ? evidence.marketDataTypeCallbacks.map((value) => finiteOrNull(value)).filter((value) => value != null)
    : [];
  if (callbacks.length === 0) {
    return { quoteType: "unconfirmed", code: null, callbacks, evidence: "no_market_data_type_callback" };
  }
  const last = callbacks[callbacks.length - 1];
  const declaredLast = finiteOrNull(evidence?.marketDataTypeCallbackLast);
  if (declaredLast != null && declaredLast !== last) {
    return { quoteType: "unknown", code: null, callbacks, evidence: "callback_last_contradiction" };
  }
  const label = QUOTE_TYPE_BY_CODE[last] ?? "unknown";
  return { quoteType: label, code: last, callbacks, evidence: "tws_market_data_type_callback" };
}

// ---------------------------------------------------------------------------
// 4. Partition des verdicts IBKR, causes de lot et doublons
// ---------------------------------------------------------------------------
function verdictKindFromRejectedRow(row) {
  const status = String(row?.status ?? "").trim().toLowerCase();
  if (status === "timeout") return "timeout";
  if (status === "error") return "error";
  if (status === "rejected") return "financial_rejected";
  return "status_missing";
}

function verdictKindFromErrorRow(row) {
  const text = String(row?.error ?? row?.reason ?? "").trim().toLowerCase();
  if (!text) return "status_missing";
  return text.includes("timeout") ? "timeout" : "error";
}

function stableJson(value) {
  return JSON.stringify(value, (_key, entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]]));
  });
}

function legSignature(value) {
  if (!value || typeof value !== "object") return "-";
  const ev = value.quoteEvidence ?? null;
  return [
    finiteOrNull(value.strike),
    finiteOrNull(value.bid),
    finiteOrNull(value.ask),
    finiteOrNull(value.mid),
    finiteOrNull(value.primeUsed),
    finiteOrNull(value.spreadPct),
    finiteOrNull(value.conId),
    value.localSymbol ?? "",
    finiteOrNull(value.impliedVolatility),
    value.quoteTimestamp ?? "",
    value.primeReason ?? null,
    value.usedInExpectedMove ?? null,
    ev ? stableJson(ev) : "",
  ].join("/");
}

/** Signature de tous les attributs consommés d'une ligne retenue (doublons contradictoires). */
function retainedSignature(row) {
  const puts = Array.isArray(rowField(row, "putCandidates")) ? rowField(row, "putCandidates") : [];
  const em = Array.isArray(rowField(row, "expectedMoveOptions")) ? rowField(row, "expectedMoveOptions") : [];
  return JSON.stringify([
    compactExpiration(row?.expiration),
    finiteOrNull(row?.currentPrice),
    finiteOrNull(row?.underlyingPrice),
    rowField(row, "underlyingPriceSource") ?? null,
    rowField(row, "underlyingPriceInput") ?? null,
    stableJson(rowField(row, "underlyingQuoteEvidence") ?? null),
    finiteOrNull(row?.expectedMove),
    finiteOrNull(row?.lowerBound),
    finiteOrNull(row?.upperBound),
    finiteOrNull(row?.targetPremium),
    row?.marketDataTypeReceived ?? null,
    row?.marketDataTypeReceivedLabel ?? null,
    row?.marketDataTypeRequested ?? null,
    row?.dataTradable ?? null,
    legSignature(row?.safeStrike),
    legSignature(row?.aggressiveStrike),
    puts.map(legSignature),
    em.map((leg) => [leg?.role ?? null, legSignature(leg)]),
    stableJson(rowField(row, "quoteWindow") ?? null),
  ]);
}

/** Cause de lot d'une enveloppe HTTP 200 (timeout global, erreur, avertissement, échéance). */
function batchEnvelopeCause(payload, expectedCompact) {
  const warnings = Array.isArray(payload?.warnings) ? payload.warnings.map((w) => String(w)) : [];
  if (payload?.ok === false) {
    const error = String(payload?.error ?? "ibkr_payload_not_ok");
    return { cause: error.toLowerCase().includes("timeout") ? "batch_timeout" : "batch_not_ok", detail: error };
  }
  if (warnings.some((w) => w === "ibkr_shadow_batch_timeout" || w.toLowerCase().includes("timeout"))) {
    return { cause: "batch_timeout", detail: warnings.join(" | ") };
  }
  const envelopeExpiration = compactExpiration(payload?.expiration);
  if ((expectedCompact || payload?.expiration != null) && !envelopeExpiration) {
    return { cause: "envelope_expiration_invalid", detail: String(payload?.expiration ?? "") };
  }
  if (expectedCompact && envelopeExpiration !== expectedCompact) {
    return { cause: "envelope_expiration_mismatch", detail: `${envelopeExpiration}≠${expectedCompact}` };
  }
  if (payload?.source != null && String(payload.source).trim().toUpperCase() !== "IBKR") {
    return { cause: "envelope_source_invalid", detail: String(payload.source) };
  }
  // Avertissements DEV (affichage hors séance) : les lignes sont déjà non négociables.
  const blocking = warnings.filter((w) => !/^DEV\b/i.test(w));
  if (blocking.length > 0) return { cause: "batch_warning", detail: blocking.join(" | ") };
  return null;
}

/**
 * Partition exacte des symboles uniques transmis, causes de lot et compteurs distincts :
 * attempted (transmis) / receptionAttested (lot reçu, HTTP OK) / verdictObserved (verdict
 * explicite par symbole) / analyzed (analyse financière démontrée : retenu ou rejet financier).
 * @param {{ batches: Array<{ symbols: string[], payload?: any, error?: unknown }>, expectedExpiration?: string|null }} input
 */
export function classifyIbkrVerdicts({ batches = [], expectedExpiration = null } = {}) {
  const expectedCompact = compactExpiration(expectedExpiration);
  const transmitted = [];
  const transmittedSet = new Set();
  const duplicateTransmissions = [];
  const observations = new Map();
  const unexpected = new Map();
  const batchFailures = [];
  const missingVerdictCauses = new Map();
  const receptionAttested = new Set();
  const verdictObserved = new Set();

  const observe = (symbol, observation) => {
    if (observation.kind !== "status_missing") verdictObserved.add(symbol);
    if (!observations.has(symbol)) observations.set(symbol, []);
    observations.get(symbol).push(observation);
  };
  const recordFailure = (batchIndex, symbols, cause, detail) => {
    batchFailures.push({ batchIndex, symbols: [...symbols], cause, detail });
    for (const symbol of symbols) {
      if (!missingVerdictCauses.has(symbol)) missingVerdictCauses.set(symbol, cause);
    }
  };

  (Array.isArray(batches) ? batches : []).forEach((batch, batchIndex) => {
    // Appartenance au lot (doublons de transmission compris) : un verdict rendu dans un lot
    // qui a bien demandé le symbole n'est jamais « inattendu ».
    const batchMembers = new Set();
    for (const raw of Array.isArray(batch?.symbols) ? batch.symbols : []) {
      const symbol = normalizeSymbol(raw);
      if (!symbol) continue;
      batchMembers.add(symbol);
      if (transmittedSet.has(symbol)) {
        duplicateTransmissions.push(symbol);
        continue;
      }
      transmittedSet.add(symbol);
      transmitted.push(symbol);
    }
    const payload = batch?.payload;
    if (batch?.error != null || !payload || typeof payload !== "object" || Array.isArray(payload)) {
      recordFailure(
        batchIndex,
        batchMembers,
        batch?.error != null ? "batch_request_failed" : "batch_no_payload",
        String(batch?.error?.message ?? batch?.error ?? "no_payload"),
      );
      return;
    }
    for (const symbol of batchMembers) receptionAttested.add(symbol);
    const envelope = batchEnvelopeCause(payload, expectedCompact);
    if (envelope) recordFailure(batchIndex, batchMembers, envelope.cause, envelope.detail);
    const envelopeConflict = envelope?.cause?.startsWith("envelope_");
    const observeInEnvelope = (symbol, observation) => {
      if (observation.kind === "status_missing") {
        if (!envelope) observe(symbol, observation);
        return;
      }
      if (envelopeConflict) {
        observe(symbol, { kind: "integrity_conflict", reason: envelope.cause });
      } else if (envelope) {
        // Une ligne explicite reste observable dans un lot en échec, sans attester son analyse.
        verdictObserved.add(symbol);
      } else {
        observe(symbol, observation);
      }
    };
    const inBatch = (symbol) => {
      if (batchMembers.has(symbol)) return true;
      unexpected.set(symbol, (unexpected.get(symbol) ?? 0) + 1);
      return false;
    };
    for (const row of Array.isArray(payload.shortlist) ? payload.shortlist : []) {
      const symbol = normalizeSymbol(row?.symbol ?? row?.ticker);
      if (!symbol || !inBatch(symbol)) continue;
      const rowExpiration = compactExpiration(row?.expiration);
      if (row?.status != null && String(row.status).trim().toLowerCase() !== "kept") {
        observeInEnvelope(symbol, { kind: "status_missing" });
      } else if (expectedCompact && rowExpiration && rowExpiration !== expectedCompact) {
        observeInEnvelope(symbol, { kind: "integrity_conflict", reason: "expiration_mismatch" });
      } else {
        observeInEnvelope(symbol, { kind: "retained", signature: retainedSignature(row) });
      }
    }
    for (const row of Array.isArray(payload.rejected) ? payload.rejected : []) {
      const symbol = normalizeSymbol(row?.symbol);
      if (!symbol || !inBatch(symbol)) continue;
      observeInEnvelope(symbol, { kind: verdictKindFromRejectedRow(row), reason: row?.reason ?? null });
    }
    for (const row of Array.isArray(payload.errors) ? payload.errors : []) {
      const symbol = normalizeSymbol(row?.symbol);
      if (!symbol || !inBatch(symbol)) continue;
      observeInEnvelope(symbol, { kind: verdictKindFromErrorRow(row), reason: row?.error ?? null, fromErrorsList: true });
    }
  });

  const counts = Object.fromEntries(IBKR_VERDICT_CATEGORIES.map((category) => [category, 0]));
  const bySymbol = {};
  const duplicateResponses = [];
  const contradictoryDuplicates = [];
  const assign = (symbol, category, reason) => {
    counts[category] += 1;
    bySymbol[symbol] = { category, reason };
  };

  for (const symbol of transmitted) {
    const list = observations.get(symbol) ?? [];
    if (list.length === 0) {
      assign(symbol, "noVerdict", missingVerdictCauses.get(symbol) ?? "absent_from_response");
      continue;
    }
    const invalidIdentity = list.find((entry) => entry.kind === "integrity_conflict");
    if (invalidIdentity) {
      assign(symbol, "integrityConflict", invalidIdentity.reason);
      continue;
    }
    // La liste errors du backend duplique les lignes rejected en erreur : même verdict.
    const kinds = new Set(list.map((entry) => entry.kind));
    if (kinds.size > 1) {
      assign(symbol, "integrityConflict", `contradictory_verdicts:${[...kinds].sort().join("+")}`);
      continue;
    }
    const [kind] = kinds;
    if (kind === "retained") {
      const signatures = new Set(list.map((entry) => entry.signature));
      if (signatures.size > 1) {
        contradictoryDuplicates.push(symbol);
        assign(symbol, "integrityConflict", "contradictory_retained_rows");
        continue;
      }
      if (list.length > 1) duplicateResponses.push(symbol);
      assign(symbol, "confirmedRetained", null);
      continue;
    }
    const nonErrorListEntries = list.filter((entry) => !entry.fromErrorsList);
    if (nonErrorListEntries.length > 1) duplicateResponses.push(symbol);
    const reason = list.find((entry) => entry.reason != null)?.reason ?? null;
    if (kind === "financial_rejected") {
      const reasons = new Set(list.map((entry) => String(entry.reason ?? "").trim()).filter(Boolean));
      if (reasons.size > 1) {
        contradictoryDuplicates.push(symbol);
        assign(symbol, "integrityConflict", "contradictory_financial_rejections");
      } else {
        assign(symbol, "confirmedFinancialRejected", [...reasons][0] ?? null);
      }
    } else if (kind === "timeout") assign(symbol, "timeout", reason);
    else if (kind === "error") assign(symbol, "error", reason);
    else assign(symbol, "noVerdict", "status_missing");
  }

  const total = IBKR_VERDICT_CATEGORIES.reduce((sum, category) => sum + counts[category], 0);
  const retainedSymbols = transmitted.filter((symbol) => bySymbol[symbol]?.category === "confirmedRetained");
  const incompleteCauses = [];
  if (batchFailures.length > 0) incompleteCauses.push(...new Set(batchFailures.map((failure) => failure.cause)));
  if (counts.timeout > 0) incompleteCauses.push("symbol_timeouts");
  if (counts.error > 0) incompleteCauses.push("symbol_errors");
  if (counts.noVerdict > 0) incompleteCauses.push("missing_verdicts");
  if (counts.integrityConflict > 0) incompleteCauses.push("integrity_conflicts");
  if (unexpected.size > 0) incompleteCauses.push("unexpected_symbols");
  return {
    transmittedCount: transmitted.length,
    transmitted,
    counts,
    bySymbol,
    retainedSymbols,
    unexpected: [...unexpected.keys()].sort(),
    unexpectedCount: unexpected.size,
    duplicateTransmissions,
    duplicateResponses,
    contradictoryDuplicates,
    batchFailures,
    counters: {
      attempted: transmitted.length,
      receptionAttested: transmitted.filter((symbol) => receptionAttested.has(symbol)).length,
      verdictObserved: verdictObserved.size,
      analyzed: counts.confirmedRetained + counts.confirmedFinancialRejected,
    },
    partitionValid: total === transmitted.length,
    incompleteCauses,
    incomplete: incompleteCauses.length > 0 || total !== transmitted.length,
  };
}

/**
 * Restreint un payload IBKR aux symboles transmis dans ce lot ; la shortlist ne garde que
 * les retenus confirmés (pas de symbole inattendu, pas de conflit d'intégrité) et une seule
 * ligne par symbole (doublons identiques uniquement : les contradictoires sont exclus).
 */
export function sanitizeIbkrPayloadForVerdicts(payload, batchSymbols, verdicts) {
  if (!payload || typeof payload !== "object") return payload;
  const allowed = new Set((batchSymbols ? [...batchSymbols] : []).map(normalizeSymbol));
  const retained = new Set(verdicts?.retainedSymbols ?? []);
  const symbolOf = (row) => normalizeSymbol(row?.symbol ?? row?.ticker);
  const keep = (rows, predicate) => (Array.isArray(rows) ? rows.filter(predicate) : rows);
  const seen = new Set();
  return {
    ...payload,
    shortlist: keep(payload.shortlist, (row) => {
      const symbol = symbolOf(row);
      if (!allowed.has(symbol) || !retained.has(symbol) || seen.has(symbol)) return false;
      seen.add(symbol);
      return true;
    }),
    rejected: keep(payload.rejected, (row) => allowed.has(symbolOf(row))),
    errors: keep(payload.errors, (row) => allowed.has(symbolOf(row))),
    shortlistDev: keep(payload.shortlistDev, (row) => allowed.has(symbolOf(row))),
  };
}

/** Réponse IBKR arrivée pour une session qui n'est plus la session active. */
export class IbkrSessionSupersededError extends Error {
  constructor(sessionId) {
    super(`Session ${sessionId ?? "?"} remplacée pendant l'analyse IBKR`);
    this.name = "IbkrSessionSupersededError";
    this.sessionId = sessionId ?? null;
  }
}

/**
 * Transport IBKR lié à une session, sans toucher la boucle IBKR appelante :
 * - chaque lot transmis est consigné dans `batches` (réponse brute ou erreur), pour la partition ;
 * - une réponse reçue après remplacement de la session lève IbkrSessionSupersededError
 *   (aucun lot supplémentaire n'est envoyé) ;
 * - le payload rendu à la boucle est assaini par les verdicts de CE lot (enveloppe comprise :
 *   un lot dont l'échéance d'enveloppe diffère de la requête ne retient aucune ligne).
 */
export function createSessionBoundIbkrCaller({ call, isSessionCurrent, batches, sessionId = null, expectedExpiration = null }) {
  if (typeof call !== "function") throw new TypeError("call must be a function");
  return async (request) => {
    const symbols = (Array.isArray(request?.tickers) ? request.tickers : []).map(normalizeSymbol).filter(Boolean);
    let payload;
    try {
      payload = await call(request);
    } catch (error) {
      batches.push({ symbols, error });
      throw error;
    }
    if (typeof isSessionCurrent === "function" && !isSessionCurrent()) {
      throw new IbkrSessionSupersededError(sessionId);
    }
    batches.push({ symbols, payload });
    if (!payload || typeof payload !== "object") return payload;
    const batchVerdicts = classifyIbkrVerdicts({ batches: [{ symbols, payload }], expectedExpiration });
    return sanitizeIbkrPayloadForVerdicts(payload, new Set(symbols), batchVerdicts);
  };
}

/** Résumé compact (JSON) des verdicts, pour l'état React, le panneau et les archives. */
export function summarizeIbkrVerdicts(verdicts) {
  if (!verdicts) return null;
  return {
    transmittedCount: verdicts.transmittedCount,
    counts: { ...verdicts.counts },
    counters: { ...(verdicts.counters ?? {}) },
    unexpected: [...verdicts.unexpected],
    unexpectedCount: verdicts.unexpectedCount,
    duplicateTransmissions: [...verdicts.duplicateTransmissions],
    duplicateResponses: [...verdicts.duplicateResponses],
    contradictoryDuplicates: [...(verdicts.contradictoryDuplicates ?? [])],
    batchFailureCount: verdicts.batchFailures.length,
    batchFailureCauses: [...new Set(verdicts.batchFailures.map((failure) => failure.cause))],
    partitionValid: verdicts.partitionValid,
    incompleteCauses: [...(verdicts.incompleteCauses ?? [])],
    incomplete: verdicts.incomplete,
  };
}

// ---------------------------------------------------------------------------
// 5. Statut terminal d'une session (partagé : automatique et manuel)
// ---------------------------------------------------------------------------
const CAUSE_TO_REASON = {
  batch_timeout: "ibkr_batch_timeout",
  batch_not_ok: "ibkr_batch_not_ok",
  batch_request_failed: "ibkr_batch_request_failed",
  batch_no_payload: "ibkr_batch_no_payload",
  envelope_expiration_mismatch: "ibkr_envelope_expiration_mismatch",
  envelope_expiration_invalid: "ibkr_envelope_expiration_invalid",
  envelope_source_invalid: "ibkr_envelope_source_invalid",
  batch_warning: "ibkr_batch_warning",
  symbol_timeouts: "ibkr_symbol_timeouts",
  symbol_errors: "ibkr_symbol_errors",
  missing_verdicts: "ibkr_partial_response",
  integrity_conflicts: "ibkr_integrity_conflict",
  unexpected_symbols: "ibkr_unexpected_symbols",
};

/**
 * Incomplétude isolable : le transport et la partition donnent déjà un verdict à
 * chaque symbole transmis, sans échec de lot ni symbole inattendu, et au moins
 * une analyse financière est démontrée. Les seuls écarts encore possibles sont
 * alors des catégories terminales par symbole (timeout, erreur, absence de
 * verdict, conflit individuel), déjà exclues des retenus. Un défaut d'enveloppe,
 * de lot ou de provenance globale laisse le transport incomplet : il n'est pas
 * isolable. Aucun code d'erreur n'est traité à part.
 */
export function incompletenessIsIsolatable(verdicts, transportComplete) {
  if (transportComplete !== true || !verdicts || typeof verdicts !== "object") return false;
  if (verdicts.partitionValid !== true) return false;
  const batchFailures = verdicts.batchFailureCount ??
    (Array.isArray(verdicts.batchFailures) ? verdicts.batchFailures.length : 0);
  if (batchFailures > 0) return false;
  if ((verdicts.unexpectedCount ?? 0) > 0) return false;
  if (verdicts.incomplete !== true) return false;
  const analyzed = verdicts.counters?.analyzed;
  return typeof analyzed === "number" && analyzed > 0;
}

/**
 * Statut terminal dérivé des résultats observés. Distingue :
 * - transportComplete : chaque lot reçu (HTTP OK), sans cause de lot ;
 * - financialComplete : chaque symbole transmis a un verdict explicite et cohérent ;
 * - validatedCount : lignes dont au moins un contrat principal est admissible en temps réel.
 * VALIDATED (actionnable) exige les trois. Une session incomplète n'est jamais
 * exécutable et n'est jamais présentée comme validée.
 * Hors séance, si l'incomplétude est seulement isolable, les lignes déjà jugées
 * admissibles par le validateur commun restent consultables. Le motif d'échec
 * et les compteurs restent ceux du scan.
 */
export function resolveIbkrSessionOutcome({ verdicts, appliedRows = [] } = {}) {
  const summary = summarizeIbkrVerdicts(verdicts);
  const rows = Array.isArray(appliedRows) ? appliedRows : [];
  const validatedCount = rows.filter((row) => row?.ibkrValidation?.validated === true).length;
  const causes = verdicts?.incompleteCauses ?? [];
  const transportComplete = (verdicts?.transmittedCount ?? 0) > 0 &&
    verdicts.counters.receptionAttested === verdicts.transmittedCount &&
    verdicts.batchFailures.length === 0 && verdicts.unexpectedCount === 0;
  const financialComplete = Boolean(verdicts) && verdicts.incomplete !== true && verdicts.partitionValid === true;
  const firstCause = causes[0] ?? null;
  const base = { verdicts: summary, transportComplete, financialComplete, validatedCount, displayedCount: rows.length };
  if (!verdicts || verdicts.transmittedCount === 0) {
    return { ...base, status: SCAN_DATA_STATUS.IBKR_FAILED, reason: "ibkr_nothing_transmitted", actionable: false };
  }
  const timeoutWithRows = firstCause === "batch_timeout" && verdicts.counters.verdictObserved > 0;
  const noUsableVerdict = verdicts.counts.integrityConflict === 0 && verdicts.counters.analyzed === 0 && !timeoutWithRows;
  if (noUsableVerdict) {
    const reason = firstCause ? CAUSE_TO_REASON[firstCause] ?? `ibkr_${firstCause}` : "ibkr_empty_response";
    return { ...base, status: SCAN_DATA_STATUS.IBKR_FAILED, reason, actionable: false };
  }
  if (!financialComplete) {
    const reason = firstCause ? CAUSE_TO_REASON[firstCause] ?? `ibkr_${firstCause}` : "ibkr_partial_response";
    const indicativeCount = rows.filter((row) => row?.ibkrValidation?.indicativeEligible === true).length;
    if (indicativeCount > 0 && incompletenessIsIsolatable(verdicts, transportComplete)) {
      return { ...base, status: SCAN_DATA_STATUS.INCOMPLETE, reason, actionable: false, indicative: true };
    }
    return { ...base, status: SCAN_DATA_STATUS.INCOMPLETE, reason, actionable: false };
  }
  if ((verdicts.counts?.confirmedRetained ?? 0) === 0) {
    return { ...base, status: SCAN_DATA_STATUS.VALIDATED, reason: "no_ibkr_retained", actionable: false };
  }
  if (validatedCount === 0) {
    const indicativeCount = rows.filter((row) => row?.ibkrValidation?.indicativeEligible === true).length;
    if (indicativeCount > 0 && transportComplete && financialComplete) {
      return {
        ...base,
        status: SCAN_DATA_STATUS.INCOMPLETE,
        reason: "market_closed_indicative",
        actionable: false,
        indicative: true,
      };
    }
    const firstReason = rows.find((row) => row?.ibkrValidation?.validated !== true)?.ibkrValidation?.reasons?.[0] ?? null;
    return { ...base, status: SCAN_DATA_STATUS.INCOMPLETE, reason: firstReason ?? "no_validated_contract", actionable: false };
  }
  return { ...base, status: SCAN_DATA_STATUS.VALIDATED, reason: null, actionable: true };
}

// ---------------------------------------------------------------------------
// 6. Validation par contrat
// ---------------------------------------------------------------------------
function compactRight(value) {
  const text = String(value ?? "").trim().toUpperCase();
  if (text === "P" || text === "PUT") return "P";
  if (text === "C" || text === "CALL") return "C";
  return text || null;
}

function ivSubSource(value) {
  const text = String(value ?? "");
  if (text.startsWith("modelGreeks")) return "ibkr_model_greeks";
  if (text.startsWith("ticker")) return "ibkr_ticker_generic";
  return null;
}

const LIVE_PRICE_TICKS = Object.freeze({ bid: 1, ask: 2, last: 4 });

function validConId(value) {
  const id = positiveOrNull(value);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * Preuve des ticks réellement lus. `requireLive` conserve la validation temps réel (type 1,
 * séance régulière). Sans ce drapeau, le même contrôle accepte un régime gelé ou différé
 * cohérent : ce n'est pas une cotation live, et une preuve incohérente reste refusée.
 */
function collectQuoteInputReasons(evidence, fields, quoteWindow, expirationCompact, nowMs, requireLive) {
  const reasons = [];
  const { subscription, marketDataTypeEvent: typeEvent, priceEvents } = evidence ?? {};
  const started = parseIsoMs(subscription?.startedAt).ms;
  const ended = parseIsoMs(subscription?.endedAt).ms;
  const typeReceived = parseIsoMs(typeEvent?.receivedAt).ms;
  const withinSubscription = (time) => time != null && started != null && ended != null && time >= started && time <= ended;
  if (evidence?.schemaVersion !== 2 || !subscription || !Number.isSafeInteger(subscription.reqId) ||
      subscription.reqId <= 0 || !Number.isSafeInteger(subscription.generation) || subscription.generation <= 0 ||
      started == null || ended == null || started > ended) {
    reasons.push("quote_subscription_unproven");
  }
  const observed = evidence?.marketDataTypeObserved;
  const requested = evidence?.marketDataTypeRequested;
  const liveRegime = requested === 1 && observed === 1 && typeEvent?.type === 1;
  const consistentRegime = QUOTE_TYPE_BY_CODE[observed] != null && typeEvent?.type === observed &&
    (requested == null || QUOTE_TYPE_BY_CODE[requested] != null);
  const regimeOk = requireLive ? liveRegime : consistentRegime;
  if (!regimeOk || !withinSubscription(typeReceived) || !Number.isSafeInteger(typeEvent?.sequence) || typeEvent?.sequence <= 0) {
    reasons.push("quote_live_regime_unproven");
  }
  const acceptedType = requireLive ? 1 : observed;
  let validUntilMs = Infinity;
  for (const field of fields) {
    const event = priceEvents?.[field];
    const freshness = resolveQuoteFreshness({ tickTime: event?.receivedAt, quoteWindow, expirationCompact, nowMs });
    if (!event || event.tickType !== LIVE_PRICE_TICKS[field] || event.marketDataType !== acceptedType ||
        event.marketDataTypeSequence !== typeEvent?.sequence || !Number.isSafeInteger(event.sequence) ||
        !(event.sequence > typeEvent?.sequence) || !withinSubscription(freshness.tickMs) ||
        !(freshness.tickMs >= typeReceived) || positiveOrNull(event.price) == null ||
        !sameNumber(event.price, evidence?.[field])) {
      reasons.push(`quote_${field}_event_unproven`);
    }
    const freshnessReasons = requireLive ? freshness.reasons : financialFreshnessReasons(freshness, expirationCompact, nowMs);
    reasons.push(...freshnessReasons);
    if (requireLive) {
      if (freshness.validUntilMs != null) validUntilMs = Math.min(validUntilMs, freshness.validUntilMs);
    } else if (freshnessReasons.length === 0) {
      const expiryClose = expirationCloseMs(expirationCompact);
      if (expiryClose != null) validUntilMs = Math.min(validUntilMs, expiryClose);
    }
  }
  return { reasons, validUntilMs: reasons.length === 0 && Number.isFinite(validUntilMs) ? validUntilMs : null };
}

/** Intrants live (validation temps réel) et intrants financièrement cohérents (même fonction). */
function validateQuoteInputs(evidence, fields, quoteWindow, expirationCompact, nowMs) {
  const live = collectQuoteInputReasons(evidence, fields, quoteWindow, expirationCompact, nowMs, true);
  const financial = collectQuoteInputReasons(evidence, fields, quoteWindow, expirationCompact, nowMs, false);
  return { reasons: live.reasons, validUntilMs: live.validUntilMs, financialReasons: financial.reasons };
}

/**
 * Validation d'UN contrat consommé (jambe IBKR brute + valeurs consommées par le tableau).
 * @param {{ rawLeg: any, dashboardLeg?: any, symbol: string, expirationCompact: string|null, right?: string, quoteWindow: any, nowMs: number, role?: string }} input
 */
export function validateIbkrContract({
  rawLeg,
  dashboardLeg = undefined,
  symbol,
  expirationCompact,
  right = "P",
  quoteWindow,
  nowMs,
  role = "option",
}) {
  const reasons = [];
  const financialReasons = [];
  const keep = (reason) => {
    reasons.push(reason);
    financialReasons.push(reason);
  };
  if (!rawLeg || typeof rawLeg !== "object") {
    return deepFreeze({
      role, present: false, admissible: false, financiallyAdmissible: false,
      reasons: ["contract_missing"], financialReasons: ["contract_missing"], validUntilMs: null,
    });
  }
  const strike = positiveOrNull(rawLeg.strike);
  const bid = positiveOrNull(rawLeg.bid);
  const ask = positiveOrNull(rawLeg.ask);
  const evidence = rawLeg.quoteEvidence && typeof rawLeg.quoteEvidence === "object" ? rawLeg.quoteEvidence : null;
  const contract = evidence?.contract && typeof evidence.contract === "object" ? evidence.contract : null;

  // Identité du contrat.
  if (!evidence) keep("quote_evidence_missing");
  else if (evidence.error) keep("quote_evidence_error");
  if (evidence && !contract) keep("contract_identity_missing");
  if (contract) {
    if (!contract.symbol) keep("contract_symbol_missing");
    else if (normalizeSymbol(contract.symbol) !== normalizeSymbol(symbol)) keep("contract_symbol_mismatch");
    if (String(contract.secType ?? "").toUpperCase() !== "OPT") keep("contract_sec_type_mismatch");
    const contractRight = compactRight(contract.right);
    if (!contractRight) keep("contract_right_missing");
    else if (contractRight !== right) keep("contract_right_mismatch");
    const contractExpiration = compactExpiration(contract.expiration);
    if (!contractExpiration) keep("contract_expiration_missing");
    else if (contractExpiration !== expirationCompact) keep("contract_expiration_mismatch");
    if (!sameNumber(contract.strike, rawLeg.strike)) keep("contract_strike_mismatch");
    if (contract.multiplier == null || contract.multiplier === "") keep("contract_multiplier_missing");
    else if (String(contract.multiplier).trim() !== REQUIRED_OPTION_MULTIPLIER) keep("contract_multiplier_mismatch");
    const evConId = validConId(contract.conId);
    if (evConId == null) keep("contract_conid_invalid");
    if ((!role.startsWith("expected_move:") || rawLeg.conId != null) && validConId(rawLeg.conId) !== evConId) {
      keep("contract_identity_mismatch");
    }
    if (rawLeg.localSymbol && rawLeg.localSymbol !== contract.localSymbol) keep("contract_identity_mismatch");
  }
  if (rawLeg.right != null && compactRight(rawLeg.right) !== right) keep("contract_right_mismatch");
  if (strike == null) keep("strike_invalid");

  // Type réellement signalé par TWS. Seul « live » valide en temps réel.
  // Un régime gelé ou différé cohérent reste financièrement admissible, sans être requalifié live.
  const quote = resolveContractQuoteType(evidence);
  if (quote.quoteType === "unconfirmed") keep("quote_live_unconfirmed");
  else if (quote.quoteType !== "live") {
    reasons.push(`quote_${quote.quoteType}`);
    if (!KNOWN_QUOTE_LABELS.has(quote.quoteType) || quote.code !== evidence?.marketDataTypeObserved) {
      financialReasons.push(KNOWN_QUOTE_LABELS.has(quote.quoteType) ? "quote_regime_mismatch" : `quote_${quote.quoteType}`);
    }
  }

  // Carnet, prime et spread de CE contrat.
  if (bid == null) keep("bid_invalid");
  if (ask == null) keep("ask_invalid");
  if (bid != null && ask != null && ask < bid) keep("book_crossed");
  if (evidence && (!sameNumber(evidence.bid, rawLeg.bid) || !sameNumber(evidence.ask, rawLeg.ask))) {
    keep("quote_values_not_from_evidence");
  }
  const primeUsed = finiteOrNull(rawLeg.primeUsed);
  if (primeUsed == null || !sameNumber(primeUsed, rawLeg.bid)) keep("premium_not_contract_bid");
  const computedMid = bid != null && ask != null ? (bid + ask) / 2 : null;
  if (rawLeg.mid != null && computedMid != null && !sameNumber(rawLeg.mid, computedMid)) keep("mid_incoherent");
  const computedSpread = computedMid != null && computedMid > 0 ? (ask - bid) / computedMid : null;
  const declaredSpread = finiteOrNull(rawLeg.spreadPct);
  if (computedSpread == null) keep("spread_not_computable");
  else if (declaredSpread == null || !sameNumber(declaredSpread, computedSpread)) keep("spread_incoherent");
  if (rawLeg.spread != null && bid != null && ask != null && !sameNumber(rawLeg.spread, ask - bid)) keep("spread_incoherent");

  // Valeurs réellement consommées par le tableau (jambe convertie), si fournie.
  if (dashboardLeg !== undefined) {
    if (!dashboardLeg) keep("consumed_leg_missing");
    else {
      if (!sameNumber(dashboardLeg.strike, rawLeg.strike)) keep("consumed_strike_not_contract");
      if (contractKey(dashboardLeg) !== contractKey(rawLeg)) keep("consumed_identity_not_contract");
      if (!sameNumber(dashboardLeg.bid, rawLeg.bid) || !sameNumber(dashboardLeg.ask, rawLeg.ask)) keep("consumed_book_not_contract");
      if (dashboardLeg.premiumUsed != null && !sameNumber(dashboardLeg.premiumUsed, rawLeg.primeUsed)) keep("consumed_premium_not_contract");
      if (dashboardLeg.source != null && dashboardLeg.source !== "IBKR live") keep("consumed_leg_not_ibkr");
    }
  }

  // Fraîcheur démontrable (temps réel) et cohérence financière du même carnet.
  const freshness = validateQuoteInputs(evidence, ["bid", "ask"], quoteWindow, expirationCompact, nowMs);
  reasons.push(...freshness.reasons);
  financialReasons.push(...freshness.financialReasons);

  const unique = [...new Set(reasons)];
  const uniqueFinancial = [...new Set(financialReasons)];
  return deepFreeze({
    role,
    present: true,
    admissible: unique.length === 0,
    financiallyAdmissible: uniqueFinancial.length === 0,
    reasons: unique,
    financialReasons: uniqueFinancial,
    strike,
    bid,
    ask,
    premium: primeUsed,
    spreadPct: computedSpread == null ? null : computedSpread * 100,
    conId: validConId(contract?.conId),
    localSymbol: contract?.localSymbol ?? rawLeg.localSymbol ?? null,
    contractIdentity: validConId(contract?.conId) != null ? "ibkr_conid" : null,
    contract: contract ? { ...contract } : null,
    quoteType: quote.quoteType,
    quoteTypeEvidence: quote.evidence,
    marketDataTypeCallbacks: quote.callbacks,
    impliedVolatility: finiteOrNull(rawLeg.impliedVolatility),
    impliedVolatilitySource: finiteOrNull(rawLeg.impliedVolatility) == null ? null : ivSubSource(rawLeg.impliedVolatilitySource),
    bidReceivedAt: evidence?.priceEvents?.bid?.receivedAt ?? null,
    askReceivedAt: evidence?.priceEvents?.ask?.receivedAt ?? null,
    requestId: evidence?.subscription?.reqId ?? null,
    generation: evidence?.subscription?.generation ?? null,
    // Réception des intrants du carnet, distincte de l'horodatage de marché.
    quoteReceivedAt: evidence?.tickTime ?? null,
    quoteReceivedAtKind: evidence?.tickTime ? "client_receipt_ib_async" : null,
    marketQuoteTimestamp: null,
    validUntilMs: unique.length === 0 ? freshness.validUntilMs : null,
  });
}

/** Identifiant de contrat qualifié par IBKR. */
export function contractKey(leg) {
  const conId = validConId(leg?.conId ?? leg?.raw?.conId ?? leg?.quoteEvidence?.contract?.conId ?? leg?.raw?.quoteEvidence?.contract?.conId);
  return conId == null ? null : `c:${conId}`;
}

function validateUnderlying({ ibkrRow, mergedRow, symbol, quoteWindow, expirationCompact, nowMs }) {
  const reasons = [];
  const financialReasons = [];
  const keep = (reason) => {
    reasons.push(reason);
    financialReasons.push(reason);
  };
  const underlying = positiveOrNull(ibkrRow?.currentPrice) ?? positiveOrNull(ibkrRow?.underlyingPrice);
  if (underlying == null) keep("underlying_not_ibkr");
  else if (mergedRow && !sameNumber(mergedRow.price, underlying)) keep("underlying_value_not_from_ibkr");
  const source = rowField(ibkrRow, "underlyingPriceSource") ?? null;
  const input = rowField(ibkrRow, "underlyingPriceInput");
  if (source == null) keep("underlying_source_missing");
  else if (source === "close") keep("underlying_close_only");
  else if (!CURRENT_UNDERLYING_SOURCES.has(source)) keep("underlying_source_unknown");
  const evidence = rowField(ibkrRow, "underlyingQuoteEvidence") ?? null;
  if (!evidence || typeof evidence !== "object") keep("underlying_evidence_missing");
  else {
    const contract = evidence.contract ?? null;
    if (!contract?.symbol || normalizeSymbol(contract.symbol) !== symbol) keep("underlying_symbol_mismatch");
    if (String(contract?.secType ?? "").toUpperCase() !== "STK") keep("underlying_sec_type_mismatch");
    if (validConId(contract?.conId) == null) keep("underlying_conid_invalid");
    const quote = resolveContractQuoteType(evidence);
    if (quote.quoteType === "unconfirmed") keep("underlying_quote_live_unconfirmed");
    else if (quote.quoteType !== "live") {
      reasons.push(`underlying_quote_${quote.quoteType}`);
      if (!KNOWN_QUOTE_LABELS.has(quote.quoteType) || quote.code !== evidence.marketDataTypeObserved) {
        financialReasons.push(KNOWN_QUOTE_LABELS.has(quote.quoteType) ? "underlying_quote_regime_mismatch" : `underlying_quote_${quote.quoteType}`);
      }
    }
  }
  const bid = positiveOrNull(evidence?.bid);
  const ask = positiveOrNull(evidence?.ask);
  if (bid != null && ask != null && ask < bid) keep("underlying_book_crossed");
  const useMid = input === "mid" && (source === "marketPrice" || source === "mid");
  const useLast = input === "last" && (source === "marketPrice" || source === "last");
  if (!useMid && !useLast) keep("underlying_input_unproven");
  const value = useMid && bid != null && ask != null ? (bid + ask) / 2 : useLast ? evidence?.last : null;
  if (!sameNumber(underlying, value) || (ibkrRow?.underlyingPrice != null && !sameNumber(ibkrRow.underlyingPrice, value))) {
    keep("underlying_value_not_from_evidence");
  }
  const fields = useLast ? ["last"] : ["bid", "ask"];
  const freshness = validateQuoteInputs(evidence, fields, quoteWindow, expirationCompact, nowMs);
  for (const reason of freshness.reasons) reasons.push(`underlying_${reason}`);
  for (const reason of freshness.financialReasons) financialReasons.push(`underlying_${reason}`);
  return {
    value: underlying,
    source,
    reasons,
    financialReasons,
    validUntilMs: reasons.length === 0 ? freshness.validUntilMs : null,
  };
}

function validateExpectedMove({ ibkrRow, symbol, quoteWindow, expirationCompact, nowMs }) {
  const reasons = [];
  const financialReasons = [];
  const keep = (reason) => {
    reasons.push(reason);
    financialReasons.push(reason);
  };
  const expectedMove = positiveOrNull(ibkrRow?.expectedMove);
  const lowerBound = finiteOrNull(ibkrRow?.lowerBound);
  const upperBound = finiteOrNull(ibkrRow?.upperBound);
  if (expectedMove == null || lowerBound == null) keep("expected_move_not_ibkr");
  const legs = rowField(ibkrRow, "expectedMoveOptions");
  const usedLegs = Array.isArray(legs) ? legs.filter((leg) => leg?.usedInExpectedMove === true) : [];
  const roles = usedLegs.map((leg) => leg.role);
  let validUntilMs = null;
  if (!roles.includes("atm_call") || !roles.includes("atm_put")) keep("expected_move_evidence_missing");
  else {
    if (!legs.every((leg) => typeof leg?.usedInExpectedMove === "boolean") || new Set(roles).size !== roles.length ||
        roles.some((role) => !/^(atm|strangle[12])_(call|put)$/.test(role)) ||
        ["strangle1", "strangle2"].some((part) => roles.includes(`${part}_call`) !== roles.includes(`${part}_put`))) {
      keep("expected_move_inputs_incoherent");
    }
    for (const leg of usedLegs) {
      const roleRight = leg.role?.endsWith("call") ? "C" : "P";
      const check = validateIbkrContract({
        rawLeg: { ...leg, primeUsed: leg?.bid, spreadPct: leg?.spreadPct },
        symbol,
        expirationCompact,
        right: roleRight,
        quoteWindow,
        nowMs,
        role: `expected_move:${leg?.role ?? "?"}`,
      });
      // La prime EM est le mid (ou repli last/bid/close). Le mid d'un carnet cohérent
      // (live, ou indicatif hors séance) reste exigé ; la règle prime = bid ne s'applique pas.
      const relevant = check.reasons.filter((reason) => reason !== "premium_not_contract_bid");
      const financialRelevant = check.financialReasons.filter((reason) => reason !== "premium_not_contract_bid");
      const bid = positiveOrNull(leg.bid);
      const ask = positiveOrNull(leg.ask);
      if (leg.primeReason !== "mid" || bid == null || ask == null || !sameNumber(leg.primeUsed, (bid + ask) / 2)) {
        relevant.push("expected_move_component_not_mid");
        financialRelevant.push("expected_move_component_not_mid");
      }
      for (const reason of relevant) reasons.push(`expected_move_${leg?.role ?? "leg"}:${reason}`);
      for (const reason of financialRelevant) financialReasons.push(`expected_move_${leg?.role ?? "leg"}:${reason}`);
      if (relevant.length === 0) {
        validUntilMs = validUntilMs == null ? check.validUntilMs : Math.min(validUntilMs, check.validUntilMs);
      }
    }
  }
  return {
    value: expectedMove,
    lowerBound,
    upperBound,
    reasons: [...new Set(reasons)],
    financialReasons: [...new Set(financialReasons)],
    validUntilMs: reasons.length === 0 ? validUntilMs : null,
  };
}

/**
 * Validation financière IBKR d'une ligne pour une session : contrôles de ligne (session,
 * verdict, échéance, spot, expected move) puis contrôle PAR CONTRAT de SAFE, AGGRESSIVE et
 * de chaque put de la chaîne (BALANCED). La ligne est validée si les contrôles de ligne
 * passent et qu'au moins un contrat principal est admissible ; un contrat non admissible
 * (même non utilisé) ne bloque jamais un contrat valide. Ne modifie ni la ligne ni les formules.
 */
export function validateIbkrRowForSession({
  ibkrRow,
  mergedRow = null,
  sessionId,
  expirationYmd,
  retainedSymbols = null,
  nowMs = Date.now(),
} = {}) {
  const reasons = [];
  const financialReasons = [];
  const keep = (reason) => {
    reasons.push(reason);
    financialReasons.push(reason);
  };
  const symbol = normalizeSymbol(ibkrRow?.symbol ?? ibkrRow?.ticker ?? mergedRow?.ticker);
  if (!sessionId) keep("session_missing");
  if (!ibkrRow || typeof ibkrRow !== "object") keep("ibkr_row_missing");
  const retainedSet = retainedSymbols instanceof Set ? retainedSymbols : retainedSymbols ? new Set(retainedSymbols) : null;
  if (retainedSet && !retainedSet.has(symbol)) keep("verdict_not_confirmed");

  const rowExpiration = compactExpiration(ibkrRow?.expiration);
  const sessionExpiration = compactExpiration(expirationYmd);
  if (!rowExpiration) keep("expiration_missing");
  else if (!sessionExpiration || rowExpiration !== sessionExpiration) keep("expiration_mismatch");
  // dataTradable=false n'a pas de cause séparée. Le serveur ne pose ensemble
  // devScanEnabled, ibkrShadowCardMode « dev_nominal » et dataTradable false
  // que pour le DEV nominal (toIbkrScanCandidate). devIncompleteMarketData,
  // un drapeau DEV seul, ou un false sans ce trio restent bloquants.
  // L'avertissement d'enveloppe n'est pas sur la ligne. En séance, le motif
  // bloque aussi l'admissibilité financière. La validation temps réel le garde toujours.
  if (ibkrRow?.dataTradable === false) {
    reasons.push("ibkr_data_not_tradable");
    const offHoursDevNominal = resolveNyRegularSession(nowMs) == null &&
      ibkrRow.devIncompleteMarketData !== true &&
      ibkrRow.devScanEnabled === true &&
      ibkrRow.ibkrShadowCardMode === "dev_nominal";
    if (!offHoursDevNominal) financialReasons.push("ibkr_data_not_tradable");
  }

  const quoteWindow = rowField(ibkrRow, "quoteWindow") ?? null;
  if (!quoteWindow) keep("quote_window_missing");
  const underlying = validateUnderlying({ ibkrRow, mergedRow, symbol, quoteWindow, expirationCompact: rowExpiration, nowMs });
  reasons.push(...underlying.reasons);
  financialReasons.push(...underlying.financialReasons);
  const expectedMove = validateExpectedMove({ ibkrRow, symbol, quoteWindow, expirationCompact: rowExpiration, nowMs });
  reasons.push(...expectedMove.reasons);
  financialReasons.push(...expectedMove.financialReasons);

  const common = { symbol, expirationCompact: rowExpiration, right: "P", quoteWindow, nowMs };
  const contracts = {
    SAFE: validateIbkrContract({
      ...common,
      role: "SAFE",
      rawLeg: ibkrRow?.safeStrike ?? null,
      dashboardLeg: mergedRow ? mergedRow.safeStrike ?? null : undefined,
    }),
    AGGRESSIVE: validateIbkrContract({
      ...common,
      role: "AGGRESSIVE",
      rawLeg: ibkrRow?.aggressiveStrike ?? null,
      dashboardLeg: mergedRow ? mergedRow.aggressiveStrike ?? null : undefined,
    }),
  };
  const putRows = Array.isArray(rowField(ibkrRow, "putCandidates")) ? rowField(ibkrRow, "putCandidates") : [];
  const signatureByContract = new Map();
  const conflictedContracts = new Set();
  const putCandidates = putRows.map((put) => {
    const key = contractKey(put);
    const signature = legSignature(put);
    if (key && signatureByContract.has(key) && signatureByContract.get(key) !== signature) conflictedContracts.add(key);
    signatureByContract.set(key, signature);
    return { key, ...validateIbkrContract({ ...common, role: "BALANCED_CHAIN", rawLeg: put }) };
  }).map((put) => conflictedContracts.has(put.key)
    ? {
        ...put,
        admissible: false,
        financiallyAdmissible: false,
        validUntilMs: null,
        reasons: [...put.reasons, "contract_quote_conflict"],
        financialReasons: [...(put.financialReasons ?? []), "contract_quote_conflict"],
      }
    : put);

  const rowReasons = [...new Set(reasons)];
  const rowFinancialReasons = [...new Set(financialReasons)];
  const rowValid = rowReasons.length === 0;
  const rowFinancialValid = rowFinancialReasons.length === 0;
  const rowValidUntil = rowValid
    ? [underlying.validUntilMs, expectedMove.validUntilMs].filter((value) => value != null).reduce((a, b) => Math.min(a, b), Infinity)
    : null;
  const primaryAdmissible = Object.values(contracts).filter((contract) => contract.admissible);
  const primaryFinancial = Object.values(contracts).filter((contract) => contract.financiallyAdmissible);
  const finalReasons = [...rowReasons];
  if (rowValid && primaryAdmissible.length === 0) {
    const firstContractReason = contracts.SAFE.reasons[0] ?? contracts.AGGRESSIVE.reasons[0] ?? "contract_missing";
    finalReasons.push("no_admissible_primary_contract", `contract:${firstContractReason}`);
  }
  const finalFinancialReasons = [...rowFinancialReasons];
  if (rowFinancialValid && primaryFinancial.length === 0) {
    const firstFinancialReason = contracts.SAFE.financialReasons[0] ?? contracts.AGGRESSIVE.financialReasons[0] ?? "contract_missing";
    finalFinancialReasons.push("no_admissible_primary_contract", `contract:${firstFinancialReason}`);
  }
  const validated = finalReasons.length === 0 && Number.isFinite(rowValidUntil);
  const financiallyEligible = finalFinancialReasons.length === 0;
  const indicativeEligible = financiallyEligible && !validated && resolveNyRegularSession(nowMs) == null;
  const contractUntil = primaryAdmissible.map((contract) => contract.validUntilMs).filter((value) => value != null);
  const validUntilMs = validated ? Math.min(rowValidUntil, ...contractUntil) : null;
  const aggregateQuote = resolveIbkrQuoteType(ibkrRow);

  return deepFreeze({
    validated,
    financiallyEligible,
    indicativeEligible,
    sessionId: sessionId ?? null,
    symbol,
    reasons: finalReasons,
    financialReasons: finalFinancialReasons,
    validUntilMs,
    validUntil: validUntilMs == null ? null : new Date(validUntilMs).toISOString(),
    validatedAt: Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : null,
    quoteType: aggregateQuote.quoteType,
    contracts,
    putCandidates,
    provenance: {
      source: "IBKR",
      expiration: { value: rowExpiration, source: rowExpiration ? "ibkr_row" : null },
      underlying: { value: underlying.value, source: underlying.value == null ? null : "ibkr_row", priceSource: underlying.source },
      expectedMove: {
        value: expectedMove.value,
        lowerBound: expectedMove.lowerBound,
        upperBound: expectedMove.upperBound,
        source: expectedMove.value == null ? null : "ibkr_row",
      },
      quote: {
        aggregateType: aggregateQuote.quoteType,
        aggregateEvidence: aggregateQuote.evidence,
        admission: "per_contract_tws_callback",
      },
      quoteWindow,
      // Fin du traitement IBKR par ticker (horloge Python/serveur) : pas une heure de cotation.
      scanCompletedAt: ibkrRow?.scanCompletedAt ?? null,
      scanCompletedAtKind: ibkrRow?.scanCompletedAt ? "processing_completed" : null,
      marketQuoteTimestamp: null,
      legs: contracts,
    },
  });
}

/** Une jambe de la ligne fusionnée est-elle un contrat admissible et encore valide ? */
export function isContractAdmissibleNow(validation, mode, leg, nowMs = Date.now()) {
  if (!validation?.validated || !validationStillValid(validation, nowMs) || !leg) return false;
  const key = contractKey(leg);
  const premium = leg.premiumUsed ?? leg.primeUsed;
  const candidates = mode === "BALANCED" ? validation.putCandidates ?? [] : [validation.contracts?.[mode]];
  return key != null && candidates.some(
    (contract) => contract?.admissible && contract.validUntilMs > nowMs && contractKey(contract) === key &&
      sameNumber(contract.strike, leg.strike) && sameNumber(contract.bid, leg.bid) && sameNumber(contract.ask, leg.ask) &&
      (premium == null || sameNumber(contract.premium, premium))
  );
}

function expirationStillOpen(validation, nowMs) {
  const expiryClose = expirationCloseMs(validation?.provenance?.expiration?.value ?? null);
  return expiryClose != null && nowMs < expiryClose;
}

function sessionBlocksClosedMarketIndicative(sessionState) {
  if (!sessionState?.id) return true;
  const status = sessionState.status;
  if (
    status === SCAN_DATA_STATUS.RUNNING ||
    status === SCAN_DATA_STATUS.INVALIDATED ||
    status === SCAN_DATA_STATUS.YAHOO_FAILED ||
    status === SCAN_DATA_STATUS.IBKR_FAILED ||
    status === SCAN_DATA_STATUS.HISTORICAL ||
    status === SCAN_DATA_STATUS.IDLE
  ) {
    return true;
  }
  if (status === SCAN_DATA_STATUS.INCOMPLETE) {
    if (sessionState.indicative !== true || sessionState.transportComplete !== true) return true;
    if (sessionState.financialComplete === true) return false;
    return !incompletenessIsIsolatable(sessionState.verdicts, sessionState.transportComplete);
  }
  if (status === SCAN_DATA_STATUS.VALIDATED) return sessionState.actionable !== true;
  return true;
}

/**
 * Ligne financièrement utilisable hors séance, sans la présenter comme validée en temps réel.
 * Marché ouvert : toujours faux (le chemin actionnable existant reste seul).
 * Marché fermé : session valide dont l'horloge a expiré, nouveau scan cohérent,
 * ou scan incomplet dont les seuls manques sont isolables par symbole.
 */
export function isRowIndicativeForClosedMarket(row, sessionState, nowMs = Date.now()) {
  if (resolveNyRegularSession(nowMs) != null) return false;
  if (sessionBlocksClosedMarketIndicative(sessionState)) return false;
  const validation = row?.ibkrValidation;
  if (!validation || validation.sessionId !== sessionState.id || row?.scanSessionId !== sessionState.id) return false;
  if (validation.financiallyEligible !== true || !expirationStillOpen(validation, nowMs)) return false;
  if (validation.validated === true) return !validationStillValid(validation, nowMs);
  return validation.indicativeEligible === true && sessionState.indicative === true;
}

/** Contrat structurellement admissible hors séance. Ne prolonge pas la validité temps réel. */
export function isContractFinanciallyEligibleNow(validation, mode, leg, nowMs = Date.now()) {
  if (resolveNyRegularSession(nowMs) != null) return false;
  if (!validation?.financiallyEligible || !leg || !expirationStillOpen(validation, nowMs)) return false;
  const key = contractKey(leg);
  const premium = leg.premiumUsed ?? leg.primeUsed;
  const candidates = mode === "BALANCED" ? validation.putCandidates ?? [] : [validation.contracts?.[mode]];
  return key != null && candidates.some(
    (contract) => contract?.financiallyAdmissible === true && contractKey(contract) === key &&
      sameNumber(contract.strike, leg.strike) && sameNumber(contract.bid, leg.bid) && sameNumber(contract.ask, leg.ask) &&
      (premium == null || sameNumber(contract.premium, premium))
  );
}

/**
 * Motif déjà calculé par le validateur commun quand le contrat n'est pas admissible.
 * `indicative` lit financialReasons (hors séance). Sinon, les motifs temps réel.
 */
export function explainContractIneligibility(validation, mode, leg, nowMs = Date.now(), { indicative = false } = {}) {
  const eligible = indicative
    ? isContractFinanciallyEligibleNow(validation, mode, leg, nowMs)
    : isContractAdmissibleNow(validation, mode, leg, nowMs);
  if (eligible) return { eligible: true, reasons: [] };
  const direct = mode === "BALANCED" ? null : validation?.contracts?.[mode] ?? null;
  const pool = mode === "BALANCED" ? validation?.putCandidates ?? [] : [direct].filter(Boolean);
  const key = contractKey(leg);
  const match = pool.find(
    (contract) => contract && contractKey(contract) === key && sameNumber(contract.strike, leg?.strike),
  );
  const source = match ?? direct;
  const reasons = indicative ? source?.financialReasons : source?.reasons;
  return { eligible: false, reasons: Array.isArray(reasons) ? reasons : [] };
}

/** Predicate de session pour le choix du contrat principal. Null s'il n'y a pas de barrière Lot B. */
export function buildPrincipalSessionEvaluator(card) {
  const actionability = card?.actionability;
  if (!actionability || typeof actionability !== "object") return null;
  const atMs = Number.isFinite(Number(actionability.atMs)) ? Number(actionability.atMs) : Date.now();
  return (entry) => {
    if (!entry?.leg) {
      return { ok: false, reasonCode: "CONTRACT_NOT_ADMISSIBLE", detail: "contrat_non_admissible" };
    }
    if (actionability.actionable === true) {
      const explained = explainContractIneligibility(card.ibkrValidation, entry.mode, entry.leg, atMs, { indicative: false });
      if (explained.eligible) return true;
      return { ok: false, reasonCode: "CONTRACT_NOT_ADMISSIBLE", detail: explained.reasons[0] ?? "contrat_non_admissible" };
    }
    if (actionability.indicative === true) {
      const explained = explainContractIneligibility(card.ibkrValidation, entry.mode, entry.leg, atMs, { indicative: true });
      if (explained.eligible) return true;
      return { ok: false, reasonCode: "CONTRACT_NOT_ADMISSIBLE", detail: explained.reasons[0] ?? "contrat_non_admissible" };
    }
    return { ok: false, reasonCode: "SESSION_VALIDATION_INSUFFICIENT", detail: actionability.reason ?? "motif inconnu" };
  };
}

function projectRowContracts(row, keepLeg, filterChain, projection) {
  const validation = row.ibkrValidation;
  const ibkrDirect = row.ibkrDirect && typeof row.ibkrDirect === "object" ? row.ibkrDirect : {};
  const chain = filterChain(ibkrDirect.putCandidates ?? ibkrDirect.raw?.putCandidates ?? []);
  const {
    balancedCardViewModel: _vm,
    balancedResolution: _resolution,
    capitalComboBucketMode: _bucket,
    balancedLegSource: _source,
    balancedPutCandidates: _balanced,
    putCandidates: _puts,
    optionChain: _chain,
    ...rest
  } = row;
  return {
    ...rest,
    safeStrike: keepLeg("SAFE", row.safeStrike),
    aggressiveStrike: keepLeg("AGGRESSIVE", row.aggressiveStrike),
    ibkrDirect: { ...ibkrDirect, putCandidates: chain },
    ...projection(validation),
  };
}

/**
 * Projection exécutable d'une ligne : seuls les contrats admissibles et encore valides
 * restent (SAFE, AGGRESSIVE, chaîne IBKR BALANCED). Les vues BALANCED pré-calculées sur la
 * chaîne complète sont retirées pour être recalculées sur la chaîne admissible ; la chaîne
 * IBKR (même vide) masque toute chaîne Yahoo de repli (aucune substitution silencieuse).
 * `options.indicative` réutilise ce filtre avec l'admissibilité financière hors séance.
 */
export function projectExecutableRow(row, nowMs = Date.now(), options = {}) {
  const validation = row?.ibkrValidation;
  if (!row || !validation) return row;
  if (options?.indicative === true) {
    if (!validation.financiallyEligible) return row;
    return projectRowContracts(
      row,
      (mode, leg) => (isContractFinanciallyEligibleNow(validation, mode, leg, nowMs) ? leg : null),
      (rows) => (Array.isArray(rows) ? rows.filter((put) => isContractFinanciallyEligibleNow(validation, "BALANCED", put, nowMs)) : []),
      () => ({
        indicativeProjection: {
          atMs: nowMs,
          sessionId: validation.sessionId,
          warning: options?.warning || CLOSED_MARKET_INDICATIVE_WARNING,
        },
      }),
    );
  }
  if (!validation.validated) return row;
  const alive = validationStillValid(validation, nowMs);
  return projectRowContracts(
    row,
    (mode, leg) => (alive && isContractAdmissibleNow(validation, mode, leg, nowMs) ? leg : null),
    (rows) => (Array.isArray(rows) ? (alive ? rows.filter((put) => isContractAdmissibleNow(validation, "BALANCED", put, nowMs)) : []) : []),
    () => ({ executableProjection: { atMs: nowMs, sessionId: validation.sessionId } }),
  );
}

// ---------------------------------------------------------------------------
// 7. Journal POP : admission par jambe et POP du bon contrat
// ---------------------------------------------------------------------------
export { resolveThreeLegR1Veto as resolveR1LegVeto };

/**
 * POP attribuable à CE contrat : POP modèle sur l'expected move IBKR du même strike, ou POP
 * Yahoo seulement si Yahoo cotait le même strike. Jamais la POP d'un autre strike ; jamais
 * une POP présentée comme fournie par IBKR (IBKR ne fournit pas de POP ici).
 */
export function resolveLegPopProvenance(leg, yahooLeg) {
  if (!leg) return null;
  const strike = finiteOrNull(leg.strike);
  const yahooStrike = finiteOrNull(yahooLeg?.strike);
  const yahooSameStrike = strike != null && yahooStrike != null && sameNumber(strike, yahooStrike);
  const out = { ...leg };
  const dropped = [];
  if (leg.popSource === "IBKR expected move" && finiteOrNull(leg.popProfitEstimated) != null) {
    out.popOrigin = "dashboard_model_on_ibkr_expected_move";
    out.popModel = "estimateShortPutPopFromExpectedMove";
  } else if (finiteOrNull(leg.popProfitEstimated) != null) {
    if (yahooSameStrike) {
      out.popOrigin = "yahoo_same_strike";
      out.popModel = "yahoo_scanner";
    } else {
      dropped.push("popProfitEstimated:yahoo_pop_other_strike");
      out.popProfitEstimated = null;
      out.popSource = null;
      out.popOrigin = null;
      out.popModel = null;
    }
  } else {
    out.popOrigin = null;
    out.popModel = null;
  }
  if (finiteOrNull(leg.popEstimate) != null && !yahooSameStrike) {
    dropped.push("popEstimate:yahoo_pop_other_strike");
    out.popEstimate = null;
  }
  out.popStrike = finiteOrNull(out.popProfitEstimated) != null || finiteOrNull(out.popEstimate) != null ? strike : null;
  const estimate = (value, origin, model) => ({ value, origin, model, strike });
  const yahooPop = yahooSameStrike ? finiteOrNull(yahooLeg.popEstimate ?? yahooLeg.popProfitEstimated) : null;
  const modelPop = out.popOrigin === "dashboard_model_on_ibkr_expected_move" ? finiteOrNull(out.popProfitEstimated) : null;
  out.popEstimates = {};
  if (yahooPop != null) out.popEstimates.yahoo = estimate(yahooPop, "yahoo_same_strike", "yahoo_scanner");
  if (modelPop != null) out.popEstimates.ibkrExpectedMove = estimate(modelPop, "dashboard_model_on_ibkr_expected_move", "estimateShortPutPopFromExpectedMove");
  if (dropped.length) out.popDropped = dropped;
  return out;
}

/**
 * Ligne prête pour la capture Journal : chaque jambe est admise individuellement (contrat
 * admissible et encore valide, carnet valide, aucun veto R1) ; POP associée au bon contrat.
 * Retourne null si aucune jambe n'est admissible (aucune observation validée).
 */
export function buildJournalAdmissibleRow(row, nowMs = Date.now()) {
  const validation = row?.ibkrValidation;
  if (!validation?.validated || !validationStillValid(validation, nowMs)) return null;
  const admission = {};
  const legs = {};
  for (const [mode, key] of [["SAFE", "safeStrike"], ["AGGRESSIVE", "aggressiveStrike"]]) {
    const leg = row[key] ?? null;
    const reasons = [];
    if (!leg) reasons.push("leg_missing");
    else {
      if (!isContractAdmissibleNow(validation, mode, leg, nowMs)) {
        reasons.push(...(validation.contracts?.[mode]?.reasons?.length ? validation.contracts[mode].reasons : ["contract_not_admissible"]));
      }
      const veto = resolveThreeLegR1Veto(row, mode);
      if (veto.veto) reasons.push(`r1_veto:${veto.vetoCode}`);
    }
    const unique = [...new Set(reasons)];
    admission[mode] = { admitted: unique.length === 0, reasons: unique };
    legs[key] = null;
    if (unique.length === 0) {
      const quote = validation.contracts[mode];
      legs[key] = {
        ...resolveLegPopProvenance(leg, row?.yahooReference?.legs?.[mode] ?? null),
        conId: quote.conId,
        localSymbol: quote.localSymbol,
        validatedQuote: {
          contract: quote.contract,
          bid: quote.bid,
          ask: quote.ask,
          mid: (quote.bid + quote.ask) / 2,
          marketDataType: 1,
          requestedMarketDataType: 1,
          requestId: quote.requestId,
          generation: quote.generation,
          bidReceivedAt: quote.bidReceivedAt,
          askReceivedAt: quote.askReceivedAt,
          marketTimestamp: quote.marketQuoteTimestamp,
        },
      };
    }
  }
  if (!legs.safeStrike && !legs.aggressiveStrike) return null;
  return { ...row, ...legs, journalAdmission: admission };
}

/**
 * Surcouche de provenance : les champs de premier niveau d'une ligne fusionnée qui restaient
 * hérités de la ligne Yahoo (currentPrice, underlyingPrice, expectedMove, bornes) reçoivent
 * la valeur IBKR de la même ligne, ou null si IBKR ne la fournit pas (jamais Yahoo sous une
 * présentation IBKR). Les valeurs Yahoo sont conservées à part (yahooReference), étiquetées.
 * `price` et les jambes, déjà calculés par mergeIbkrIntoDashboardCandidate, ne sont pas touchés.
 */
export function applyIbkrProvenanceOverlay(mergedRow, ibkrRow, yahooRow = null) {
  if (!mergedRow || typeof mergedRow !== "object") return mergedRow;
  const ibkrSpot = positiveOrNull(ibkrRow?.currentPrice) ?? positiveOrNull(ibkrRow?.underlyingPrice);
  const yahooIv = finiteOrNull(yahooRow?.iv);
  // Étiquette de prime : même jambe principale que la fusion (SAFE puis AGGRESSIVE),
  // mais sans repli sur l'étiquette de prime Yahoo lorsque la prime IBKR manque.
  const primaryLeg = mergedRow.safeStrike ?? mergedRow.aggressiveStrike ?? null;
  const primaryPremium = finiteOrNull(primaryLeg?.premiumUsed ?? primaryLeg?.primeUsed);
  const lowerBound = finiteOrNull(ibkrRow?.lowerBound);
  const upperBound = finiteOrNull(ibkrRow?.upperBound);
  const yahooLeg = (leg) =>
    leg
      ? {
          strike: finiteOrNull(leg.strike),
          popEstimate: finiteOrNull(leg.popEstimate),
          popProfitEstimated: finiteOrNull(leg.popProfitEstimated),
          source: "yahoo",
        }
      : null;
  return {
    ...mergedRow,
    premium: primaryPremium == null ? "—" : primaryPremium.toFixed(2),
    currentPrice: ibkrSpot,
    underlyingPrice: positiveOrNull(ibkrRow?.underlyingPrice) ?? ibkrSpot,
    expectedMove: positiveOrNull(ibkrRow?.expectedMove),
    lowerBound,
    upperBound,
    expectedMoveLow: lowerBound,
    expectedMoveHigh: upperBound,
    ivSource: yahooRow ? (yahooIv == null ? null : "yahoo") : mergedRow.ivSource ?? null,
    yahooReference: yahooRow
      ? {
          currentPrice: finiteOrNull(yahooRow.currentPrice ?? yahooRow.price),
          expectedMove: finiteOrNull(yahooRow.expectedMove),
          lowerBound: finiteOrNull(yahooRow.lowerBound ?? yahooRow.expectedMoveLow),
          upperBound: finiteOrNull(yahooRow.upperBound ?? yahooRow.expectedMoveHigh),
          iv: yahooIv,
          legs: { SAFE: yahooLeg(yahooRow.safeStrike), AGGRESSIVE: yahooLeg(yahooRow.aggressiveStrike) },
          source: "yahoo",
        }
      : mergedRow.yahooReference ?? null,
  };
}

// ---------------------------------------------------------------------------
// 8. Libellés de statut (affichage)
// ---------------------------------------------------------------------------
const STATUS_LABELS = {
  [SCAN_DATA_STATUS.IDLE]: "Aucun scan",
  [SCAN_DATA_STATUS.RUNNING]: "Scan en cours",
  [SCAN_DATA_STATUS.VALIDATED]: "Scan terminé — validé IBKR",
  [SCAN_DATA_STATUS.INCOMPLETE]: "Scan incomplet — non exécutable",
  [SCAN_DATA_STATUS.INVALIDATED]: "Scan interrompu / invalidé",
  [SCAN_DATA_STATUS.YAHOO_FAILED]: "Échec Yahoo",
  [SCAN_DATA_STATUS.IBKR_FAILED]: "Échec IBKR",
  [SCAN_DATA_STATUS.HISTORICAL]: "Consultation historique",
};

export function formatScanDataStatusLabel(status) {
  return STATUS_LABELS[status] ?? "Statut inconnu";
}

export function formatIbkrVerdictCounts(summary) {
  if (!summary) return "";
  const c = summary.counts ?? {};
  const k = summary.counters ?? {};
  const parts = [
    `${summary.transmittedCount} transmis`,
    ...(k.receptionAttested != null ? [`${k.receptionAttested} réception attestée`] : []),
    ...(k.verdictObserved != null ? [`${k.verdictObserved} verdict observé`] : []),
    ...(k.analyzed != null ? [`${k.analyzed} analysés (démontré)`] : []),
    `${c.confirmedRetained ?? 0} retenus`,
    `${c.confirmedFinancialRejected ?? 0} rejets financiers`,
    `${c.error ?? 0} erreurs`,
    `${c.timeout ?? 0} timeouts`,
    `${c.noVerdict ?? 0} sans verdict`,
    `${c.integrityConflict ?? 0} conflits`,
  ];
  if (summary.unexpectedCount) parts.push(`${summary.unexpectedCount} inattendus ignorés`);
  if (summary.batchFailureCauses?.length) parts.push(`causes de lot : ${summary.batchFailureCauses.join(", ")}`);
  return parts.join(" · ");
}


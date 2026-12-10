import { readStoredPoolCapacity } from "./preIbkrPool.js";

/**
 * Source unique du dimensionnement Scan Depth (Lot C1).
 * Les multiplicateurs sont la configuration initiale, pas une optimisation.
 * C2 peut les modifier ici sans ajouter un second moteur.
 */
export const SCAN_DEPTH_MIN = 10;
export const SCAN_DEPTH_MAX = 400;
export const SCAN_DEPTH_DEFAULT = 50;
export const YAHOO_BASIN_CAP = 400;

export const SCAN_DEPTH_BASIN_FACTORS = Object.freeze({
  strictMultiplier: 3,
  researchMultiplier: 4,
  yahooSurvivorNumerator: 11,
  yahooSurvivorDenominator: 10,
});

export const SCAN_DEPTH_STORAGE_KEY = "wheel.ibkrAuditDepth";
export const LEGACY_YAHOO_KEY = "wheel.topYahooReturned";
export const LEGACY_STRICT_KEY = "wheel.strictWatchlistLimit";
export const LEGACY_RESEARCH_KEY = "wheel.researchExpandedLimit";
export const LEGACY_PREFS_SNAPSHOT_KEY = "wheel.scanDepthLegacyPrefs.v1";
export const SCAN_DEPTH_MIGRATION_DISMISS_KEY = "wheel.scanDepthMigrationNoticeDismissed.v1";

/** Valeurs que l'ancienne interface appliquait quand la clé était absente. */
export const LEGACY_CONTROL_DEFAULTS = Object.freeze({
  depth: 50,
  yahoo: 55,
  strict: 150,
  research: 200,
});

/**
 * @param {unknown} raw
 * @returns {{ ok: true, depth: number } | { ok: false, reason: "empty" | "not_integer" | "out_of_range", value?: number }}
 */
export function parseScanDepthInput(raw) {
  if (raw == null) return { ok: false, reason: "empty" };
  const text = String(raw).trim();
  if (text === "") return { ok: false, reason: "empty" };
  if (!/^-?\d+$/.test(text)) return { ok: false, reason: "not_integer" };
  const value = Number(text);
  if (!Number.isSafeInteger(value)) return { ok: false, reason: "not_integer" };
  if (value < SCAN_DEPTH_MIN || value > SCAN_DEPTH_MAX) {
    return { ok: false, reason: "out_of_range", value };
  }
  return { ok: true, depth: value };
}

/**
 * @param {unknown} raw
 */
export function parseStoredScanDepth(raw) {
  if (raw == null) return { ok: false, reason: "absent" };
  return parseScanDepthInput(raw);
}

/**
 * Un champ vide ou invalide ne change pas la profondeur déjà retenue.
 * @param {unknown} raw
 * @param {number} committed
 */
export function commitScanDepthInput(raw, committed) {
  const parsed = parseScanDepthInput(raw);
  if (!parsed.ok) {
    return {
      depth: committed,
      draft: raw == null ? "" : String(raw),
      accepted: false,
      reason: parsed.reason,
    };
  }
  return { depth: parsed.depth, draft: null, accepted: true, reason: null };
}

/**
 * @param {unknown} depth
 * @returns {null | {
 *   scanDepth: number,
 *   ibkrMax: number,
 *   strictInitial: number,
 *   researchInitial: number,
 *   yahooSurvivorTarget: number,
 *   yahooBasinCap: number,
 *   factors: typeof SCAN_DEPTH_BASIN_FACTORS,
 * }}
 */
export function planScanCapacity(depth) {
  const parsed = Number.isInteger(depth) && depth >= SCAN_DEPTH_MIN && depth <= SCAN_DEPTH_MAX
    ? { ok: true, depth }
    : parseScanDepthInput(depth);
  if (!parsed.ok) return null;
  const scanDepth = parsed.depth;
  const { strictMultiplier, researchMultiplier, yahooSurvivorNumerator, yahooSurvivorDenominator } =
    SCAN_DEPTH_BASIN_FACTORS;
  return {
    scanDepth,
    ibkrMax: scanDepth,
    strictInitial: Math.min(YAHOO_BASIN_CAP, strictMultiplier * scanDepth),
    researchInitial: Math.min(YAHOO_BASIN_CAP, researchMultiplier * scanDepth),
    yahooSurvivorTarget: Math.min(
      YAHOO_BASIN_CAP,
      Math.ceil((yahooSurvivorNumerator * scanDepth) / yahooSurvivorDenominator)
    ),
    yahooBasinCap: YAHOO_BASIN_CAP,
    factors: SCAN_DEPTH_BASIN_FACTORS,
  };
}

function finiteCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.trunc(number);
}

/**
 * Le pool choisi détermine un seul bassin. Strict et Research ne s'additionnent pas.
 * La cible de survivants Yahoo n'est pas le nombre de titres examinés.
 * @param {{
 *   plan: ReturnType<typeof planScanCapacity>,
 *   poolMode: string,
 *   availableStrict?: number,
 *   availableResearch?: number,
 *   availableFallback?: number,
 *   bankSize?: number | null,
 * }} params
 */
export function resolveSessionBasins({
  plan,
  poolMode,
  availableStrict = 0,
  availableResearch = 0,
  availableFallback = 0,
  bankSize = null,
}) {
  if (!plan) return null;
  const availableRaw =
    poolMode === "research_expanded"
      ? availableResearch
      : poolMode === "fallback_65"
        ? availableFallback
        : poolMode === "strict_watchlist"
          ? availableStrict
          : 0;
  const availableBasin = finiteCount(availableRaw);
  const initialBasin =
    poolMode === "fallback_65"
      ? Math.min(availableBasin, plan.yahooBasinCap)
      : poolMode === "research_expanded"
        ? plan.researchInitial
        : poolMode === "strict_watchlist"
          ? plan.strictInitial
          : 0;
  const yahooExamine = Math.max(0, Math.min(availableBasin, initialBasin, plan.yahooBasinCap));
  const numericBank = Number(bankSize);
  return {
    poolMode,
    bankSize: Number.isFinite(numericBank) && numericBank >= 0 ? numericBank : null,
    availableBasin,
    initialBasin,
    yahooExamine,
    yahooSurvivorTarget: plan.yahooSurvivorTarget,
    ibkrMax: plan.ibkrMax,
    yahooBasinCap: plan.yahooBasinCap,
  };
}

/**
 * Plafond du véritable envoi IBKR : symboles normalisés, dédupliqués, dans l'ordre,
 * sans dépasser Scan Depth. Le Set fourni est mis à jour et traverse les lots d'une session.
 * @param {unknown[]} requestTickers
 * @param {Set<string>} alreadyTransmitted
 * @param {unknown} scanDepth
 */
export function takeNextIbkrTransmission(requestTickers, alreadyTransmitted, scanDepth) {
  const cap = planScanCapacity(scanDepth)?.ibkrMax ?? 0;
  const seen = alreadyTransmitted instanceof Set ? alreadyTransmitted : new Set();
  const raw = Array.isArray(requestTickers) ? requestTickers : [];
  const accepted = [];
  for (const item of raw) {
    const symbol = String(item ?? "").trim().toUpperCase();
    if (!symbol || seen.has(symbol)) continue;
    if (seen.size >= cap) break;
    seen.add(symbol);
    accepted.push(symbol);
  }
  const unchanged =
    accepted.length === raw.length &&
    raw.every((item, index) => accepted[index] === String(item ?? "").trim().toUpperCase());
  return { tickers: accepted, unchanged, transmittedCount: seen.size };
}

/**
 * @param {{ getItem?: (key: string) => unknown } | null | undefined} storage
 */
export function readLegacyScanPreferences(storage) {
  const get = typeof storage?.getItem === "function" ? (key) => storage.getItem(key) : () => null;
  return {
    depthRaw: get(SCAN_DEPTH_STORAGE_KEY),
    yahooRaw: get(LEGACY_YAHOO_KEY),
    strictRaw: get(LEGACY_STRICT_KEY),
    researchRaw: get(LEGACY_RESEARCH_KEY),
  };
}

export function buildLegacyPreferenceSnapshot(prefs) {
  return {
    schema: "wheel.scanDepthLegacyPrefs.v1",
    prefs: {
      depthRaw: prefs?.depthRaw ?? null,
      yahooRaw: prefs?.yahooRaw ?? null,
      strictRaw: prefs?.strictRaw ?? null,
      researchRaw: prefs?.researchRaw ?? null,
    },
  };
}

function legacyRawAbsent(raw) {
  return raw == null || String(raw).trim() === "";
}

/** Vrai seulement si aucune ancienne préférence n'a réellement été enregistrée. */
export function legacyPreferenceValuesAbsent(prefs) {
  return (
    legacyRawAbsent(prefs?.depthRaw) &&
    legacyRawAbsent(prefs?.yahooRaw) &&
    legacyRawAbsent(prefs?.strictRaw) &&
    legacyRawAbsent(prefs?.researchRaw)
  );
}

export function parseLegacyPreferenceSnapshot(raw) {
  if (raw == null || String(raw).trim() === "") return null;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed?.schema !== "wheel.scanDepthLegacyPrefs.v1" || !parsed.prefs || typeof parsed.prefs !== "object") {
      return null;
    }
    return {
      depthRaw: parsed.prefs.depthRaw ?? null,
      yahooRaw: parsed.prefs.yahooRaw ?? null,
      strictRaw: parsed.prefs.strictRaw ?? null,
      researchRaw: parsed.prefs.researchRaw ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Sépare la configuration historique (instantané, sinon préférences au premier chargement)
 * de la Scan Depth effective actuelle.
 * @param {{ getItem?: (key: string) => unknown } | null | undefined} storage
 */
export function resolveScanDepthBoot(storage) {
  const live = readLegacyScanPreferences(storage);
  const get = typeof storage?.getItem === "function" ? (key) => storage.getItem(key) : () => null;
  const snapshot = parseLegacyPreferenceSnapshot(get(LEGACY_PREFS_SNAPSHOT_KEY));
  const snapshotPresent = snapshot != null;
  const historicalAbsent = snapshotPresent && legacyPreferenceValuesAbsent(snapshot);
  const migrationPrefs = historicalAbsent
    ? { depthRaw: null, yahooRaw: null, strictRaw: null, researchRaw: null }
    : snapshotPresent
      ? snapshot
      : live;
  const migration = describeScanDepthMigration(migrationPrefs);
  let scanDepth = migration.scanDepth;
  if (snapshotPresent) {
    const liveDepth = parseStoredScanDepth(live.depthRaw);
    if (liveDepth.ok) scanDepth = liveDepth.depth;
  }
  return { snapshotPresent, historicalAbsent, migrationPrefs, scanDepth, live };
}

function interpretLegacyYahoo(raw) {
  if (raw == null || String(raw).trim() === "") {
    return { present: false, valid: false, applied: LEGACY_CONTROL_DEFAULTS.yahoo, raw: null };
  }
  const text = String(raw).trim();
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) {
    return { present: true, valid: false, applied: LEGACY_CONTROL_DEFAULTS.yahoo, raw: text };
  }
  return { present: true, valid: true, applied: value, raw: text };
}

function interpretLegacyPool(raw, fallback) {
  if (raw == null || String(raw).trim() === "") {
    return { present: false, valid: false, applied: fallback, raw: null };
  }
  const text = String(raw).trim();
  const applied = readStoredPoolCapacity(text, fallback);
  const parsed = Number(text);
  const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= 400 && parsed === applied;
  return { present: true, valid, applied, raw: text };
}

/**
 * L'avis décrit la configuration historique. currentDepth est la valeur effective du moment :
 * elle ne réécrit pas l'historique et n'est pas présentée comme une ancienne préférence.
 * @param {ReturnType<typeof readLegacyScanPreferences>} prefs
 * @param {{ currentDepth?: number }} [options]
 */
export function describeScanDepthMigration(prefs, options = {}) {
  const source = prefs || {};
  const depthParsed = parseStoredScanDepth(source.depthRaw);
  const scanDepth = depthParsed.ok ? depthParsed.depth : SCAN_DEPTH_DEFAULT;
  const requestedCurrent = Number(options.currentDepth);
  const currentDepth =
    Number.isInteger(requestedCurrent) && requestedCurrent >= SCAN_DEPTH_MIN && requestedCurrent <= SCAN_DEPTH_MAX
      ? requestedCurrent
      : scanDepth;
  const plan = planScanCapacity(scanDepth);
  const yahoo = interpretLegacyYahoo(source.yahooRaw);
  const strict = interpretLegacyPool(source.strictRaw, LEGACY_CONTROL_DEFAULTS.strict);
  const research = interpretLegacyPool(source.researchRaw, LEGACY_CONTROL_DEFAULTS.research);
  const fresh =
    !depthParsed.ok &&
    depthParsed.reason === "absent" &&
    !yahoo.present &&
    !strict.present &&
    !research.present;

  /** @type {{ field: string, previous: number | null, effective: number, raw: unknown, text: string }[]} */
  const differences = [];
  const pushIfDifferent = (field, legacy, effective, label) => {
    const invalid = legacy.present && !legacy.valid;
    if (!fresh && (legacy.applied !== effective || invalid)) {
      const origin = legacy.present ? "" : " (défaut ancien)";
      const invalidNote = invalid ? ` Valeur enregistrée « ${legacy.raw} » inutilisable.` : "";
      differences.push({
        field,
        previous: legacy.applied,
        effective,
        raw: legacy.raw,
        text: `${label} historique ${legacy.applied}${origin} → ${effective}.${invalidNote}`,
      });
    }
  };
  pushIfDifferent("yahoo", yahoo, plan.yahooSurvivorTarget, "Yahoo");
  pushIfDifferent("strict", strict, plan.strictInitial, "Strict max");
  pushIfDifferent("research", research, plan.researchInitial, "Research limit");

  const depthKept = depthParsed.ok === true;
  let notice = null;
  if (!fresh && (!depthKept || differences.length > 0)) {
    const parts = ["Configuration historique non reproduite exactement par Scan Depth."];
    if (!depthKept) {
      const rawLabel =
        source.depthRaw == null || String(source.depthRaw).trim() === ""
          ? "absente"
          : `« ${String(source.depthRaw).trim()} »`;
      parts.push(`Depth historique ${rawLabel} inutilisable.`);
    } else {
      parts.push(`Depth historique : ${scanDepth} (ancienne Depth conservée).`);
    }
    parts.push(`Scan Depth effectif actuel : ${currentDepth}.`);
    for (const diff of differences) parts.push(diff.text);
    parts.push("Les anciennes préférences restent enregistrées pour un retour arrière.");
    notice = parts.join(" ");
  }
  const fingerprint = notice
    ? JSON.stringify({
        depthRaw: source.depthRaw ?? null,
        yahooRaw: source.yahooRaw ?? null,
        strictRaw: source.strictRaw ?? null,
        researchRaw: source.researchRaw ?? null,
        depthKept,
        fields: differences.map((diff) => diff.field),
      })
    : null;

  return {
    fresh,
    depthKept,
    depthReason: depthParsed.ok ? null : depthParsed.reason,
    depthRaw: source.depthRaw ?? null,
    scanDepth,
    currentDepth,
    plan,
    differences,
    notice,
    fingerprint,
  };
}

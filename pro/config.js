// Pro tier settings. Every Polar value here is a public identifier, not a
// secret: all of them are safe to ship in the extension.
//
// Pro stays hidden and cannot be unlocked until the production block holds an
// organization ID and at least one benefit ID.

// Never ship with this set to true. tests/config.test.mjs and
// tools/check-release.mjs both fail while it is.
//
// For a local sandbox run: set this to true and paste the sandbox values into
// POLAR_SANDBOX below, then undo both before committing. Keep a copy of the
// sandbox values in tools/polar-sandbox.local.json (git-ignored, never zipped)
// so the release check can confirm none of them leaked into POLAR_PRODUCTION.
export const POLAR_USE_SANDBOX = false;

// Production values, from the seller's Polar organization.
export const POLAR_PRODUCTION = Object.freeze({
  // Organization ID (a version-4 UUID): Polar → Settings → General.
  organizationId: "347c1803-94d3-4c0b-91e6-8486f807eb70",
  // License-key benefit IDs that unlock Pro in this extension. A key for any
  // other product in the same organization is refused.
  //
  // Set each benefit's activation limit (5 for X Pro, 20 for the bundle)
  // BEFORE the first sale and never add or lower one later: a browser
  // activated while its key had no limit holds no activation, and adding a
  // limit afterwards would lock every such install out on its next check.
  benefitIds: Object.freeze({
    // Benefit "Pro license key for X API Usage Tracker" (key prefix ZEALOTX,
    // 5 activations, no expiry), on the product "Pro license for X API Usage
    // Tracker (unofficial)", $19 one-time. Required for a release.
    xPro: "6975c298-01d4-4c12-be65-65605950cdf9",
    // All-badges bundle (key prefix ZEALOTALL, 20 activations). Not attached
    // to a product yet, so no real bundle key exists until it goes on sale.
    bundle: "196374c8-b297-44d6-8e53-a71a8b897076",
  }),
  // Hosted checkout link for the one-time Pro product.
  checkoutUrl: "https://buy.polar.sh/polar_cl_qIBGNmov1yL6Xp7ivxgqFqWxmdL1xTC0JedNZ023PJG",
  // The buyer's purchases page, where keys are shown and seats can be freed.
  portalUrl: "https://polar.sh/zealot/portal",
});

// Sandbox values, for local testing only. Must be empty whenever the file is
// committed or packaged (the release check enforces this), so the store zip
// never carries a sandbox identifier.
export const POLAR_SANDBOX = Object.freeze({
  organizationId: "",
  benefitIds: Object.freeze({ xPro: "", bundle: "" }),
  checkoutUrl: "",
  portalUrl: "",
});

export const POLAR_API_BASE_PRODUCTION = "https://api.polar.sh";
export const POLAR_API_BASE_SANDBOX = "https://sandbox-api.polar.sh";

export const PRO_PRICE_LABEL = "$19";

// The seller's terms of sale and refund policy, linked under the buy button.
export const TERMS_URL = "https://badges.zealot.company/terms/";
export const REFUNDS_URL = "https://badges.zealot.company/refunds/";

// How often a stored key is re-checked, how long Pro stays unlocked when Polar
// cannot be reached since the last successful check, and the shortest gap
// between two checks the user asks for by hand.
export const LICENSE_RECHECK_MS = 24 * 60 * 60 * 1000;
export const LICENSE_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
export const LICENSE_MANUAL_RECHECK_MS = 60 * 1000;
// While Pro is paused (no successful check for the whole grace window), how
// often to try again, so it returns soon after the browser is back online.
export const LICENSE_PAUSED_RECHECK_MS = 30 * 60 * 1000;
// A key Polar has rejected is re-checked daily for this long (in case the
// seller re-enables it), then never again until the user acts.
export const LICENSE_INVALID_GIVE_UP_MS = 30 * 24 * 60 * 60 * 1000;

// chrome.storage.local keys owned by the Pro tier. history and alertsFired are
// prefixes: each X developer account has its own entry (see historyKey).
export const STORAGE_KEYS = Object.freeze({
  license: "proLicense",
  history: "proHistory",
  alertSettings: "proAlertSettings",
  alertsFired: "proAlertsFired",
  webhookRetries: "proWebhookRetries",
  // A wait Polar asked for while no key was stored to keep it on (epoch ms).
  polarWaitUntil: "proPolarWaitUntil",
});

// One storage entry per account, so two accounts' data can neither blend nor
// overwrite each other. The prefix also keeps an account ID such as
// "__proto__" from ever being an object key by itself.
function accountKey(prefix, accountId) {
  const id = typeof accountId === "string" || Number.isFinite(accountId) ? String(accountId).trim() : "";
  return id ? `${prefix}:${id}` : null;
}

/** Storage key of an account's spend history, or null when the account is unknown. */
export const historyKey = (accountId) => accountKey(STORAGE_KEYS.history, accountId);

/** Storage key of an account's raised alerts, or null when the account is unknown. */
export const alertsFiredKey = (accountId) => accountKey(STORAGE_KEYS.alertsFired, accountId);

/** Whether a storage key holds some account's spend history. */
export const isHistoryKey = (key) => key.startsWith(`${STORAGE_KEYS.history}:`);

/** Whether a storage key holds some account's raised alerts. */
export const isAlertsFiredKey = (key) => key.startsWith(`${STORAGE_KEYS.alertsFired}:`);

/**
 * The one normaliser for Polar identifiers, used by the extension and by every
 * release check: surrounding whitespace removed, lower case. Comparing ids any
 * other way lets a value differing only in case or a pasted space slip past.
 */
export function normalizeId(value) {
  return String(value ?? "").trim().toLowerCase();
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {Object} ProConfig
 * @property {boolean} sandbox
 * @property {string} apiBase
 * @property {string} organizationId
 * @property {string[]} benefitIds   Allow-list; empty entries removed.
 * @property {string} xProBenefitId  The X Pro benefit alone ("" if unset).
 * @property {string} bundleBenefitId
 * @property {string} checkoutUrl
 * @property {string} portalUrl
 * @property {string} priceLabel
 * @property {number} recheckMs
 * @property {number} graceMs
 * @property {number} manualRecheckMs
 * @property {number} pausedRecheckMs
 * @property {number} invalidGiveUpMs
 */

/** Builds the effective configuration from the constants above. */
export function buildProConfig({ sandbox = POLAR_USE_SANDBOX, production = POLAR_PRODUCTION, sandboxValues = POLAR_SANDBOX } = {}) {
  const src = sandbox ? sandboxValues : production;
  return Object.freeze({
    sandbox: Boolean(sandbox),
    apiBase: sandbox ? POLAR_API_BASE_SANDBOX : POLAR_API_BASE_PRODUCTION,
    organizationId: normalizeId(src?.organizationId),
    benefitIds: Object.freeze(Object.values(src?.benefitIds || {}).map(normalizeId).filter(Boolean)),
    xProBenefitId: normalizeId(src?.benefitIds?.xPro),
    bundleBenefitId: normalizeId(src?.benefitIds?.bundle),
    checkoutUrl: String(src?.checkoutUrl || "").trim(),
    portalUrl: String(src?.portalUrl || "").trim(),
    priceLabel: PRO_PRICE_LABEL,
    recheckMs: LICENSE_RECHECK_MS,
    graceMs: LICENSE_GRACE_MS,
    manualRecheckMs: LICENSE_MANUAL_RECHECK_MS,
    pausedRecheckMs: LICENSE_PAUSED_RECHECK_MS,
    invalidGiveUpMs: LICENSE_INVALID_GIVE_UP_MS,
  });
}

let active = buildProConfig();

/** The configuration in effect. */
export function proConfig() {
  return active;
}

/**
 * Replaces the configuration in effect. For tests only, so the suite does not
 * depend on which identifiers the file holds. Call with no argument to restore.
 * @param {Partial<ProConfig>} [overrides]
 */
export function setProConfigForTests(overrides) {
  // Inside the extension a page or the worker could otherwise swap the
  // identifiers, so the override exists for Node tests only.
  if (globalThis.chrome?.runtime?.id) throw new Error("setProConfigForTests is for tests only");
  active = overrides ? Object.freeze({ ...buildProConfig(), ...overrides }) : buildProConfig();
  return active;
}

/** True when a key can be sold and checked: an organization and at least one product. */
export function isProConfigured(config = active) {
  return (
    UUID_V4.test(config?.organizationId || "") &&
    Array.isArray(config?.benefitIds) &&
    config.benefitIds.length > 0 &&
    config.benefitIds.every((id) => UUID.test(id))
  );
}

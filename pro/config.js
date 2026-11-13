// Pro tier settings. Every Polar value here is a public identifier, not a
// secret: all of them are safe to ship in the extension.
//
// Pro stays hidden and cannot be unlocked until the production block holds an
// organization ID and at least one benefit ID.

// Never ship with this set to true. tests/config.test.mjs and
// tools/check-release.mjs both fail while it is.
export const POLAR_USE_SANDBOX = false;

// Production values, from the seller's Polar organization.
export const POLAR_PRODUCTION = Object.freeze({
  // Organization ID (a version-4 UUID): Polar → Settings → General.
  organizationId: "",
  // License-key benefit IDs that unlock Pro in this extension. A key for any
  // other product in the same organization is refused.
  benefitIds: Object.freeze({
    // "X API Usage Tracker Pro"
    xPro: "",
    // All-badges bundle
    bundle: "",
  }),
  // Hosted checkout link for the one-time Pro product.
  checkoutUrl: "",
  // The buyer's purchases page, where keys are shown and seats can be freed.
  portalUrl: "",
});

// Sandbox values, for local testing only.
export const POLAR_SANDBOX = Object.freeze({
  organizationId: "",
  benefitIds: Object.freeze({ xPro: "", bundle: "" }),
  checkoutUrl: "",
  portalUrl: "",
});

export const POLAR_API_BASE_PRODUCTION = "https://api.polar.sh";
export const POLAR_API_BASE_SANDBOX = "https://sandbox-api.polar.sh";

export const PRO_PRICE_LABEL = "$19";

// How often a stored key is re-checked, how long Pro stays unlocked when Polar
// cannot be reached since the last successful check, and the shortest gap
// between two checks the user asks for by hand.
export const LICENSE_RECHECK_MS = 24 * 60 * 60 * 1000;
export const LICENSE_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
export const LICENSE_MANUAL_RECHECK_MS = 60 * 1000;

// chrome.storage.local keys owned by the Pro tier.
export const STORAGE_KEYS = Object.freeze({
  license: "proLicense",
  history: "proHistory",
  historyAccount: "proHistoryAccount",
  alertSettings: "proAlertSettings",
  alertsFired: "proAlertsFired",
});

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {Object} ProConfig
 * @property {boolean} sandbox
 * @property {string} apiBase
 * @property {string} organizationId
 * @property {string[]} benefitIds   Allow-list; empty entries removed.
 * @property {string} checkoutUrl
 * @property {string} portalUrl
 * @property {string} priceLabel
 * @property {number} recheckMs
 * @property {number} graceMs
 * @property {number} manualRecheckMs
 */

/** Builds the effective configuration from the constants above. */
export function buildProConfig({ sandbox = POLAR_USE_SANDBOX, production = POLAR_PRODUCTION, sandboxValues = POLAR_SANDBOX } = {}) {
  const src = sandbox ? sandboxValues : production;
  return Object.freeze({
    sandbox: Boolean(sandbox),
    apiBase: sandbox ? POLAR_API_BASE_SANDBOX : POLAR_API_BASE_PRODUCTION,
    organizationId: String(src?.organizationId || "").trim(),
    benefitIds: Object.freeze(
      Object.values(src?.benefitIds || {})
        .map((id) => String(id || "").trim().toLowerCase())
        .filter(Boolean)
    ),
    checkoutUrl: String(src?.checkoutUrl || "").trim(),
    portalUrl: String(src?.portalUrl || "").trim(),
    priceLabel: PRO_PRICE_LABEL,
    recheckMs: LICENSE_RECHECK_MS,
    graceMs: LICENSE_GRACE_MS,
    manualRecheckMs: LICENSE_MANUAL_RECHECK_MS,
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

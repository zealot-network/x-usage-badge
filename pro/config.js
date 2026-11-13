// Pro tier settings. The two Polar values are public identifiers, not secrets:
// they are safe to ship in the extension.

// Organization ID (UUID) from Polar: Settings → General. Pro cannot be sold or
// unlocked until this is filled in.
export const POLAR_ORGANIZATION_ID = "";

// Hosted checkout link for the one-time Pro product.
export const POLAR_CHECKOUT_URL = "";

// Switch to "https://sandbox-api.polar.sh" to test with sandbox keys.
export const POLAR_API_BASE = "https://api.polar.sh";

export const PRO_PRICE_LABEL = "$19";

// How often a stored key is re-checked, and how long Pro stays unlocked when
// Polar cannot be reached (offline, outage) since the last successful check.
export const LICENSE_RECHECK_MS = 24 * 60 * 60 * 1000;
export const LICENSE_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

export function isProConfigured() {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(POLAR_ORGANIZATION_ID);
}

// chrome.storage.local keys owned by the Pro tier.
export const STORAGE_KEYS = Object.freeze({
  license: "proLicense",
  history: "proHistory",
  historyAccount: "proHistoryAccount",
  alertSettings: "proAlertSettings",
  alertsFired: "proAlertsFired",
});

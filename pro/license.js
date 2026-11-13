// Pro license handling against Polar's public license-key endpoints.
//
// Both endpoints are unauthenticated and meant for public clients, so there is
// no secret here and no server of ours. Everything network-related takes an
// injected fetch so it can be tested, and every time-dependent function takes
// "now" from the caller.
//
// Only the key, its status and bookkeeping timestamps are kept. Polar's
// response also carries the buyer's name and email; those are never stored.

/**
 * @typedef {Object} License
 * @property {string|null} key           The license key as entered.
 * @property {"active"|"invalid"|"none"} status
 * @property {string|null} activationId  Set only when the key has an activation limit.
 * @property {number|null} validatedAt   Last time Polar confirmed the key (epoch ms).
 * @property {number|null} checkedAt     Last attempt, successful or not (epoch ms).
 * @property {number|null} expiresAt     Key expiry from Polar, if any (epoch ms).
 * @property {string|null} displayKey    Masked key for the UI.
 */

/**
 * @typedef {Object} CheckResult
 * @property {boolean} ok
 * @property {"granted"|"invalid"|"wrong_product"|"limit"|"network"|"not_configured"|"bad_input"} reason
 * @property {License} [license]  Present when ok, and when a stored key was rejected.
 * @property {string} message     Plain-English line for the UI.
 */

export const ACTIVATION_LABEL = "X API Usage Tracker (Chrome)";

/** @returns {License} */
export function emptyLicense() {
  return {
    key: null,
    status: "none",
    activationId: null,
    validatedAt: null,
    checkedAt: null,
    expiresAt: null,
    displayKey: null,
  };
}

/** Coerces anything read back from storage into a well-formed License. */
export function normalizeLicense(raw) {
  const base = emptyLicense();
  if (!raw || typeof raw !== "object") return base;
  const key = typeof raw.key === "string" && raw.key.trim() ? raw.key.trim() : null;
  if (!key) return base;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    key,
    status: raw.status === "active" || raw.status === "invalid" ? raw.status : "none",
    activationId: typeof raw.activationId === "string" && raw.activationId ? raw.activationId : null,
    validatedAt: num(raw.validatedAt),
    checkedAt: num(raw.checkedAt),
    expiresAt: num(raw.expiresAt),
    displayKey: typeof raw.displayKey === "string" && raw.displayKey ? raw.displayKey : maskKey(key),
  };
}

/** "ABCD-1234-EFGH-5678" → "••••5678". Never shows more than the last 4. */
export function maskKey(key) {
  const s = typeof key === "string" ? key.trim() : "";
  if (!s) return "";
  return `••••${s.slice(-4)}`;
}

/**
 * Whether Pro features are unlocked right now.
 * A confirmed key stays unlocked for graceMs after its last successful check,
 * so an outage or a flight does not lock a paying user out. An expired key or
 * one Polar has rejected is locked immediately.
 */
export function isProActive(license, now, { graceMs }) {
  const lic = normalizeLicense(license);
  if (lic.status !== "active" || lic.validatedAt == null) return false;
  if (!Number.isFinite(now)) return false;
  if (lic.expiresAt != null && now >= lic.expiresAt) return false;
  // A clock set backwards must not extend the grace window indefinitely, but a
  // small skew should not lock anyone out either: treat "in the future" as now.
  const since = Math.max(0, now - lic.validatedAt);
  return since <= graceMs;
}

/**
 * Whether a stored key is due for a background re-check.
 * A rejected key keeps being re-checked on the same cadence, so one that the
 * seller re-enables comes back without the user doing anything.
 */
export function needsRecheck(license, now, { recheckMs }) {
  const lic = normalizeLicense(license);
  if (!lic.key) return false;
  if (lic.checkedAt == null) return true;
  return now - lic.checkedAt >= recheckMs || now < lic.checkedAt;
}

function toMs(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

async function postJson(fetchImpl, url, body) {
  const resp = await fetchImpl(url, {
    method: "POST",
    // No cookies: this is a different site from the Console and needs none.
    credentials: "omit",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await resp.json();
  } catch {
    // Non-JSON body: the status code alone decides below.
  }
  return { status: resp.status, json };
}

/**
 * Puts a key into the form Polar stores: no surrounding or inner whitespace,
 * upper case. Keys are matched exactly, and pasted keys often carry a stray
 * space or line break.
 */
export function normalizeKey(key) {
  return typeof key === "string" ? key.replace(/\s+/g, "").toUpperCase() : "";
}

const NOT_RECOGNISED = "That key wasn't recognised. It may be mistyped, refunded or expired.";

// Polar's own "no such key" answer. Any other 404 (a proxy, a retired API
// version, a captive portal) says nothing about the key.
const isKeyNotFound = (res) => res.status === 404 && res.json?.error === "ResourceNotFound";

/**
 * Checks a key with Polar and returns the License to store.
 *
 * First entry of a key: validates it, and if the key carries an activation
 * limit, claims one activation for this install. Later re-checks pass the
 * stored activation id so they do not consume another.
 *
 * Verdict versus outage. Only two answers are treated as Polar's verdict that
 * a key is not valid: a 404 whose body says "ResourceNotFound" (unknown,
 * revoked, refunded, disabled or expired; Polar does not distinguish these),
 * and a 200 for a product this extension does not accept. Everything else
 * (network failure, a 404 without that body, 400, 422, 429, any 5xx, a
 * non-JSON body) means the key could not be checked: nothing is returned to
 * store, the caller keeps the previous license and the grace window applies.
 * There are no retries here.
 *
 * @param {string} key
 * @param {Object} opts
 * @param {typeof fetch} opts.fetchImpl
 * @param {string} opts.apiBase
 * @param {string} opts.organizationId
 * @param {string[]} opts.benefitIds  Benefit IDs that unlock Pro here. A granted
 *   key for any other benefit in the organization is refused.
 * @param {number} opts.now
 * @param {License} [opts.previous]  The stored license when re-checking.
 * @param {boolean} [opts.allowActivate=true]  Pass false for background
 *   re-checks: a seat is only ever claimed when the user enters the key, so a
 *   seat the buyer freed in Polar is not silently taken back.
 * @returns {Promise<CheckResult>}
 */
export async function checkLicense(key, { fetchImpl, apiBase, organizationId, benefitIds, now, previous, allowActivate = true }) {
  const entered = normalizeKey(key);
  if (!entered || entered.length > 200) {
    return {
      ok: false,
      reason: "bad_input",
      message: "Enter your license key. It is shown after checkout and on your Polar purchases page.",
    };
  }
  const allowed = (Array.isArray(benefitIds) ? benefitIds : []).map((id) => String(id).toLowerCase()).filter(Boolean);
  if (!organizationId || allowed.length === 0) {
    return { ok: false, reason: "not_configured", message: "Pro is not available in this build yet." };
  }
  const isAllowed = (benefitId) => typeof benefitId === "string" && allowed.includes(benefitId.toLowerCase());

  const prev = normalizeLicense(previous);
  const sameKey = normalizeKey(prev.key) === entered;
  let activationId = sameKey ? prev.activationId : null;
  // Kept on a rejected license for the same key, so that if the key works
  // again this install reuses its own seat instead of claiming another.
  let keptActivationId = activationId;
  const base = String(apiBase).replace(/\/+$/, "");
  const validateUrl = `${base}/v1/customer-portal/license-keys/validate`;
  const activateUrl = `${base}/v1/customer-portal/license-keys/activate`;

  const rejected = (reason, message) => ({
    ok: false,
    reason,
    message,
    license: {
      ...emptyLicense(),
      key: entered,
      status: "invalid",
      activationId: keptActivationId,
      checkedAt: now,
      displayKey: maskKey(entered),
    },
  });
  const unreachable = () => ({
    ok: false,
    reason: "network",
    message: "Couldn't check the key just now. Check your connection and try again in a minute.",
  });

  try {
    const body = { key: entered, organization_id: organizationId };
    if (activationId) body.activation_id = activationId;
    let res = await postJson(fetchImpl, validateUrl, body);

    // A stored activation can be removed from Polar's side (the buyer freed a
    // seat), which Polar also reports as not found. Fall back to a plain
    // validation, then claim a seat again below.
    if (isKeyNotFound(res) && activationId) {
      activationId = null;
      keptActivationId = null;
      res = await postJson(fetchImpl, validateUrl, { key: entered, organization_id: organizationId });
    }

    if (isKeyNotFound(res)) return rejected("invalid", NOT_RECOGNISED);
    if (res.status !== 200 || !res.json || typeof res.json !== "object") return unreachable();

    const data = res.json;
    if (data.status && data.status !== "granted") {
      return rejected("invalid", "That license is no longer active.");
    }
    // A real key for something else the seller offers. Checked before any
    // activation: activate has no product filter and would use up a seat.
    if (!isAllowed(data.benefit_id)) {
      return rejected("wrong_product", "That key is for a different product.");
    }

    const limit = typeof data.limit_activations === "number" ? data.limit_activations : null;
    if (limit != null && !activationId && !allowActivate) {
      return rejected("invalid", "This browser's seat for the key was released. Enter the key again to use it here.");
    }
    if (limit != null && !activationId) {
      const act = await postJson(fetchImpl, activateUrl, {
        key: entered,
        organization_id: organizationId,
        label: ACTIVATION_LABEL,
      });
      if (act.status === 200 && act.json?.id) {
        activationId = String(act.json.id);
        const activatedBenefit = act.json.license_key?.benefit_id;
        if (activatedBenefit != null && !isAllowed(activatedBenefit)) {
          // Should be impossible after the check above; give the seat back.
          await releaseActivation(
            { key: entered, status: "active", activationId },
            { fetchImpl, apiBase, organizationId }
          );
          return rejected("wrong_product", "That key is for a different product.");
        }
      } else if (act.status === 403 && act.json?.error === "NotPermitted") {
        if (/limit/i.test(String(act.json.detail ?? ""))) {
          return rejected(
            "limit",
            `This key is already in use on ${limit} ${limit === 1 ? "browser" : "browsers"}, its limit. Free one up from your Polar purchases page, then try again.`
          );
        }
        // The key stopped being active between the two calls.
        return rejected("invalid", NOT_RECOGNISED);
      } else if (isKeyNotFound(act)) {
        return rejected("invalid", NOT_RECOGNISED);
      } else {
        return unreachable();
      }
    }

    return {
      ok: true,
      reason: "granted",
      message: "Pro unlocked. Thank you.",
      license: {
        key: entered,
        status: "active",
        activationId,
        validatedAt: now,
        checkedAt: now,
        expiresAt: toMs(data.expires_at),
        displayKey: maskKey(entered),
      },
    };
  } catch {
    return unreachable();
  }
}

/**
 * Applies a re-check result to the stored license.
 * Rejection replaces it; an unreachable service only records the attempt.
 * Once the offline grace window has run out the attempt is not recorded, so
 * the next refresh tries again instead of leaving a paying user locked for a
 * further day.
 * @returns {License}
 */
export function applyRecheck(stored, result, now, { graceMs } = {}) {
  const lic = normalizeLicense(stored);
  if (result?.license) return normalizeLicense(result.license);
  const lapsed = lic.status === "active" && Number.isFinite(graceMs) && !isProActive(lic, now, { graceMs });
  return lapsed ? lic : { ...lic, checkedAt: now };
}

/**
 * Releases this install's activation so the seat can be used elsewhere.
 * Best effort: failures are ignored, the buyer can also free seats in Polar.
 * @returns {Promise<boolean>} true when Polar confirmed the release.
 */
export async function releaseActivation(license, { fetchImpl, apiBase, organizationId }) {
  const lic = normalizeLicense(license);
  if (!lic.key || !lic.activationId || !organizationId) return false;
  try {
    const base = String(apiBase).replace(/\/+$/, "");
    const resp = await fetchImpl(`${base}/v1/customer-portal/license-keys/deactivate`, {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ key: lic.key, organization_id: organizationId, activation_id: lic.activationId }),
    });
    return resp.status >= 200 && resp.status < 300;
  } catch {
    return false;
  }
}

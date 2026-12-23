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
 * @property {number|null} invalidSince  When Polar first rejected this key (epoch ms).
 * @property {number|null} retryAfterUntil  Polar asked not to call again before this (epoch ms).
 */

/**
 * @typedef {Object} CheckResult
 * @property {boolean} ok
 * @property {"granted"|"invalid"|"expired"|"wrong_product"|"limit"|"network"|"not_configured"|"bad_input"} reason
 * @property {License} [license]  Present when ok, and when a stored key was rejected.
 * @property {string} message     Plain-English line for the UI.
 * @property {number} [retryAfterUntil]  On a 429 that named a wait (epoch ms).
 * @property {boolean} [seatMayBeUsed]  The activate request got no usable answer.
 */

// A request that has not answered by then counts as "could not check".
export const LICENSE_REQUEST_TIMEOUT_MS = 15_000;
// Longer for the request that claims a seat: giving up on it early can leave a
// seat taken at Polar that this browser knows nothing about.
export const LICENSE_ACTIVATE_TIMEOUT_MS = 30_000;
// The longest wait a Retry-After header is allowed to impose.
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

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
    invalidSince: null,
    retryAfterUntil: null,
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
    invalidSince: num(raw.invalidSince),
    retryAfterUntil: num(raw.retryAfterUntil),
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
 * Where a stored key stands, for the UI and for the re-check cadence.
 *   "none"     no key stored
 *   "active"   Pro is unlocked
 *   "paused"   a good key whose last successful check is older than the grace
 *              window (offline, or Polar unreachable)
 *   "expired"  Polar gave the key an expiry date, and it has passed
 *   "invalid"  Polar rejected the key (refunded, disabled, wrong product...)
 */
export function licenseState(license, now, { graceMs }) {
  const lic = normalizeLicense(license);
  if (!lic.key || lic.status === "none") return "none";
  if (lic.status === "invalid") return "invalid";
  if (lic.expiresAt != null && Number.isFinite(now) && now >= lic.expiresAt) return "expired";
  return isProActive(lic, now, { graceMs }) ? "active" : "paused";
}

/**
 * Whether a stored key is due for a background check.
 *   active:  every recheckMs (about daily)
 *   paused:  every pausedRecheckMs (about every 30 minutes), so Pro comes back
 *            soon after the browser is online again
 *   invalid: every recheckMs, so a key the seller re-enables comes back, but
 *            only for invalidGiveUpMs after it was first rejected; then never
 *   expired: every recheckMs (the seller may extend it)
 * Never while Polar's Retry-After is still running.
 */
export function needsRecheck(license, now, { recheckMs, pausedRecheckMs = recheckMs, graceMs, invalidGiveUpMs = Infinity }) {
  const lic = normalizeLicense(license);
  if (!lic.key) return false;
  if (lic.retryAfterUntil != null && now < lic.retryAfterUntil) return false;
  if (lic.status === "invalid" && lic.invalidSince != null && now - lic.invalidSince >= invalidGiveUpMs) return false;
  if (lic.checkedAt == null || now < lic.checkedAt) return true;
  const paused = Number.isFinite(graceMs) && licenseState(lic, now, { graceMs }) === "paused";
  return now - lic.checkedAt >= (paused ? pausedRecheckMs : recheckMs);
}

function toMs(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

// Retry-After as seconds or an HTTP date → milliseconds to wait, or null.
function retryAfterMs(resp, now) {
  const raw = resp?.headers?.get?.("retry-after");
  if (raw == null || String(raw).trim() === "") return null;
  const s = String(raw).trim();
  let ms = /^\d+$/.test(s) ? Number(s) * 1000 : Date.parse(s) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

/**
 * POSTs JSON and reads the answer. Rejects (so the caller reports "could not
 * check") if nothing has arrived within timeoutMs.
 */
async function postJson(fetchImpl, url, body, { timeoutMs = LICENSE_REQUEST_TIMEOUT_MS, now = NaN } = {}) {
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl?.abort();
      reject(new Error("timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        const resp = await fetchImpl(url, {
          method: "POST",
          // No cookies: this is a different site from the Console and needs none.
          credentials: "omit",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(body),
          signal: ctrl?.signal,
        });
        let json = null;
        try {
          json = await resp.json();
        } catch {
          // Non-JSON body: the status code alone decides below.
        }
        return { status: resp.status, json, retryAfterMs: retryAfterMs(resp, now) };
      })(),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Puts a key into the form Polar stores: no surrounding or inner whitespace,
 * upper case. Keys are matched exactly, and pasted keys often carry a stray
 * space or line break. Removing inner whitespace is safe only because the key
 * prefixes (ZEALOTX, ZEALOTALL) contain no space: never give a Polar benefit a
 * prefix with a space in it.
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
 * Verdict versus outage. Only these answers are treated as Polar's verdict that
 * a key is not valid: a 404 whose body says "ResourceNotFound" (unknown,
 * revoked, refunded, disabled or expired; Polar does not distinguish these);
 * a 200 whose status is "revoked" or "disabled"; a well-formed 200 for a
 * product this extension does not accept; and an expiry date in the past.
 * Everything else (network failure, a timeout, a 404 without that body, 400,
 * 422, 429, any 5xx, a non-JSON body, a 200 that does not match Polar's
 * schema) means the key could not be checked: nothing is returned to store,
 * the caller keeps the previous license and the grace window applies. A future
 * Polar API version changing the answer's shape therefore pauses nobody.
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
 * @param {number} [opts.timeoutMs]  Per request; defaults to 15 s.
 * @param {number} [opts.activateTimeoutMs]  For the activate request; defaults to 30 s.
 * @returns {Promise<CheckResult>}
 */
export async function checkLicense(key, { fetchImpl, apiBase, organizationId, benefitIds, now, previous, allowActivate = true, timeoutMs = LICENSE_REQUEST_TIMEOUT_MS, activateTimeoutMs = LICENSE_ACTIVATE_TIMEOUT_MS }) {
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
  const unreachable = (res) => {
    const out = {
      ok: false,
      reason: "network",
      message: "Couldn't check the key just now. Check your connection and try again in a minute.",
    };
    if (res?.status === 429 && res.retryAfterMs != null && Number.isFinite(now)) {
      out.retryAfterUntil = now + res.retryAfterMs;
      out.message = "Polar is busy. Pro will check again shortly.";
    }
    return out;
  };
  // The activate request was sent, but whether Polar carried it out is unknown.
  const activateUnanswered = () => ({
    ok: false,
    reason: "network",
    seatMayBeUsed: true,
    message:
      "Polar's answer did not arrive, so Pro is not unlocked yet. This attempt may have used one of your key's seats. You can free an unused seat on your Polar purchases page. Try again in a minute.",
  });
  const post = (url, body, ms = timeoutMs) => postJson(fetchImpl, url, body, { timeoutMs: ms, now });

  try {
    const body = { key: entered, organization_id: organizationId };
    if (activationId) body.activation_id = activationId;
    let res = await post(validateUrl, body);

    // Polar also answers "not found" when the stored activation was removed
    // (the buyer freed this browser's seat). Ask again without it. Only a plain
    // validation that succeeds proves the seat is gone: if the key itself is
    // not found either, the activation is kept, so a key that is disabled and
    // later re-enabled gets this browser's own seat back.
    //
    // A background re-check of a key Polar has already rejected skips that
    // second request: one request a day is enough to notice a re-enabled key
    // on its own seat, and re-entering the key in the popup still falls back.
    const alreadyRejected = sameKey && prev.status === "invalid" && !allowActivate;
    if (isKeyNotFound(res) && activationId && !alreadyRejected) {
      res = await post(validateUrl, { key: entered, organization_id: organizationId });
      if (res.status === 200) {
        activationId = null;
        keptActivationId = null;
      }
    }

    if (isKeyNotFound(res)) return rejected("invalid", NOT_RECOGNISED);
    if (res.status !== 200 || !res.json || typeof res.json !== "object" || Array.isArray(res.json)) return unreachable(res);

    const data = res.json;
    if (data.status === "revoked" || data.status === "disabled") {
      return rejected("invalid", "That license is no longer active.");
    }
    // Polar's schema says a 200 always carries status "granted" and a benefit
    // id. Anything else is not an answer we understand, so not a verdict.
    if (data.status !== "granted") return unreachable(res);
    if (typeof data.benefit_id !== "string" || !data.benefit_id.trim()) return unreachable(res);
    // A real key for something else the seller offers. Checked before any
    // activation: activate has no product filter and would use up a seat.
    if (!isAllowed(data.benefit_id)) {
      return rejected("wrong_product", "That key is for a different product.");
    }
    const expiresAt = toMs(data.expires_at);
    if (expiresAt != null && Number.isFinite(now) && now >= expiresAt) {
      return rejected("expired", "That key has expired.");
    }

    const limit = typeof data.limit_activations === "number" ? data.limit_activations : null;
    if (limit != null && !activationId && !allowActivate) {
      return rejected("invalid", "This browser's seat for the key was released. Enter the key again to use it here.");
    }
    if (limit != null && !activationId) {
      let act;
      try {
        act = await post(
          activateUrl,
          { key: entered, organization_id: organizationId, label: ACTIVATION_LABEL },
          activateTimeoutMs
        );
      } catch {
        return activateUnanswered();
      }
      if (act.status === 200 && act.json?.id) {
        activationId = String(act.json.id);
        const activatedBenefit = act.json.license_key?.benefit_id;
        if (activatedBenefit != null && !isAllowed(activatedBenefit)) {
          // Should be impossible after the check above; give the seat back.
          await releaseActivation(
            { key: entered, status: "active", activationId },
            { fetchImpl, apiBase, organizationId, timeoutMs }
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
      } else if (act.status === 200 || act.status >= 500) {
        // A reply cut short, or a gateway giving up on Polar: the seat may
        // have been claimed all the same.
        return activateUnanswered();
      } else {
        return unreachable(act);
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
        expiresAt,
        displayKey: maskKey(entered),
        invalidSince: null,
        retryAfterUntil: null,
      },
    };
  } catch {
    return unreachable();
  }
}

/**
 * Applies a check result to the stored license.
 * A verdict replaces it (a rejection keeps the date of the first rejection, so
 * the 30-day limit on re-checking a rejected key holds). An unreachable
 * service records only the attempt, and any wait Polar asked for; how soon the
 * next attempt follows is needsRecheck's job.
 * @returns {License}
 */
export function applyRecheck(stored, result, now) {
  const lic = normalizeLicense(stored);
  if (result?.license) {
    const next = normalizeLicense(result.license);
    if (next.status === "invalid") {
      const carried = lic.status === "invalid" && lic.key === next.key ? lic.invalidSince : null;
      next.invalidSince = carried ?? now;
    }
    return next;
  }
  return {
    ...lic,
    checkedAt: now,
    retryAfterUntil: Number.isFinite(result?.retryAfterUntil) ? result.retryAfterUntil : null,
  };
}

/**
 * Releases this install's activation so the seat can be used elsewhere.
 * Best effort: there is no retry, the buyer can also free seats in Polar.
 * @returns {Promise<{ released: boolean, retryAfterUntil: number|null }>}
 *   released: Polar confirmed the release, or no longer knows the activation
 *   (the buyer already freed the seat). retryAfterUntil: the end of any wait
 *   Polar asked for (epoch ms); known only when "now" is given.
 */
export async function releaseActivation(license, { fetchImpl, apiBase, organizationId, now = NaN, timeoutMs = LICENSE_REQUEST_TIMEOUT_MS }) {
  const lic = normalizeLicense(license);
  const failed = { released: false, retryAfterUntil: null };
  if (!lic.key || !lic.activationId || !organizationId) return failed;
  try {
    const base = String(apiBase).replace(/\/+$/, "");
    const res = await postJson(
      fetchImpl,
      `${base}/v1/customer-portal/license-keys/deactivate`,
      { key: lic.key, organization_id: organizationId, activation_id: lic.activationId },
      { timeoutMs, now }
    );
    return {
      released: (res.status >= 200 && res.status < 300) || isKeyNotFound(res),
      retryAfterUntil: res.status === 429 && res.retryAfterMs != null && Number.isFinite(now) ? now + res.retryAfterMs : null,
    };
  } catch {
    return failed;
  }
}

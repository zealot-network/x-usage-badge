// pro/alerts.js — decides which usage alerts to raise, and builds webhook requests.
//
// Pure and deterministic: no chrome.*, no DOM, no network, no clock. The caller
// passes "now", persists the returned "fired" map, and does the notifying.

/**
 * @typedef {Object} AlertSettings
 * @property {boolean} enabled               Master switch.
 * @property {number[]} spendThresholds      Percent of the cycle spend cap, sorted ascending.
 * @property {number} lowBalanceUsd          Warn at or below this balance; 0 disables.
 * @property {boolean} outOfCredits
 * @property {boolean} overCap
 * @property {number} freeCreditExpiryDays   Days of notice before free credits expire; 0 disables.
 * @property {boolean} forecastCapWarning
 * @property {number} spikeMultiplier        Today vs. average of prior days; 0 disables.
 * @property {string} webhookUrl             https URL, or "" for none.
 */

/**
 * @typedef {Object} UsageState  Shaped like DEFAULT_STATE in background.js; every field optional.
 * @property {{ id?: ?string, name?: ?string }} [account]
 * @property {{ balanceUsd?: ?number, freeBalanceUsd?: ?number, freeExpiresAt?: ?number }} [credits]
 * @property {{ usedUsd?: ?number, limitUsd?: ?number, utilization?: ?number, overLimit?: ?boolean }} [spend]
 * @property {{ enabled?: ?boolean, thresholdUsd?: ?number, status?: ?string }} [autoRecharge]
 * @property {?number} [billingCycleEnd]     Epoch ms.
 * @property {{ date: string, usd: number }[]} [dailySpend]  Optional; UTC days, used for spike detection.
 */

/**
 * @typedef {Object} ForecastInput  Subset of the forecast module's result.
 * @property {boolean} [willHitCap]
 * @property {?(string|number)} [capHitDate]   "YYYY-MM-DD" or epoch ms.
 * @property {?number} [projectedCycleSpendUsd]
 * @property {string} [confidence]             Only "ok" raises an alert.
 * @property {boolean} [stalled]               Spend has stopped; no alert is raised.
 */

/**
 * @typedef {Object} Alert
 * @property {string} key       De-duplication key, also stored in the fired map.
 * @property {"spend_threshold"|"over_cap"|"out_of_credits"|"low_balance"|"free_credit_expiry"|"forecast_cap"|"spend_spike"} kind
 * @property {"info"|"warning"|"critical"} severity
 * @property {string} title
 * @property {string} message
 */

/**
 * @typedef {Object<string, (number|boolean|CapCheck)>} FiredMap  Alert key -> time raised (epoch ms).
 * One bookkeeping entry sits beside them: "cap:<cycle>" -> the figures that the
 * cycle's alerts were last checked against.
 */

/**
 * @typedef {Object} CapCheck
 * @property {number} capUsd
 * @property {?number} usedUsd   null when the spend was unknown.
 */

const DAY_MS = 86400000;
// Float noise guard: 40 / 50 * 100 style math must still count as "at 80".
const EPSILON = 1e-9;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CAP_ALERT_HEADS = ["spend", "overcap", "forecast"];
const CYCLE_HEADS = new Set([...CAP_ALERT_HEADS, "cap"]);
// Caps are set in cents; anything smaller is noise, not a raise.
const CAP_CHANGE_USD = 0.005;
const SEVERITY_RANK = { critical: 0, warning: 1, info: 2 };

// One or two days of history is too thin a baseline to call anything a spike.
export const MIN_SPIKE_BASELINE_DAYS = 3;

/** @type {AlertSettings} */
export const DEFAULT_ALERT_SETTINGS = Object.freeze({
  enabled: true,
  spendThresholds: Object.freeze([50, 80, 100]),
  lowBalanceUsd: 5,
  outOfCredits: true,
  overCap: true,
  freeCreditExpiryDays: 7,
  forecastCapWarning: true,
  spikeMultiplier: 3,
  webhookUrl: "",
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function numOrNull(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function boolOr(v, fallback) {
  return typeof v === "boolean" ? v : fallback;
}

// Signed dollars: prepaid balance can dip below zero when usage overdraws it.
function usd(n) {
  const text = Math.abs(n).toFixed(2);
  // A fraction of a cent below zero must not print as "-$0.00".
  return `${n < 0 && text !== "0.00" ? "-" : ""}$${text}`;
}

// Sums like 0.1 + 0.2 - 0.3 must land on exactly zero, not 5e-17.
function roundMoney(n) {
  return Math.round(n * 1e6) / 1e6;
}

function utcDay(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

function daysLeftText(cycleEnd, now) {
  if (cycleEnd == null || now == null || cycleEnd <= now) return "";
  const days = Math.ceil((cycleEnd - now) / DAY_MS);
  return days === 1 ? "1 day left." : `${days} days left.`;
}

function httpsUrlOrNull(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const u = new URL(raw.trim());
    // fetch() refuses URLs with embedded credentials, and they would be a secret in transit.
    if (u.protocol !== "https:" || !u.hostname || u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

// The account name is the one free-text value in a webhook: one line, bounded.
function cleanAccountName(v) {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 100);
  return s === "" ? null : s;
}

// Slack treats &, < and > as control characters (<!channel>, <@U123>, links).
function slackEscape(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function hostMatches(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

// ─── Settings ───────────────────────────────────────────────────────────────

function sanitizeThresholds(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_ALERT_SETTINGS.spendThresholds];
  const out = [];
  for (const v of raw) {
    const n = numOrNull(v);
    if (n == null || n < 1 || n > 500) continue;
    const pct = Math.round(n);
    if (!out.includes(pct)) out.push(pct);
    if (out.length === 6) break;
  }
  return out.sort((a, b) => a - b);
}

/**
 * Merges user settings over the defaults and sanitizes every field.
 * @param {Partial<AlertSettings>|null|undefined} raw
 * @returns {AlertSettings}
 */
export function normalizeAlertSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const d = DEFAULT_ALERT_SETTINGS;

  const low = numOrNull(src.lowBalanceUsd);
  const expiryDays = numOrNull(src.freeCreditExpiryDays);

  // 0 switches spike alerts off; anything under 1.5x is too twitchy to be useful.
  const spikeRaw = numOrNull(src.spikeMultiplier);
  let spikeMultiplier = d.spikeMultiplier;
  if (spikeRaw === 0) spikeMultiplier = 0;
  else if (spikeRaw != null && spikeRaw > 0) spikeMultiplier = Math.max(1.5, spikeRaw);

  const url = httpsUrlOrNull(src.webhookUrl);

  return {
    enabled: boolOr(src.enabled, d.enabled),
    spendThresholds: sanitizeThresholds(src.spendThresholds),
    lowBalanceUsd: low == null ? d.lowBalanceUsd : Math.max(0, low),
    outOfCredits: boolOr(src.outOfCredits, d.outOfCredits),
    overCap: boolOr(src.overCap, d.overCap),
    freeCreditExpiryDays:
      expiryDays == null ? d.freeCreditExpiryDays : Math.min(365, Math.max(0, expiryDays)),
    forecastCapWarning: boolOr(src.forecastCapWarning, d.forecastCapWarning),
    spikeMultiplier,
    webhookUrl: url ? url.href : "",
  };
}

// ─── Reading the state ──────────────────────────────────────────────────────

function readFacts(state, now) {
  const s = state && typeof state === "object" ? state : {};
  const credits = s.credits || {};
  const spend = s.spend || {};
  const ar = s.autoRecharge || {};

  const prepaid = numOrNull(credits.balanceUsd);
  const free = numOrNull(credits.freeBalanceUsd);
  // Same rule as the badge: without a prepaid figure the balance is unknown.
  const balance = prepaid == null ? null : roundMoney(prepaid + (free ?? 0));

  const used = numOrNull(spend.usedUsd);
  const limitRaw = numOrNull(spend.limitUsd);
  const limit = limitRaw != null && limitRaw > 0 ? limitRaw : null;
  let utilization = null;
  if (limit != null) {
    if (used != null) utilization = (used / limit) * 100;
    else utilization = numOrNull(spend.utilization);
  }

  const cycleEndRaw = numOrNull(s.billingCycleEnd);
  const cycleEnd = cycleEndRaw != null && cycleEndRaw > 0 ? cycleEndRaw : null;
  const arThreshold = numOrNull(ar.thresholdUsd);

  return {
    prepaid,
    free,
    balance,
    freeExpiresAt: numOrNull(credits.freeExpiresAt),
    used,
    limit,
    utilization,
    overCap:
      limit != null && (spend.overLimit === true || (used != null && used > limit + EPSILON)),
    cycleEnd,
    // "0" keeps keys well-formed when the cycle is unknown; any real cycle prunes them.
    cycleId: cycleEnd != null ? String(cycleEnd) : "0",
    autoRechargeOn: ar.enabled === true || ar.status === "on" || (arThreshold != null && arThreshold > 0),
    autoRechargeThreshold: arThreshold != null && arThreshold > 0 ? arThreshold : null,
    dailySpend: Array.isArray(s.dailySpend) ? s.dailySpend : null,
    today: utcDay(now),
  };
}

// ─── Fired-map pruning ──────────────────────────────────────────────────────

function pruneFired(fired, facts, settings, now) {
  const out = {};
  if (!fired || typeof fired !== "object") return out;

  for (const [key, value] of Object.entries(fired)) {
    if (!value || key === "__proto__") continue;
    const parts = key.split(":");
    const head = parts[0];

    if (CYCLE_HEADS.has(head)) {
      const keyCycle = Number(parts[1]);
      if (facts.cycleEnd != null && parts[1] === "0") {
        // Raised while the cycle end was unknown: assume it was this cycle, so
        // the alert is not repeated the moment the cycle end shows up.
        parts[1] = facts.cycleId;
        const moved = parts.join(":");
        if (!out[moved]) out[moved] = value;
        continue;
      }
      if (facts.cycleEnd != null && Number.isFinite(keyCycle) && keyCycle < facts.cycleEnd) continue;
    } else if (head === "spike") {
      if (facts.today && DATE_RE.test(parts[1] || "") && parts[1] < facts.today) continue;
    } else if (head === "freeexp") {
      const exp = Number(parts[1]);
      if (now != null && Number.isFinite(exp) && exp <= now) continue;
    } else if (key === "nocredits") {
      // Re-arm only once the balance has actually recovered.
      if (facts.balance != null && facts.balance > 0) continue;
    } else if (key === "lowbal") {
      if (facts.balance != null && facts.balance > settings.lowBalanceUsd) continue;
    }
    out[key] = value;
  }
  return out;
}

// With the cycle end missing from one refresh, keep using the cycle the fired
// keys already belong to (if it is still running) so nothing is raised twice.
function adoptCycleId(fired, now) {
  let best = 0;
  for (const key of Object.keys(fired)) {
    const parts = key.split(":");
    if (!CYCLE_HEADS.has(parts[0])) continue;
    const keyCycle = Number(parts[1]);
    if (!Number.isFinite(keyCycle) || keyCycle <= best) continue;
    if (now != null && keyCycle <= now) continue;
    best = keyCycle;
  }
  return String(best);
}

// ─── Spend cap changes ──────────────────────────────────────────────────────

// A raised cap makes earlier alerts out of date: drop the ones that no longer
// hold so they can be raised again. The spend at the last check counts as well
// as the spend now: if that was within the new cap or below a threshold of it,
// the raise did clear the alert, even if spend has since passed the new level.
// Only a raise does this, so a small downward correction to the spend figure
// never repeats an alert.
function rearmForRaisedCap(fired, facts) {
  const last = fired[`cap:${facts.cycleId}`];
  const known = numOrNull(last?.capUsd);
  if (known == null || facts.limit == null || facts.utilization == null) return;
  if (facts.limit <= known + CAP_CHANGE_USD) return;

  const lastUsed = numOrNull(last.usedUsd);
  const lowest = Math.min(facts.utilization, lastUsed == null ? Infinity : (lastUsed / facts.limit) * 100);
  const prefix = `spend:${facts.cycleId}:`;
  for (const key of Object.keys(fired)) {
    if (!key.startsWith(prefix)) continue;
    if (Number(key.slice(prefix.length)) > lowest + EPSILON) delete fired[key];
  }
  // Spend itself must have passed the new cap: the Console's over-limit flag
  // alone may be left over from the old one.
  const passedNewCap =
    lastUsed != null && lastUsed <= facts.limit + EPSILON && facts.used != null && facts.used > facts.limit + EPSILON;
  if (!facts.overCap || passedNewCap) delete fired[`overcap:${facts.cycleId}`];
  // The forecast alert named the old cap and the day it would be reached.
  delete fired[`forecast:${facts.cycleId}`];
}

// Runs after the rules. With the cap removed (or zero, which reads as no cap) or
// the spend unknown, the last figures are kept, so a later raise is still noticed.
function rememberCap(fired, facts) {
  const capKey = `cap:${facts.cycleId}`;
  const raised = Object.keys(fired).some((key) => {
    const parts = key.split(":");
    return CAP_ALERT_HEADS.includes(parts[0]) && parts[1] === facts.cycleId;
  });
  if (!raised) delete fired[capKey];
  else if (facts.limit != null && (facts.utilization != null || !fired[capKey])) {
    const usedUsd = facts.used ?? (facts.utilization != null ? (facts.utilization / 100) * facts.limit : null);
    fired[capKey] = { capUsd: facts.limit, usedUsd };
  }
}

// ─── Individual rules ───────────────────────────────────────────────────────

function spendAlerts(facts, settings, fired, mark, now) {
  const alerts = [];
  if (facts.limit == null || facts.utilization == null) return alerts;

  const left = daysLeftText(facts.cycleEnd, now);
  const figures =
    facts.used != null ? `${usd(facts.used)} of ${usd(facts.limit)} this cycle.` : "";

  let overCapRaised = false;
  const overKey = `overcap:${facts.cycleId}`;
  const prefix = `spend:${facts.cycleId}:`;

  // The highest level already announced this cycle. A lower threshold that
  // shows up later (settings edited mid-cycle) is marked but not announced.
  let announced = fired[overKey] ? 100 : 0;
  for (const k of Object.keys(fired)) {
    if (!k.startsWith(prefix)) continue;
    const t = Number(k.slice(prefix.length));
    if (Number.isFinite(t) && t > announced) announced = t;
  }
  if (settings.overCap && facts.overCap && !fired[overKey]) {
    mark(overKey);
    overCapRaised = true;
    alerts.push({
      key: overKey,
      kind: "over_cap",
      severity: "critical",
      title: "X API: over spend cap",
      message: [figures, "Requests are blocked until the next cycle.", left]
        .filter(Boolean)
        .join(" "),
    });
  }

  const crossed = settings.spendThresholds.filter(
    (t) => facts.utilization + EPSILON >= t && !fired[`${prefix}${t}`]
  );
  for (const t of crossed) mark(`${prefix}${t}`);

  // Over cap already says it all; a threshold alert alongside it is noise.
  const top = crossed[crossed.length - 1];
  if (crossed.length > 0 && !overCapRaised && top > announced) {
    alerts.push({
      key: `${prefix}${top}`,
      kind: "spend_threshold",
      severity: top >= 100 ? "critical" : top >= 80 ? "warning" : "info",
      title: `X API: ${top}% of spend cap used`,
      message: [figures, left].filter(Boolean).join(" "),
    });
  }
  return alerts;
}

function balanceAlerts(facts, settings, fired, mark) {
  const alerts = [];
  if (facts.balance == null) return alerts;

  if (facts.balance <= 0) {
    if (settings.outOfCredits && !fired.nocredits) {
      mark("nocredits");
      alerts.push({
        key: "nocredits",
        kind: "out_of_credits",
        severity: "critical",
        title: "X API: out of credits",
        message: `Balance is ${usd(facts.balance)}. API requests are blocked until you add credits.`,
      });
    }
    return alerts;
  }

  if (settings.lowBalanceUsd > 0 && facts.balance <= settings.lowBalanceUsd && !fired.lowbal) {
    mark("lowbal");
    let message = `${usd(facts.balance)} left, at or below your ${usd(settings.lowBalanceUsd)} alert level.`;
    if (facts.autoRechargeOn) {
      message +=
        facts.autoRechargeThreshold != null
          ? ` Auto-recharge is on at ${usd(facts.autoRechargeThreshold)}, so a top-up should follow.`
          : " Auto-recharge is on, so a top-up should follow.";
    }
    alerts.push({
      key: "lowbal",
      kind: "low_balance",
      severity: "warning",
      title: "X API: low credit balance",
      message,
    });
  }
  return alerts;
}

function freeExpiryAlerts(facts, settings, fired, mark, now) {
  if (now == null || !(settings.freeCreditExpiryDays > 0)) return [];
  if (!(facts.free > 0) || facts.freeExpiresAt == null) return [];
  const remaining = facts.freeExpiresAt - now;
  if (remaining <= 0 || remaining > settings.freeCreditExpiryDays * DAY_MS) return [];

  const key = `freeexp:${facts.freeExpiresAt}`;
  if (fired[key]) return [];
  mark(key);

  const days = Math.ceil(remaining / DAY_MS);
  const when = remaining < DAY_MS ? "in less than a day" : days === 1 ? "in 1 day" : `in ${days} days`;
  return [
    {
      key,
      kind: "free_credit_expiry",
      severity: "info",
      title: "X API: free credits expiring soon",
      message: `${usd(facts.free)} in free credits expires ${when}, on ${utcDay(facts.freeExpiresAt)}.`,
    },
  ];
}

function forecastAlerts(facts, settings, fired, mark, forecast) {
  if (!settings.forecastCapWarning || !forecast || typeof forecast !== "object") return [];
  if (forecast.willHitCap !== true || forecast.confidence !== "ok") return [];
  // Spend has stopped, so the pace is history. Leave the key unused for a real overrun.
  if (forecast.stalled === true) return [];
  if (facts.limit == null) return [];
  // Once the cap is reached the projection is old news.
  if (facts.overCap || (facts.utilization != null && facts.utilization + EPSILON >= 100)) return [];
  if (fired[`overcap:${facts.cycleId}`]) return [];
  const prefix = `spend:${facts.cycleId}:`;
  for (const k of Object.keys(fired)) {
    if (k.startsWith(prefix) && Number(k.slice(prefix.length)) >= 100) return [];
  }

  const key = `forecast:${facts.cycleId}`;
  if (fired[key]) return [];
  mark(key);

  const projected = numOrNull(forecast.projectedCycleSpendUsd);
  // "YYYY-MM-DD", a full ISO timestamp, or epoch ms.
  const rawHit = forecast.capHitDate;
  const hitDate =
    typeof rawHit === "string" && DATE_RE.test(rawHit.slice(0, 10))
      ? rawHit.slice(0, 10)
      : utcDay(numOrNull(rawHit) ?? NaN);
  const cap = usd(facts.limit);
  let message =
    projected != null
      ? `On pace for ${usd(projected)} against a ${cap} cap.`
      : `On pace to reach the ${cap} cap before the cycle ends.`;
  if (hitDate) message += ` Expected to reach it on ${hitDate}.`;

  return [
    {
      key,
      kind: "forecast_cap",
      severity: "warning",
      title: "X API: on pace to hit spend cap",
      message,
    },
  ];
}

function spikeAlerts(facts, settings, fired, mark) {
  if (!(settings.spikeMultiplier > 0) || !facts.dailySpend || !facts.today) return [];

  let todayUsd = null;
  let priorSum = 0;
  // Rows for the same day are summed, so a repeated date is still one day.
  const priorDates = new Set();
  for (const entry of facts.dailySpend) {
    const date = entry?.date;
    const value = numOrNull(entry?.usd);
    if (typeof date !== "string" || !DATE_RE.test(date) || value == null || value < 0) continue;
    if (date === facts.today) todayUsd = (todayUsd ?? 0) + value;
    else if (date < facts.today) {
      priorSum += value;
      priorDates.add(date);
    }
  }
  const priorDays = priorDates.size;
  if (todayUsd == null || priorDays < MIN_SPIKE_BASELINE_DAYS) return [];

  const average = priorSum / priorDays;
  if (!(todayUsd > 1) || !(todayUsd > average * settings.spikeMultiplier)) return [];

  const key = `spike:${facts.today}`;
  if (fired[key]) return [];
  mark(key);

  // Under half a cent the average prints as $0.00 and a ratio means nothing.
  const ratio = average >= 0.005 ? `${(todayUsd / average).toFixed(1)}x the` : "against a";
  return [
    {
      key,
      kind: "spend_spike",
      severity: "warning",
      title: "X API: spend spike today",
      message: `${usd(todayUsd)} so far today, ${ratio} ${usd(average)} daily average.`,
    },
  ];
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Decides which alerts to raise for the latest state, de-duplicated against
 * the fired map. Never mutates its inputs.
 *
 * @param {Object} input
 * @param {?UsageState} [input.prev]     Previous state; null on the first run. De-duplication
 *                                       relies on "fired" alone, so this is informational.
 * @param {?UsageState} input.next       Latest state.
 * @param {?ForecastInput} [input.forecast]
 * @param {?Partial<AlertSettings>} [input.settings]  Normalized internally.
 * @param {?FiredMap} [input.fired]      Keys already raised (persist the returned map).
 * @param {number} input.now             Epoch ms.
 * @returns {{ alerts: Alert[], fired: FiredMap }}
 */
export function evaluateAlerts(input = {}) {
  // Destructured here, not in the signature, so a null argument cannot throw.
  const { next = null, forecast = null, settings = null, fired = null, now } =
    input && typeof input === "object" ? input : {};
  const cfg = normalizeAlertSettings(settings);
  const clock = typeof now === "number" && Number.isFinite(now) ? now : null;
  const facts = readFacts(next, clock);
  const nextFired = pruneFired(fired, facts, cfg, clock);

  if (facts.cycleEnd == null) facts.cycleId = adoptCycleId(nextFired, clock);

  rearmForRaisedCap(nextFired, facts);

  if (!cfg.enabled) {
    rememberCap(nextFired, facts);
    return { alerts: [], fired: nextFired };
  }

  const mark = (key) => {
    nextFired[key] = clock ?? true;
  };

  const alerts = [
    ...balanceAlerts(facts, cfg, nextFired, mark),
    ...spendAlerts(facts, cfg, nextFired, mark, clock),
    ...forecastAlerts(facts, cfg, nextFired, mark, forecast),
    ...spikeAlerts(facts, cfg, nextFired, mark),
    ...freeExpiryAlerts(facts, cfg, nextFired, mark, clock),
  ];
  rememberCap(nextFired, facts);
  // Stable sort: most urgent first, rule order within a severity.
  alerts.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  return { alerts, fired: nextFired };
}

/**
 * Builds the fetch() arguments for delivering one alert to a webhook.
 * Slack and Discord get their native shapes; anything else gets generic JSON.
 *
 * @param {string} url
 * @param {Alert} alert
 * @param {{ accountName?: ?string }} [options]
 * @returns {?{ url: string, init: { method: "POST", headers: Object<string, string>, body: string, credentials: "omit" } }}
 *          null when the URL is not https or the alert is missing.
 */
export function buildWebhookRequest(url, alert, options = {}) {
  const target = httpsUrlOrNull(url);
  if (!target || !alert || typeof alert !== "object") return null;

  const title = String(alert.title ?? "");
  const message = String(alert.message ?? "");
  const account = cleanAccountName(options?.accountName);
  // "hooks.slack.com." (fully qualified) is the same host.
  const host = target.hostname.toLowerCase().replace(/\.$/, "");

  let body;
  if (hostMatches(host, "hooks.slack.com")) {
    const text = [`*${slackEscape(title)}*`, slackEscape(message), account && `Account: ${slackEscape(account)}`]
      .filter(Boolean)
      .join("\n");
    body = { text };
  } else if (hostMatches(host, "discord.com") || hostMatches(host, "discordapp.com")) {
    // A zero-width space keeps an account called "@everyone" from pinging the channel.
    const safe = account && account.replace(/@/g, "@​");
    const content = [`**${title}**`, message, safe && `Account: ${safe}`].filter(Boolean).join("\n");
    // Discord rejects content over 2000 characters.
    body = { content: content.slice(0, 2000) };
  } else {
    body = {
      source: "x-api-usage-tracker",
      kind: alert.kind ?? null,
      severity: alert.severity ?? null,
      title,
      message,
      account,
    };
  }

  return {
    url: target.href,
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      // The webhook must never see the user's X session.
      credentials: "omit",
    },
  };
}

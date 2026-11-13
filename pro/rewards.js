// pro/rewards.js — xAI credit rewards tracker plus the money/date formatting
// helpers shared by the Pro UI.
//
// Pure module: no chrome.*, no DOM, no network, no clock. Callers pass every
// date in; nothing here reads the current time.

/**
 * @typedef {Object} RewardTier
 * @property {number} minUsd  Cumulative cycle amount at which this rate starts.
 * @property {number} pct     Reward rate as a whole percent (10 means 10%).
 */

/**
 * @typedef {Object} XaiRewardsResult
 * @property {number} amountUsd        The cumulative amount used (0 when the input was invalid).
 *                                     Extra to the spec; describeXaiRewards works without it.
 * @property {number} tierPct          Rate currently applied, whole percent.
 * @property {number} earnedUsd        Total reward owed at this cumulative amount.
 * @property {RewardTier|null} nextTier  Next tier up, or null at the top tier.
 * @property {number} toNextUsd        Dollars still needed to reach nextTier, rounded up to the
 *                                     cent and never below 0.01 (0 at the top tier).
 * @property {number} earnedAtNextUsd  Total reward on reaching nextTier exactly
 *                                     (equals earnedUsd at the top tier).
 */

// From docs.x.com/x-api/getting-started/pricing. The published bands are
// "$0 – $199", "$200 – $499", "$500 – $999", "$1,000+", so each rate starts
// at the round figure and $199.99 still earns nothing.
/** @type {ReadonlyArray<Readonly<RewardTier>>} */
export const XAI_REWARD_TIERS = Object.freeze([
  Object.freeze({ minUsd: 0, pct: 0 }),
  Object.freeze({ minUsd: 200, pct: 10 }),
  Object.freeze({ minUsd: 500, pct: 15 }),
  Object.freeze({ minUsd: 1000, pct: 20 }),
]);

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

const DAY_MS = 86400000;

// Largest magnitude Date accepts, in ms either side of the epoch.
const MAX_DATE_MS = 8.64e15;

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// Above this a double cannot hold cents anyway, and n * 100 would lose
// precision or overflow, so such values pass through unrounded.
const MAX_CENT_PRECISE = 1e13;

// n in cents with float noise absorbed: 1.005 * 100 is 100.49999999999999,
// which would otherwise round the half cent the wrong way.
function cleanCents(n) {
  return Number((n * 100).toFixed(6));
}

function roundCents(n) {
  if (Math.abs(n) >= MAX_CENT_PRECISE) return n;
  return Math.round(cleanCents(n)) / 100;
}

// Round up, so a remaining gap never displays as less than it is
// (200 - 161.8 is 38.19999999999999).
function ceilCents(n) {
  return Math.ceil(cleanCents(n)) / 100;
}

function tierCopy(tier) {
  return { minUsd: tier.minUsd, pct: tier.pct };
}

/**
 * Reward position for a cumulative billing-cycle amount.
 *
 * The rate of the tier reached applies to the entire cumulative amount, not
 * just the part above the threshold. X pays each purchase the difference
 * between that total and what it already credited, so the total owed depends
 * only on the cumulative amount and never on how purchases were split.
 *
 * @param {number} cycleAmountUsd  Cumulative dollars this billing cycle.
 * @returns {XaiRewardsResult}
 */
export function xaiRewards(cycleAmountUsd) {
  const amountUsd = isNum(cycleAmountUsd) && cycleAmountUsd > 0 ? cycleAmountUsd : 0;

  let index = 0;
  for (let i = 0; i < XAI_REWARD_TIERS.length; i++) {
    if (amountUsd >= XAI_REWARD_TIERS[i].minUsd) index = i;
  }
  const tier = XAI_REWARD_TIERS[index];
  const next = XAI_REWARD_TIERS[index + 1] || null;
  // Divide first: amount * pct overflows to Infinity near Number.MAX_VALUE.
  const earnedUsd = roundCents((amountUsd / 100) * tier.pct);

  return {
    amountUsd,
    tierPct: tier.pct,
    earnedUsd,
    nextTier: next ? tierCopy(next) : null,
    // Floor of a cent: below the threshold by a hair is still below it.
    toNextUsd: next ? Math.max(0.01, ceilCents(next.minUsd - amountUsd)) : 0,
    earnedAtNextUsd: next ? roundCents((next.minUsd * next.pct) / 100) : earnedUsd,
  };
}

/**
 * One short line describing a rewards result, or "" when there is nothing to
 * say (zero or invalid amount, or a malformed result).
 *
 * @param {XaiRewardsResult|null|undefined} result
 * @returns {string}
 */
export function describeXaiRewards(result) {
  if (!result || typeof result !== "object") return "";
  if (!isNum(result.tierPct) || result.tierPct < 0) return "";

  if (result.tierPct > 0) {
    if (!isNum(result.earnedUsd) || result.earnedUsd <= 0) return "";
    return `Earning ${result.tierPct}% back in xAI credits: ${formatUsd(result.earnedUsd)} so far`;
  }

  const next = result.nextTier;
  if (!next || typeof next !== "object" || !isNum(next.pct) || next.pct <= 0) return "";
  if (!isNum(result.toNextUsd) || result.toNextUsd <= 0) return "";
  // amountUsd is not in the specified result shape, so a result built without
  // it still works: a zero amount is one with the whole threshold left to go.
  const isZero = result.amountUsd === undefined
    ? isNum(next.minUsd) && result.toNextUsd >= next.minUsd
    : !isNum(result.amountUsd) || result.amountUsd <= 0;
  if (isZero) return "";
  const atNext = isNum(result.earnedAtNextUsd) && result.earnedAtNextUsd > 0
    ? ` (${formatUsd(result.earnedAtNextUsd)})`
    : "";
  return `Spend ${formatUsd(result.toNextUsd)} more this cycle to earn ${next.pct}% back in xAI credits${atNext}`;
}

/**
 * Dollars for display: "$12.34", "-$2.50", "<$0.01" for positive values under
 * a cent, "—" for anything that is not a finite number.
 *
 * @param {number|null|undefined} n
 * @param {{ signed?: boolean }|null} [options]  signed adds "+" to positive amounts.
 * @returns {string}
 */
export function formatUsd(n, options) {
  // Not destructured in the parameter list: a null options would throw there.
  const signed = options != null && Boolean(options.signed);
  if (!isNum(n)) return "—";
  if (n > 0 && n < 0.01) return "<$0.01";
  const abs = roundCents(Math.abs(n)).toFixed(2);
  // A negative that rounds away (-0.001) must not print as "-$0.00".
  if (Number(abs) === 0) return "$0.00";
  if (n < 0) return `-$${abs}`;
  return `${signed ? "+" : ""}$${abs}`;
}

// "YYYY-MM-DD" → epoch ms at midnight UTC, or null when it is not a real
// calendar day (rejects 2026-02-30 and 2027-02-29 rather than rolling over).
function dayToMs(day) {
  if (typeof day !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 100) return null; // Date.UTC remaps two-digit years to 19xx
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d
  ) {
    return null;
  }
  return ms;
}

/**
 * "Nov 17" in UTC. Accepts a "YYYY-MM-DD" day, epoch ms as a number, or epoch
 * ms as a digit string (the usage endpoint's timestamp format). "" when invalid.
 *
 * @param {string|number|null|undefined} dateOrMs
 * @returns {string}
 */
export function formatShortDate(dateOrMs) {
  let ms = null;
  if (typeof dateOrMs === "number") {
    ms = dateOrMs;
  } else if (typeof dateOrMs === "string") {
    const s = dateOrMs.trim();
    ms = /^\d{9,}$/.test(s) ? Number(s) : dayToMs(s);
  }
  if (!isNum(ms) || Math.abs(ms) > MAX_DATE_MS) return "";
  const date = new Date(ms);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

/**
 * Whole UTC days from fromDate to toDate. Negative when toDate is earlier.
 * null when either date is missing or not a real "YYYY-MM-DD" day.
 *
 * @param {string} fromDate  "YYYY-MM-DD"
 * @param {string} toDate    "YYYY-MM-DD"
 * @returns {number|null}
 */
export function daysBetween(fromDate, toDate) {
  const from = dayToMs(fromDate);
  const to = dayToMs(toDate);
  if (from == null || to == null) return null;
  return Math.round((to - from) / DAY_MS);
}

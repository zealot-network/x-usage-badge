// pro/format.js — money and date formatting shared by the Pro UI.
//
// Pure module: no chrome.*, no DOM, no network, no clock.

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

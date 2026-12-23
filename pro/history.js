// pro/history.js — long-running local daily history.
//
// The Console only returns the current billing cycle (spend) and the last
// 30 days (usage), so anything older has to be kept locally. This module is
// pure: no chrome.*, no DOM, no network, no clock. The caller passes "today".

/**
 * @typedef {Object} SpendPayload  Raw /spend response.
 * @property {string} [fromDate]
 * @property {string} [toDate]
 * @property {string|number} [totalSpend]  milli-dollars
 * @property {{ date: string, value: string|number }[]} [dailySpend]  value in milli-dollars
 *
 * @typedef {Object} EventUsagePayload  Raw /usage?interval=30days&groupBy=eventType response.
 * @property {Object<string, { groups?: Object<string, { usage?: string|number,
 *   usageDataPoints?: { timestamp: string|number, value: string|number }[] }> }>} [usage]
 *   keyed by product id; "_total" entries are ignored
 *
 * @typedef {Object} Snapshot
 * @property {string|null} today  "YYYY-MM-DD" (UTC), null when the caller passed none
 * @property {number|null} balanceUsd
 * @property {{ date: string, usd: number }[]} dailySpend  ascending by date
 * @property {Object<string, { date: string, count: number }[]>} dailyEvents  ascending by date
 *
 * @typedef {Object} HistoryDay
 * @property {number|null} spendUsd
 * @property {Object<string, number>} byEvent
 * @property {number|null} balanceUsd  last balance seen that day
 *
 * @typedef {Object} History
 * @property {number} version
 * @property {Object<string, HistoryDay>} days  keyed by "YYYY-MM-DD"
 *
 * @typedef {Object} HistoryRow
 * @property {string} date
 * @property {number|null} spendUsd  null when no spend was ever recorded for the day
 * @property {number} posts
 * @property {number} users
 * @property {number} totalEvents
 * @property {number|null} balanceUsd
 * @property {Object<string, number>} byEvent
 *
 * @typedef {Object} HistorySummary
 * @property {number} days  days in the window that have a history entry
 * @property {number} windowDays  requested window length
 * @property {number} spendUsd
 * @property {number} posts
 * @property {number} users
 * @property {number} totalEvents
 * @property {number} avgDailySpendUsd  spendUsd / days that have a spend value
 * @property {string|null} firstDate  earliest entry in the window
 * @property {string|null} lastDate  latest entry in the window
 */

export const HISTORY_VERSION = 1;

const DAY_MS = 86400000;
const DEFAULT_MAX_DAYS = 730;
const DEFAULT_SUMMARY_DAYS = 30;
// 9999-12-31T23:59:59.999Z. Past it toISOString() switches to a signed
// six-digit year, which is no longer a "YYYY-MM-DD" key.
const MAX_DATE_MS = 253402300799999;
// 0000-01-01T00:00:00Z, the earliest day "YYYY-MM-DD" can express.
const MIN_DATE_MS = -62167219200000;
// Decimal only: Number() would also read "0x1F" and "0b11" as numbers.
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

// ─── Helpers ────────────────────────────────────────────────────────────────

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function numOrNull(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && DECIMAL.test(v.trim())) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function dateToMs(date) {
  return Date.parse(`${date}T00:00:00Z`);
}

function msToDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function isDate(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const ms = dateToMs(v);
  // Round trip rejects impossible days such as 2026-02-31.
  return Number.isFinite(ms) && msToDate(ms) === v;
}

// Null when the result falls outside the years a "YYYY-MM-DD" key can hold,
// so a huge day count can never reach toISOString() and throw.
function addDays(date, n) {
  const ms = dateToMs(date) + n * DAY_MS;
  return ms >= MIN_DATE_MS && ms <= MAX_DATE_MS ? msToDate(ms) : null;
}

// Destructuring null throws, and callers do pass null for "no options".
function opts(v) {
  return isObject(v) ? v : {};
}

function timestampToDate(v) {
  const n = numOrNull(v);
  if (n == null || n < 0) return null;
  // Same seconds-vs-ms heuristic as toEpoch() in background.js.
  const ms = n < 1e12 ? n * 1000 : n;
  if (ms > MAX_DATE_MS) return null;
  return msToDate(ms);
}

// Sums of milli-dollar values pick up binary float noise (0.1 + 0.2).
function roundUsd(n) {
  return Math.round(n * 1e6) / 1e6;
}

// A key named "__proto__" would rewrite the prototype instead of adding a field.
function isSafeKey(key) {
  return typeof key === "string" && key !== "" && key !== "__proto__";
}

function emptyDay() {
  return { spendUsd: null, byEvent: {}, balanceUsd: null };
}

function cleanDay(raw) {
  const day = emptyDay();
  if (!isObject(raw)) return day;
  day.spendUsd = numOrNull(raw.spendUsd);
  day.balanceUsd = numOrNull(raw.balanceUsd);
  if (isObject(raw.byEvent)) {
    for (const key of Object.keys(raw.byEvent)) {
      const n = numOrNull(raw.byEvent[key]);
      if (isSafeKey(key) && n != null) day.byEvent[key] = n;
    }
  }
  return day;
}

// Deep, validated copy of history.days. Malformed input or a version newer
// than this code understands yields an empty map.
function cleanDays(history) {
  const days = {};
  if (!isObject(history) || !isObject(history.days)) return days;
  const version = numOrNull(history.version);
  if (version != null && version > HISTORY_VERSION) return days;
  for (const date of Object.keys(history.days)) {
    if (isDate(date)) days[date] = cleanDay(history.days[date]);
  }
  return days;
}

// Dates and event keys in sorted order, so the same data always serializes
// to the same JSON whatever order the merges happened in.
function sortedDays(days) {
  const out = {};
  for (const date of Object.keys(days).sort()) {
    const day = days[date];
    const byEvent = {};
    for (const key of Object.keys(day.byEvent).sort()) byEvent[key] = day.byEvent[key];
    out[date] = { spendUsd: day.spendUsd, byEvent, balanceUsd: day.balanceUsd };
  }
  return out;
}

// ─── History ────────────────────────────────────────────────────────────────

/** @returns {History} */
export function emptyHistory() {
  return { version: HISTORY_VERSION, days: {} };
}

/**
 * Convert raw Console payloads into a normalized snapshot.
 * @param {{ spend?: SpendPayload|null, eventUsage?: EventUsagePayload|null,
 *   balanceUsd?: number|null, today?: string }} [input]
 * @returns {Snapshot}
 */
export function buildSnapshot(input) {
  const { spend, eventUsage, balanceUsd, today } = opts(input);
  const spendByDate = {};
  const rawSpend = Array.isArray(spend?.dailySpend) ? spend.dailySpend : [];
  for (const entry of rawSpend) {
    const usd = numOrNull(entry?.value);
    // An unreadable value is skipped, not zeroed, so a stored value survives.
    if (!isDate(entry?.date) || usd == null) continue;
    spendByDate[entry.date] = usd / 1000;
  }
  const dailySpend = Object.keys(spendByDate)
    .sort()
    .map((date) => ({ date, usd: spendByDate[date] }));

  // No prototype: an event key such as "constructor" must not resolve to an
  // inherited member and have counts written onto it.
  const countsByEvent = Object.create(null);
  const products = isObject(eventUsage?.usage) ? eventUsage.usage : {};
  for (const productId of Object.keys(products)) {
    if (productId === "_total") continue;
    const groups = isObject(products[productId]?.groups) ? products[productId].groups : {};
    for (const key of Object.keys(groups)) {
      if (key === "_total" || !isSafeKey(key)) continue;
      const points = Array.isArray(groups[key]?.usageDataPoints)
        ? groups[key].usageDataPoints
        : [];
      for (const point of points) {
        const date = timestampToDate(point?.timestamp);
        const count = numOrNull(point?.value);
        if (date == null || count == null) continue;
        const byDate = (countsByEvent[key] ||= Object.create(null));
        byDate[date] = (byDate[date] || 0) + count;
      }
    }
  }
  const dailyEvents = {};
  for (const key of Object.keys(countsByEvent).sort()) {
    dailyEvents[key] = Object.keys(countsByEvent[key])
      .sort()
      .map((date) => ({ date, count: countsByEvent[key][date] }));
  }

  return {
    today: isDate(today) ? today : null,
    balanceUsd: typeof balanceUsd === "number" && Number.isFinite(balanceUsd) ? balanceUsd : null,
    dailySpend,
    dailyEvents,
  };
}

/**
 * Fold a snapshot into the history. Returns a new object; the input is untouched.
 * @param {History|null|undefined} history
 * @param {Snapshot|null|undefined} snapshot
 * @param {{ maxDays?: number }} [options]  days of history to keep before snapshot.today
 *   (default 730; the day exactly maxDays back is kept; Infinity keeps everything)
 * @returns {History}
 */
export function mergeHistory(history, snapshot, options) {
  const { maxDays = DEFAULT_MAX_DAYS } = opts(options);
  const days = cleanDays(history);
  const snap = isObject(snapshot) ? snapshot : {};
  const dayFor = (date) => (days[date] ||= emptyDay());

  for (const entry of Array.isArray(snap.dailySpend) ? snap.dailySpend : []) {
    const usd = numOrNull(entry?.usd);
    if (isDate(entry?.date) && usd != null) dayFor(entry.date).spendUsd = usd;
  }

  const events = isObject(snap.dailyEvents) ? snap.dailyEvents : {};
  for (const key of Object.keys(events)) {
    if (!isSafeKey(key) || !Array.isArray(events[key])) continue;
    for (const entry of events[key]) {
      const count = numOrNull(entry?.count);
      if (isDate(entry?.date) && count != null) dayFor(entry.date).byEvent[key] = count;
    }
  }

  if (isDate(snap.today)) {
    const balance = numOrNull(snap.balanceUsd);
    if (balance != null) dayFor(snap.today).balanceUsd = balance;

    // Without a trustworthy "today" there is no anchor, so nothing is pruned.
    const n = maxDays === Infinity ? Infinity : numOrNull(maxDays);
    const keep = n != null && n >= 0 ? Math.floor(n) : DEFAULT_MAX_DAYS;
    // Compared as epoch ms so a cutoff before year 0 needs no date string.
    const cutoffMs = dateToMs(snap.today) - keep * DAY_MS;
    for (const date of Object.keys(days)) {
      if (dateToMs(date) < cutoffMs) delete days[date];
    }
  }

  return { version: HISTORY_VERSION, days: sortedDays(days) };
}

/**
 * Flatten the history into rows, ascending by date.
 * @param {History|null|undefined} history
 * @param {{ from?: string, to?: string }} [bounds]  inclusive; an invalid bound is ignored
 * @returns {HistoryRow[]}
 */
export function historyRows(history, bounds) {
  const { from, to } = opts(bounds);
  const days = cleanDays(history);
  const lo = isDate(from) ? from : null;
  const hi = isDate(to) ? to : null;
  const rows = [];
  for (const date of Object.keys(days).sort()) {
    if ((lo && date < lo) || (hi && date > hi)) continue;
    const day = days[date];
    let totalEvents = 0;
    for (const key of Object.keys(day.byEvent)) totalEvents += day.byEvent[key];
    rows.push({
      date,
      spendUsd: day.spendUsd,
      posts: day.byEvent.Post ?? 0,
      users: day.byEvent.User ?? 0,
      totalEvents,
      balanceUsd: day.balanceUsd,
      byEvent: day.byEvent,
    });
  }
  return rows;
}

/**
 * One row for every calendar day of the trailing window ending on `today`,
 * ascending. A day with no entry has spendUsd null, so a chart shows the gap
 * instead of closing it with older days.
 * @param {History|null|undefined} history
 * @param {{ today?: string, days?: number }} [options]  days defaults to 30
 * @returns {HistoryRow[]}
 */
export function calendarRows(history, options) {
  const { today, days = DEFAULT_SUMMARY_DAYS } = opts(options);
  const n = numOrNull(days);
  if (!isDate(today) || n == null || n < 1) return [];
  const from = addDays(today, -(Math.floor(n) - 1));
  if (from == null) return [];
  const byDate = new Map(historyRows(history, { from, to: today }).map((r) => [r.date, r]));
  const rows = [];
  for (let date = from; date != null && date <= today; date = addDays(date, 1)) {
    rows.push(
      byDate.get(date) ?? { date, spendUsd: null, posts: 0, users: 0, totalEvents: 0, balanceUsd: null, byEvent: {} }
    );
  }
  return rows;
}

/**
 * Totals over the trailing window of `days` calendar days ending on `today`.
 * @param {History|null|undefined} history
 * @param {{ today?: string, days?: number }} [options]  days defaults to 30;
 *   Infinity means everything up to and including today
 * @returns {HistorySummary}
 */
export function summarizeHistory(history, options) {
  const { today, days = DEFAULT_SUMMARY_DAYS } = opts(options);
  const n = days === Infinity ? Infinity : numOrNull(days);
  const windowDays = n != null && n >= 1 ? Math.floor(n) : 0;
  const summary = {
    days: 0,
    windowDays,
    spendUsd: 0,
    posts: 0,
    users: 0,
    totalEvents: 0,
    avgDailySpendUsd: 0,
    firstDate: null,
    lastDate: null,
  };
  if (!isDate(today) || windowDays === 0) return summary;

  // A window reaching back past year 0 has no lower bound.
  const from = windowDays === Infinity ? null : addDays(today, -(windowDays - 1));
  const rows = historyRows(history, { from, to: today });
  let spendDays = 0;
  for (const row of rows) {
    if (row.spendUsd != null) {
      summary.spendUsd += row.spendUsd;
      spendDays += 1;
    }
    summary.posts += row.posts;
    summary.users += row.users;
    summary.totalEvents += row.totalEvents;
  }
  summary.days = rows.length;
  summary.spendUsd = roundUsd(summary.spendUsd);
  // Averaged over days that have spend data, so a short history is not
  // diluted by the empty part of a longer window.
  summary.avgDailySpendUsd = spendDays > 0 ? roundUsd(summary.spendUsd / spendDays) : 0;
  if (rows.length > 0) {
    summary.firstDate = rows[0].date;
    summary.lastDate = rows[rows.length - 1].date;
  }
  return summary;
}

// ─── CSV ────────────────────────────────────────────────────────────────────

const CSV_BASE_COLUMNS = ["date", "spend_usd", "posts", "users", "total_events", "balance_usd"];
const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function csvCell(value) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value))) return "";
  let text = String(value);
  // Spreadsheets run cells that start with these as formulas. Negative
  // numbers are left alone so they stay numeric.
  if (/^[=+\-@\t\r]/.test(text) && !PLAIN_NUMBER.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

function csvNumber(value, decimals) {
  const n = numOrNull(value);
  if (n == null) return null;
  if (decimals == null) return String(roundUsd(n));
  // toFixed() alone rounds the binary value, so 1.0005 would print as 1.000.
  // Shifting the shortest decimal form rounds half away from zero instead.
  const shifted = Math.round(Number(`${Math.abs(n)}e${decimals}`));
  const rounded = Number.isFinite(shifted) ? Math.sign(n) * Number(`${shifted}e-${decimals}`) : n;
  const text = rounded.toFixed(decimals);
  // A tiny negative rounds to "-0.000"; write it as plain zero.
  return Number(text) === 0 ? text.replace("-", "") : text;
}

/**
 * Render rows from historyRows() as CSV (RFC 4180, CRLF, trailing line break).
 * @param {HistoryRow[]|null|undefined} rows
 * @returns {string}
 */
export function toCsv(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(isObject);

  const keySet = new Set();
  for (const row of list) {
    if (!isObject(row.byEvent)) continue;
    for (const key of Object.keys(row.byEvent)) keySet.add(key);
  }
  const eventKeys = [...keySet].sort();

  const lines = [[...CSV_BASE_COLUMNS, ...eventKeys]];
  for (const row of list) {
    const byEvent = isObject(row.byEvent) ? row.byEvent : {};
    lines.push([
      row.date,
      csvNumber(row.spendUsd, 3),
      csvNumber(row.posts),
      csvNumber(row.users),
      csvNumber(row.totalEvents),
      csvNumber(row.balanceUsd),
      ...eventKeys.map((key) => (Object.hasOwn(byEvent, key) ? csvNumber(byEvent[key]) : null)),
    ]);
  }
  return lines.map((cells) => `${cells.map(csvCell).join(",")}\r\n`).join("");
}

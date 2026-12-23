// pro/chart.js — Pro spend chart, rendered as SVG markup strings.
// Pure: no DOM, no chrome.*, no clock. The caller passes "today" and injects
// the returned string with innerHTML. All colors come from the popup's CSS
// variables so the chart follows the popup theme.

/**
 * @typedef {Object} SpendRow
 * @property {string} date      UTC calendar day, "YYYY-MM-DD".
 * @property {number|null} spendUsd  Dollars spent that day; null/NaN = no data.
 */

/**
 * @typedef {Object} SpendChartOptions
 * @property {number} [width=268]   SVG width in px.
 * @property {number} [height=96]   SVG height in px.
 * @property {number|null} [capUsd=null]  Billing-cycle spend cap in dollars.
 *   Drawn as a reference line only when it falls inside the y range (a single
 *   day reaching the cap); it never stretches the axis.
 * @property {string|number|null} [cycleStart=null]  First day of the current
 *   billing cycle, "YYYY-MM-DD" or epoch ms (number or numeric string, as the
 *   API sends it). Marked before the first visible day on or after it.
 * @property {string|number|null} [today=null]  Today as "YYYY-MM-DD" (UTC),
 *   or epoch ms. That bar is drawn lighter because the day is still partial.
 * @property {number} [maxBars=30]  Only the last maxBars rows are drawn.
 * @property {string} [emptyText="No spend history yet"]  Shown instead of a
 *   chart when no row has a spend figure.
 */

/**
 * @typedef {Object} SparklineOptions
 * @property {number} [width=80]
 * @property {number} [height=20]
 */

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

const DAY_MS = 86400000;
const AXIS_STEPS = [1, 2, 2.5, 5, 10];
const MIN_HEIGHT = 34;

const TEXT_STYLE =
  "font-family:var(--font-mono);font-size:9px;letter-spacing:0.02em;fill:var(--text-muted)";

// String() throws on objects with a broken toString; a bad row must not take
// the whole chart down.
function safeString(v) {
  if (v == null) return "";
  try {
    return String(v);
  } catch {
    return "";
  }
}

function escapeText(v) {
  return safeString(v)
    // Control characters are not legal in XML and never belong in a label.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function finiteOrNull(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function positiveOr(v, fallback) {
  const n = finiteOrNull(v);
  return n != null && n > 0 ? n : fallback;
}

// Coordinates: two decimals is plenty and keeps the markup short.
function px(n) {
  return String(Math.round(n * 100) / 100);
}

function parseDay(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(safeString(date));
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year: Number(m[1]), month, day };
}

// Unparseable dates fall back to the raw string; callers escape it.
function shortDate(date) {
  const d = parseDay(date);
  return d ? `${MONTHS[d.month - 1]} ${d.day}` : safeString(date);
}

function longDate(date) {
  const d = parseDay(date);
  return d ? `${MONTHS[d.month - 1]} ${d.day}, ${d.year}` : safeString(date);
}

// Half-up to the cent. Snapping to micro-dollars first removes binary noise,
// so 1.005 (1005 milli-dollars) reads $1.01 and not toFixed's $1.00.
function formatUsd(n) {
  if (n > 0 && n < 0.01) return "<$0.01";
  if (n >= 1e9) return `$${n.toFixed(2)}`;
  const cents = Math.round(Math.round(n * 1e6) / 1e4);
  return `$${(cents / 100).toFixed(2)}`;
}

// Axis values are clean numbers, so drop the cents when there are none.
function formatAxisUsd(n) {
  if (Number.isInteger(n)) return `$${n}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return `$${Number(n.toPrecision(2))}`;
}

// "2026-10-30T00:00:00Z" style timestamps are that UTC day.
function normalizeDay(v) {
  const s = safeString(v).trim();
  return /^\d{4}-\d{2}-\d{2}T/.test(s) && parseDay(s.slice(0, 10)) ? s.slice(0, 10) : s;
}

// Accepts a day string or epoch ms (number, or the numeric string the API
// sends) and returns the UTC day, or null.
function toDayString(v) {
  if (typeof v === "string") {
    const day = normalizeDay(v);
    if (parseDay(day)) return day;
  }
  const ms = finiteOrNull(v);
  if (ms == null) return null;
  const d = new Date(Math.floor(ms / DAY_MS) * DAY_MS);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

function placeholderSvg(width, height, emptyText) {
  const h = Math.min(height, 40);
  const msg = escapeText(emptyText || "No spend history yet");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" class="xub-chart xub-chart-empty" ` +
    `width="${px(width)}" height="${px(h)}" viewBox="0 0 ${px(width)} ${px(h)}" ` +
    `role="img" aria-label="${msg}">` +
    `<text x="${px(width / 2)}" y="${px(h / 2 + 3)}" text-anchor="middle" ` +
    `style="${TEXT_STYLE}">${msg}</text></svg>`
  );
}

/**
 * Rounds an axis maximum up to a clean number: 1, 2, 2.5 or 5 times a power
 * of ten. Zero, negative and non-finite inputs return 1.
 * @param {number} value
 * @returns {number}
 */
export function niceMax(value) {
  const v = finiteOrNull(value);
  if (v == null || v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  const frac = v / base;
  // Tolerance so 0.3 / 0.1 = 2.9999999999999996 style noise can't skip a step.
  const step = AXIS_STEPS.find((s) => frac <= s * (1 + 1e-9)) ?? 10;
  const nice = Number((step * base).toPrecision(12));
  // At the edges of the double range the power of ten under- or overflows;
  // the value itself is then the only usable maximum.
  return Number.isFinite(nice) && nice > 0 ? nice : v;
}

/**
 * Daily spend bar chart as a complete <svg> string.
 * @param {SpendRow[]} rows  Ascending by date.
 * @param {SpendChartOptions} [options]
 * @returns {string}
 */
export function renderSpendChart(rows, options) {
  const opts = options || {};
  const width = positiveOr(opts.width, 268);
  // Below this the label rows alone would not fit inside the box.
  const height = Math.max(MIN_HEIGHT, positiveOr(opts.height, 96));
  const maxBars = Math.max(1, Math.floor(positiveOr(opts.maxBars, 30)));
  const capUsd = finiteOrNull(opts.capUsd);
  // An unparseable string still matches a row carrying the same raw date.
  const today =
    toDayString(opts.today) ?? (typeof opts.today === "string" ? opts.today : null);
  const cycleDay = toDayString(opts.cycleStart);

  let all = (Array.isArray(rows) ? rows : [])
    .filter((r) => r != null && typeof r === "object")
    .map((r) => {
      const n = finiteOrNull(r.spendUsd);
      return {
        date: normalizeDay(r.date),
        // Spend can't be negative; a stray refund row shouldn't draw downward.
        value: n == null ? null : Math.max(0, n),
      };
    });
  // Rows should arrive ascending. When every date is valid we can guarantee
  // it (the sort is stable and works on our copy, never the caller's array);
  // with any unparseable date we keep the given order.
  if (all.every((d) => parseDay(d.date))) {
    all = all.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }
  const data = all.slice(-maxBars);

  const known = data.filter((d) => d.value != null);
  if (known.length === 0) return placeholderSvg(width, height, opts.emptyText);

  let total = 0;
  let peak = known[0];
  for (const d of known) {
    total += d.value;
    if (d.value > peak.value) peak = d;
  }
  if (!Number.isFinite(total)) total = Number.MAX_VALUE;
  const yMax = niceMax(peak.value);

  const top = 13; // room for the y-max label above its gridline
  const bottom = 13; // room for the date labels
  const plotH = Math.max(8, height - top - bottom);
  const baseY = top + plotH;
  const n = data.length;
  const slot = width / n;
  // 2px of surface between neighbours; cap the width so a few rows don't
  // turn into slabs.
  const barW = Math.min(14, slot > 4 ? slot - 2 : Math.max(1, slot * 0.7));

  const parts = [];

  let label = `Daily spend, last ${n} day${n === 1 ? "" : "s"}. Total ${formatUsd(total)}`;
  if (peak.value > 0) label += `, peak ${formatUsd(peak.value)} on ${shortDate(peak.date)}`;
  label += ".";
  const capVisible = capUsd != null && capUsd > 0 && capUsd <= yMax;
  if (capVisible) label += ` Spend cap ${formatUsd(capUsd)}.`;

  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" class="xub-chart" ` +
      `width="${px(width)}" height="${px(height)}" viewBox="0 0 ${px(width)} ${px(height)}" ` +
      `role="img" aria-label="${escapeText(label)}">`
  );

  // Gridline + label at the y maximum, baseline at zero.
  parts.push(
    `<line class="xub-grid" x1="0" y1="${px(top)}" x2="${px(width)}" y2="${px(top)}" ` +
      `style="stroke:var(--track);stroke-width:1"/>`,
    `<text class="xub-ymax" x="0" y="${px(top - 4)}" style="${TEXT_STYLE}">` +
      `${escapeText(formatAxisUsd(yMax))}</text>`,
    `<line class="xub-baseline" x1="0" y1="${px(baseY)}" x2="${px(width)}" y2="${px(baseY)}" ` +
      `style="stroke:var(--border);stroke-width:1"/>`
  );

  if (capVisible) {
    const capY = baseY - (capUsd / yMax) * plotH;
    parts.push(
      `<line class="xub-cap" x1="0" y1="${px(capY)}" x2="${px(width)}" y2="${px(capY)}" ` +
        `style="stroke:var(--red);stroke-width:1;stroke-dasharray:3 2"/>`,
      `<text class="xub-cap-label" x="${px(width)}" y="${px(Math.max(8, capY - 3))}" ` +
        `text-anchor="end" style="${TEXT_STYLE}">` +
        `${escapeText(`cap ${formatAxisUsd(capUsd)}`)}</text>`
    );
  }

  // A cycle that starts on or before the first visible day has no boundary to
  // show. ">=" so a gap in the rows on the start day doesn't lose the marker.
  const cycleIdx = cycleDay
    ? data.findIndex((d) => parseDay(d.date) != null && d.date >= cycleDay)
    : -1;
  if (cycleIdx > 0) {
    const x = cycleIdx * slot;
    parts.push(
      `<line class="xub-cycle" x1="${px(x)}" y1="${px(top)}" x2="${px(x)}" y2="${px(baseY + 3)}" ` +
        `style="stroke:var(--text-muted);stroke-width:1;stroke-dasharray:2 2">` +
        `<title>${escapeText(`Billing cycle starts ${longDate(cycleDay)}`)}</title></line>`
    );
  }

  data.forEach((d, i) => {
    const isToday = today != null && d.date === today;
    const x = i * slot + (slot - barW) / 2;
    let title;
    let mark = "";

    if (d.value == null) {
      title = `${longDate(d.date)}: no data`;
    } else if (d.value === 0) {
      title = `${longDate(d.date)}: $0.00${isToday ? " so far (today)" : ""}`;
      // Stub on the baseline: reads as "zero", where a blank reads as "missing".
      mark =
        `<rect class="xub-bar xub-bar-zero" x="${px(x)}" y="${px(baseY - 1.5)}" ` +
        `width="${px(barW)}" height="1.5" style="fill:var(--text);fill-opacity:0.3"/>`;
    } else {
      title = `${longDate(d.date)}: ${formatUsd(d.value)}${isToday ? " so far (today)" : ""}`;
      // Floor at 2px so a tiny day next to an outlier is still visibly non-zero.
      const h = Math.max(2, (d.value / yMax) * plotH);
      const y = baseY - h;
      const r = Math.min(2, barW / 2, h);
      const path =
        `M${px(x)},${px(baseY)}V${px(y + r)}Q${px(x)},${px(y)} ${px(x + r)},${px(y)}` +
        `H${px(x + barW - r)}Q${px(x + barW)},${px(y)} ${px(x + barW)},${px(y + r)}` +
        `V${px(baseY)}Z`;
      mark = isToday
        ? `<path class="xub-bar xub-bar-today" d="${path}" ` +
          `style="fill:var(--text);fill-opacity:0.25;stroke:var(--text);stroke-opacity:0.6;` +
          `stroke-width:1;stroke-dasharray:2 1.5"/>`
        : `<path class="xub-bar" d="${path}" style="fill:var(--text);fill-opacity:0.7"/>`;
    }

    // Full-height transparent slot so the hover target is bigger than the mark.
    parts.push(
      `<g class="xub-day${isToday ? " xub-day-today" : ""}">` +
        `<title>${escapeText(title)}</title>` +
        `<rect class="xub-hit" x="${px(i * slot)}" y="${px(top)}" width="${px(slot)}" ` +
        `height="${px(plotH)}" fill="none" pointer-events="all"/>` +
        mark +
        `</g>`
    );
  });

  const labelY = height - 2;
  if (n === 1) {
    parts.push(
      `<text class="xub-xlabel" x="${px(width / 2)}" y="${px(labelY)}" text-anchor="middle" ` +
        `style="${TEXT_STYLE}">${escapeText(shortDate(data[0].date))}</text>`
    );
  } else {
    parts.push(
      `<text class="xub-xlabel" x="0" y="${px(labelY)}" style="${TEXT_STYLE}">` +
        `${escapeText(shortDate(data[0].date))}</text>`,
      `<text class="xub-xlabel" x="${px(width)}" y="${px(labelY)}" text-anchor="end" ` +
        `style="${TEXT_STYLE}">${escapeText(shortDate(data[n - 1].date))}</text>`
    );
  }

  parts.push("</svg>");
  return parts.join("");
}

/**
 * Minimal trend line as an <svg> string. Decorative (aria-hidden): put the
 * number it illustrates next to it. Non-finite values are skipped.
 * @param {number[]} values
 * @param {SparklineOptions} [options]
 * @returns {string}  "" when fewer than 2 finite points.
 */
export function renderSparkline(values, options) {
  const opts = options || {};
  const width = positiveOr(opts.width, 80);
  const height = positiveOr(opts.height, 20);

  const pts = (Array.isArray(values) ? values : [])
    .map(finiteOrNull)
    .filter((v) => v != null);
  if (pts.length < 2) return "";

  // A loop, not Math.min(...pts): spreading a long series overflows the stack.
  let min = pts[0];
  let max = pts[0];
  for (const v of pts) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  // Keeps the stroke inside the box, including a box smaller than the stroke.
  const pad = Math.min(1.5, width / 2, height / 2);
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;
  // Halved so a series spanning the whole double range can't overflow.
  const range = max / 2 - min / 2;

  const points = pts
    .map((v, i) => {
      const x = pad + (i / (pts.length - 1)) * innerW;
      const y = range === 0 ? height / 2 : pad + (1 - (v / 2 - min / 2) / range) * innerH;
      return `${px(x)},${px(y)}`;
    })
    .join(" ");

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" class="xub-sparkline" ` +
    `width="${px(width)}" height="${px(height)}" viewBox="0 0 ${px(width)} ${px(height)}" ` +
    `aria-hidden="true" focusable="false">` +
    `<polyline points="${points}" style="fill:none;stroke:var(--text);stroke-opacity:0.7;` +
    `stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round"/></svg>`
  );
}

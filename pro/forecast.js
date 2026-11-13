// pro/forecast.js — burn rate and run-out forecast.
//
// Pure and deterministic: no chrome.*, no DOM, no network, no clock reads.
// The caller passes "now" (epoch ms) and "today" ("YYYY-MM-DD", UTC).

/**
 * @typedef {Object} DailySpendEntry
 * @property {string} date  UTC calendar day, "YYYY-MM-DD".
 * @property {number} usd   Spend on that day in US dollars.
 */

/**
 * @typedef {Object} ForecastInput
 * @property {DailySpendEntry[]} [dailySpend]  Any order; duplicates allowed (last wins);
 *   may include days before the cycle.
 * @property {string} [today]       UTC date "YYYY-MM-DD". Derived from now when missing.
 * @property {number} [now]         Epoch ms. Falls back to midnight of today when missing.
 * @property {number|null} [cycleStart]  Epoch ms. Only used to sum spend when spentUsd is missing.
 * @property {number|null} [cycleEnd]    Epoch ms.
 * @property {number|null} [spentUsd]    Cycle spend so far.
 * @property {number|null} [capUsd]      Billing-cycle spend cap; null or <= 0 means no cap.
 * @property {number|null} [balanceUsd]  Prepaid plus free credits; may be negative.
 * @property {{ enabled?: boolean|null, thresholdUsd?: number|null }|null} [autoRecharge]
 */

/**
 * @typedef {Object} Forecast
 * @property {number|null} burnPerDayUsd   Dollars per day; null when confidence is "none".
 * @property {number} basisDays            Complete days the burn rate is averaged over
 *   (0 when estimated from today's partial spend).
 * @property {"none"|"low"|"ok"} confidence
 * @property {number|null} projectedCycleSpendUsd  Not clamped to the cap.
 * @property {number|null} daysLeftInCycle  Fractional days from now to cycleEnd, never negative.
 * @property {string|null} capHitDate       UTC date the cap is reached; today when already over.
 * @property {number|null} capHitInDays     Fractional days from now; 0 when already over.
 * @property {boolean} willHitCap           Cap reached strictly before cycleEnd (already over
 *   counts, unless cycleEnd has passed).
 * @property {string|null} creditsEmptyDate UTC date the balance reaches zero; today when already empty.
 * @property {number|null} creditsEmptyInDays  Fractional days from now; 0 when already empty.
 * @property {boolean} willRunOutBeforeCycleEnd
 * @property {boolean} autoRechargeCovers   Auto-recharge is on and the balance is above zero.
 * @property {boolean} stalled              Spend stopped for 2+ complete days after earlier spend.
 * @property {string|null} stalledSince     First zero day of the stall (extra field for the popup line).
 */

const DAY_MS = 86400000;
const MAX_BASIS_DAYS = 7;
const MIN_OK_DAYS = 3;
// Scaling up the first minutes of a day wildly overshoots, so never divide by less than an hour.
const MIN_DAY_FRACTION = 1 / 24;
// The API reports milli-dollars, so anything smaller is float noise from summing, not money.
const MONEY_EPS = 1e-6;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function num(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// "YYYY-MM-DD" → whole days since the epoch, or null for anything that is not a real date.
function dayNumber(date) {
  if (typeof date !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return ms / DAY_MS;
}

function dateOfMs(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  // Outside 0000-9999 toISOString switches to a signed six-digit year, which is not "YYYY-MM-DD".
  if (!(y >= 0 && y <= 9999)) return null;
  return d.toISOString().slice(0, 10);
}

function emptyForecast() {
  return {
    burnPerDayUsd: null,
    basisDays: 0,
    confidence: "none",
    projectedCycleSpendUsd: null,
    daysLeftInCycle: null,
    capHitDate: null,
    capHitInDays: null,
    willHitCap: false,
    creditsEmptyDate: null,
    creditsEmptyInDays: null,
    willRunOutBeforeCycleEnd: false,
    autoRechargeCovers: false,
    stalled: false,
    stalledSince: null,
  };
}

// Sorted, de-duplicated [{ day, date, usd }]; later entries overwrite earlier ones.
function normalizeDays(dailySpend) {
  const byDay = new Map();
  if (!Array.isArray(dailySpend)) return [];
  for (const entry of dailySpend) {
    const day = dayNumber(entry?.date);
    const usd = num(entry?.usd);
    if (day == null || usd == null) continue;
    byDay.set(day, { day, date: entry.date, usd: Math.max(0, usd) });
  }
  return [...byDay.values()].sort((a, b) => a.day - b.day);
}

function mean(entries) {
  return entries.reduce((sum, e) => sum + e.usd, 0) / entries.length;
}

/**
 * Burn rate, cycle projection and run-out dates.
 * @param {ForecastInput} input
 * @returns {Forecast}
 */
export function computeForecast(input) {
  const out = emptyForecast();
  const {
    dailySpend, today, now, cycleStart, cycleEnd, spentUsd, capUsd, balanceUsd, autoRecharge,
  } = input || {};

  const nowIn = num(now);
  const todayNum = dayNumber(today) ?? (nowIn != null ? dayNumber(dateOfMs(nowIn)) : null);
  const balance = num(balanceUsd);

  const rechargeOn = autoRecharge?.enabled === true
    || (autoRecharge?.enabled == null && (num(autoRecharge?.thresholdUsd) ?? 0) > 0);
  // Auto-recharge pauses at a zero or negative balance, so it cannot rescue an empty account.
  out.autoRechargeCovers = rechargeOn && balance != null && balance > MONEY_EPS;

  if (todayNum == null) return out;

  const todayMs = todayNum * DAY_MS;
  const todayDate = dateOfMs(todayMs);
  const nowMs = nowIn ?? todayMs;
  const endMs = num(cycleEnd);
  const daysLeft = endMs != null ? Math.max(0, (endMs - nowMs) / DAY_MS) : null;
  out.daysLeftInCycle = daysLeft;
  // A cycle that has already ended has reset, so "blocked now" says nothing about it.
  const cycleOpen = endMs == null || nowMs < endMs;

  const days = normalizeDays(dailySpend);
  const todayUsd = days.find((e) => e.day === todayNum)?.usd ?? 0;
  let complete = days.filter((e) => e.day < todayNum);
  // History that ends more than a week ago says nothing about the current pace.
  if (complete.length && todayNum - complete[complete.length - 1].day > MAX_BASIS_DAYS) complete = [];

  let trailingZeros = 0;
  while (trailingZeros < complete.length && complete[complete.length - 1 - trailingZeros].usd === 0) {
    trailingZeros += 1;
  }
  const lastSpendIdx = complete.length - 1 - trailingZeros;
  // Spend today means it has resumed, so the stall is over.
  const stalled = trailingZeros >= 2 && lastSpendIdx >= 0 && !(todayUsd > 0);

  let burn = null;
  let basisDays = 0;
  let confidence = "none";

  if (stalled) {
    // Report the pace before the stall: that is what resumes after a top-up.
    const run = [];
    for (let i = lastSpendIdx; i >= 0 && run.length < MAX_BASIS_DAYS && complete[i].usd > 0; i -= 1) {
      run.push(complete[i]);
    }
    burn = mean(run);
    basisDays = run.length;
    out.stalled = true;
    out.stalledSince = complete[lastSpendIdx + 1].date;
  } else if (complete.length) {
    const basis = complete.filter((e) => e.day >= todayNum - MAX_BASIS_DAYS).slice(-MAX_BASIS_DAYS);
    burn = mean(basis);
    basisDays = basis.length;
  }

  // No complete days (or only zero ones) but spend today: scale today up to a full day.
  if (!stalled && !(burn > 0) && todayUsd > 0) {
    const elapsed = nowIn != null
      ? Math.min(1, Math.max(MIN_DAY_FRACTION, (nowIn - todayMs) / DAY_MS))
      : 1;
    burn = todayUsd / elapsed;
    basisDays = 0;
    confidence = "low";
  } else if (burn != null) {
    confidence = basisDays >= MIN_OK_DAYS ? "ok" : "low";
  }

  // Absurd inputs can overflow the mean; an infinite burn would turn the results into NaN.
  if (burn == null || !Number.isFinite(burn)) return out;

  out.burnPerDayUsd = burn;
  out.basisDays = basisDays;
  out.confidence = confidence;

  let spent = num(spentUsd);
  if (spent != null) spent = Math.max(0, spent);
  if (spent == null) {
    const startNum = num(cycleStart) != null ? dayNumber(dateOfMs(num(cycleStart))) : null;
    if (startNum != null) {
      spent = days
        .filter((e) => e.day >= startNum && e.day <= todayNum)
        .reduce((sum, e) => sum + e.usd, 0);
    }
  }

  if (spent != null && daysLeft != null) {
    const projected = spent + burn * daysLeft;
    out.projectedCycleSpendUsd = Number.isFinite(projected) ? projected : null;
  }

  const cap = num(capUsd);
  if (cap != null && cap > 0 && spent != null) {
    if (spent >= cap - MONEY_EPS) {
      out.capHitInDays = 0;
      out.capHitDate = todayDate;
      out.willHitCap = cycleOpen;
    } else if (burn > 0 && Number.isFinite((cap - spent) / burn)) {
      const inDays = (cap - spent) / burn;
      const hitMs = Math.round(nowMs + inDays * DAY_MS);
      out.capHitInDays = inDays;
      out.capHitDate = dateOfMs(hitMs);
      // Spend resets at cycleEnd, so landing exactly on it is not a hit.
      out.willHitCap = endMs != null && hitMs < endMs;
    }
  }

  if (balance != null) {
    if (balance <= MONEY_EPS) {
      out.creditsEmptyInDays = 0;
      out.creditsEmptyDate = todayDate;
      out.willRunOutBeforeCycleEnd = cycleOpen;
    } else if (burn > 0 && Number.isFinite(balance / burn)) {
      const inDays = balance / burn;
      const emptyMs = Math.round(nowMs + inDays * DAY_MS);
      out.creditsEmptyInDays = inDays;
      out.creditsEmptyDate = dateOfMs(emptyMs);
      out.willRunOutBeforeCycleEnd = endMs != null && emptyMs < endMs;
    }
  }

  return out;
}

function money(n) {
  const digits = Math.abs(n).toFixed(2);
  // No "-$0.00" for a fraction of a cent below zero.
  return `${n < 0 && Number(digits) > 0 ? "-" : ""}$${digits}`;
}

// "2026-11-17" → "Nov 17". Reads the string directly so no locale or timezone is involved.
function shortDate(date) {
  if (dayNumber(date) == null) return null;
  return `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;
}

function inAbout(days, date) {
  // A date decades away is noise, not a forecast.
  if (days > 365) return "in over a year";
  const when = shortDate(date);
  const tail = when ? ` (${when})` : "";
  if (days < 1) return `in under a day${tail}`;
  const n = Math.round(days);
  return `in about ${n} day${n === 1 ? "" : "s"}${tail}`;
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Up to 3 short plain-English lines for the popup, most urgent first.
 * @param {Forecast} forecast
 * @param {{ capUsd?: number|null, balanceUsd?: number|null }} [context]
 * @returns {string[]}
 */
export function describeForecast(forecast, context) {
  if (!forecast || (forecast.confidence !== "low" && forecast.confidence !== "ok")) return [];
  const burn = num(forecast.burnPerDayUsd);
  if (burn == null) return [];
  // The forecast may have been through storage, so re-read every number instead of trusting
  // its type: only validated numbers and dates are ever placed in a line.
  const basis = num(forecast.basisDays);
  const f = {
    ...forecast,
    basisDays: basis != null && basis > 0 ? Math.floor(basis) : 0,
    capHitInDays: num(forecast.capHitInDays),
    creditsEmptyInDays: num(forecast.creditsEmptyInDays),
  };
  const cap = num(context?.capUsd);
  const capLabel = cap != null && cap > 0 ? `your ${money(cap)} cap` : "your spend cap";

  const lines = [];

  // Blocked right now: nothing is more urgent.
  if (f.creditsEmptyInDays === 0) lines.push("Credits are empty, so API requests are blocked");
  if (f.capHitInDays === 0) {
    lines.push(`You have reached ${capLabel}, so requests are blocked until the next cycle`);
  }

  if (f.stalled) {
    const since = shortDate(f.stalledSince);
    lines.push(since ? `Spend has stopped since ${since}` : "Spend has stopped");
    if (burn > 0) lines.push(`It was running at ${money(burn)}/day before that`);
    return lines.slice(0, 3);
  }

  // While requests are blocked, a projection of continued spend would
  // contradict the line above it: report the pace it was running at instead.
  if (lines.length > 0 && burn > 0) {
    lines.push(`It was running at ${money(burn)}/day`);
    return lines.slice(0, 3);
  }

  if (!(burn > 0)) {
    const n = f.basisDays;
    // A single basis day is not necessarily yesterday (days can be missing), so do not name it.
    lines.push(n > 1 ? `No spend in the last ${n} days` : "No recent spend");
    return lines.slice(0, 3);
  }

  // Each prediction is written lower-case so the first one can carry the "At $X/day, " lead.
  const soon = [];
  const later = [];
  if (f.creditsEmptyInDays > 0) {
    if (f.autoRechargeCovers) {
      later.push(`credits would last ${inAbout(f.creditsEmptyInDays, f.creditsEmptyDate).replace(/^in /, "")}, but auto-recharge is on`);
    } else {
      soon.push({
        days: f.creditsEmptyInDays,
        text: `credits run out ${inAbout(f.creditsEmptyInDays, f.creditsEmptyDate)}`,
      });
    }
  }
  if (f.willHitCap && f.capHitInDays > 0) {
    soon.push({
      days: f.capHitInDays,
      text: `you hit ${capLabel} ${inAbout(f.capHitInDays, f.capHitDate)}`,
    });
  }
  soon.sort((a, b) => a.days - b.days);

  const predictions = soon.map((s) => s.text);
  const projected = num(f.projectedCycleSpendUsd);
  if (projected != null && !f.willHitCap) {
    let versus = "";
    if (cap != null && cap > 0) {
      // Compare at cent precision so the word agrees with the two printed amounts.
      const word = projected > cap + 0.005 ? "over" : projected >= cap - 0.005 ? "right at" : "under";
      versus = `, ${word} your ${money(cap)} cap`;
    }
    predictions.push(`on pace for ${money(projected)} this cycle${versus}`);
  }
  predictions.push(...later);

  if (predictions.length === 0) {
    lines.push(`Spending about ${money(burn)}/day`);
  } else {
    predictions.forEach((text, i) => {
      lines.push(i === 0 ? `At ${money(burn)}/day, ${text}` : capitalize(text));
    });
  }

  if (f.confidence === "low") {
    lines.push(f.basisDays === 0
      ? "Early estimate from today's spend so far"
      : `Early estimate from ${f.basisDays} day${f.basisDays === 1 ? "" : "s"} of data`);
  }

  return lines.slice(0, 3);
}

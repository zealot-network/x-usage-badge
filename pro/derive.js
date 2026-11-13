// Small pure helpers that turn stored state and history into inputs for the
// Pro modules. Shared by the service worker, the popup and the history page so
// all three show the same numbers.

import { computeForecast } from "./forecast.js";
import { historyRows } from "./history.js";

const DAY_MS = 86400000;

/** Epoch ms → UTC calendar day "YYYY-MM-DD", or null when invalid. */
export function utcDay(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/** Prepaid plus free credits, or null when the prepaid balance is unknown. */
export function totalBalance(state) {
  const paid = state?.credits?.balanceUsd;
  if (typeof paid !== "number" || !Number.isFinite(paid)) return null;
  const free = state?.credits?.freeBalanceUsd;
  return paid + (typeof free === "number" && Number.isFinite(free) ? free : 0);
}

/**
 * Recent daily spend from history as [{ date, usd }], oldest first.
 * Days with no recorded spend are left out rather than counted as zero.
 */
export function spendSeries(history, today, days = 45) {
  const end = today ? Date.parse(`${today}T00:00:00Z`) : NaN;
  if (!Number.isFinite(end)) return [];
  const from = utcDay(end - (days - 1) * DAY_MS);
  return historyRows(history, { from, to: today })
    .filter((r) => typeof r.spendUsd === "number" && Number.isFinite(r.spendUsd))
    .map((r) => ({ date: r.date, usd: r.spendUsd }));
}

/** Forecast for the current cycle from the extension's usage state and history. */
export function deriveForecast(state, history, now) {
  const today = utcDay(now);
  return computeForecast({
    dailySpend: spendSeries(history, today),
    today,
    now,
    cycleStart: state?.billingCycleStart ?? null,
    cycleEnd: state?.billingCycleEnd ?? null,
    spentUsd: state?.spend?.usedUsd ?? null,
    capUsd: state?.spend?.limitUsd ?? null,
    balanceUsd: totalBalance(state),
    autoRecharge: state?.autoRecharge
      ? { enabled: state.autoRecharge.enabled === true, thresholdUsd: state.autoRecharge.thresholdUsd ?? null }
      : null,
  });
}

// Webhooks are limited to the two services declared in the manifest's
// optional host permissions, so the extension never needs broad host access.
const WEBHOOK_TARGETS = [
  { host: "hooks.slack.com", pathPrefix: "/", pattern: "https://hooks.slack.com/*", name: "Slack" },
  { host: "discord.com", pathPrefix: "/api/webhooks/", pattern: "https://discord.com/api/webhooks/*", name: "Discord" },
];

/**
 * Describes a webhook URL the extension is allowed to call.
 * @returns {{ pattern: string, name: string } | null} null for anything else.
 */
export function webhookTarget(url) {
  if (typeof url !== "string" || !url.trim()) return null;
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  const t = WEBHOOK_TARGETS.find((w) => u.hostname === w.host && u.pathname.startsWith(w.pathPrefix));
  if (!t || u.pathname.length <= t.pathPrefix.length) return null;
  return { pattern: t.pattern, name: t.name };
}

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

/**
 * What the chart says when no day of its window has a spend figure: whether
 * nothing was ever recorded, or only outside the window.
 */
export function emptyChartText(history, { today, days }) {
  const recorded = historyRows(history, { to: today }).some((r) => r.spendUsd != null);
  return recorded ? `No spend recorded in the last ${days} days` : "No spend history yet";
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

/** The most spend cap thresholds the alert settings keep (see pro/alerts.js). */
export const MAX_SPEND_THRESHOLDS = 6;

/**
 * Reads the thresholds field. Accepts "50, 80, 100", "50% 80%" and "50;80":
 * anything that reads as numbers.
 * @returns {{ values: number[], error: string|null }}
 */
export function parseThresholds(text) {
  const tokens = String(text ?? "").split(/[\s,;]+/).filter(Boolean);
  const parsed = tokens.map((t) => parseFloat(t)).filter((n) => Number.isFinite(n) && n >= 1 && n <= 500);
  if (parsed.length !== tokens.length) {
    return { values: [], error: "Thresholds must be percentages between 1 and 500, such as 50, 80, 100." };
  }
  // Counted as they are stored: whole percentages, without repeats.
  const values = [...new Set(parsed.map((n) => Math.round(n)))];
  if (values.length > MAX_SPEND_THRESHOLDS) {
    return {
      values: [],
      error: `You can set up to ${MAX_SPEND_THRESHOLDS} different thresholds, and you entered ${values.length}. Nothing was saved. Remove ${values.length - MAX_SPEND_THRESHOLDS} and save again.`,
    };
  }
  return { values, error: null };
}

// ─── Kept history ───────────────────────────────────────────────────────────

/**
 * Says what spend history is stored, from the counts in the Pro status.
 * @param {{ historyDays?: number, historyAccounts?: number }|null} status
 *   historyDays: days stored for the current account; historyAccounts: how many
 *   accounts have any.
 * @returns {string} "" when nothing is stored.
 */
export function keptHistoryText(status) {
  const days = status?.historyDays || 0;
  const others = (status?.historyAccounts || 0) - (days > 0 ? 1 : 0);
  const accounts = `${others} X developer account${others === 1 ? " that is" : "s that are"} not signed in now`;
  if (days > 0) {
    const kept = `${days} day${days === 1 ? "" : "s"} of spend history from Pro ${days === 1 ? "is" : "are"} kept in this browser`;
    return others > 0 ? `${kept} for the current X developer account. History is also kept for ${accounts}.` : `${kept}.`;
  }
  return others > 0 ? `Spend history from Pro is kept in this browser for ${accounts}.` : "";
}

/**
 * Wording for the delete control. Deleting clears every account's history, so
 * it says so whenever that is more than the history of the current account.
 */
export function deleteHistoryText(status) {
  const accounts = status?.historyAccounts || 0;
  const all = accounts > 1 || (accounts === 1 && !status?.historyDays);
  return all
    ? {
        label: "Delete history for all accounts",
        confirm: "Click again to delete the history of all accounts",
        done: "The spend history of all accounts was deleted from this browser.",
      }
    : {
        label: "Delete history",
        confirm: "Click again to delete",
        done: "Spend history deleted from this browser.",
      };
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeAlertSettings } from "../pro/alerts.js";
import {
  MAX_SPEND_THRESHOLDS,
  deleteHistoryText,
  deriveForecast,
  keptHistoryText,
  parseThresholds,
  spendSeries,
  totalBalance,
  utcDay,
  webhookTarget,
} from "../pro/derive.js";

const NOW = Date.UTC(2026, 10, 13, 12);

test("utcDay uses the UTC calendar day", () => {
  assert.equal(utcDay(Date.UTC(2026, 10, 13, 23, 59, 59)), "2026-11-13");
  assert.equal(utcDay(Date.UTC(2026, 10, 14, 0, 0, 0)), "2026-11-14");
  assert.equal(utcDay(NaN), null);
  assert.equal(utcDay("2026-11-13"), null);
  assert.equal(utcDay(8.64e15 + 1), null);
});

test("totalBalance adds free credits and needs a prepaid figure", () => {
  assert.equal(totalBalance({ credits: { balanceUsd: 5, freeBalanceUsd: 20 } }), 25);
  assert.equal(totalBalance({ credits: { balanceUsd: -0.5, freeBalanceUsd: null } }), -0.5);
  assert.equal(totalBalance({ credits: { balanceUsd: 0, freeBalanceUsd: 0 } }), 0);
  assert.equal(totalBalance({ credits: { balanceUsd: null, freeBalanceUsd: 20 } }), null);
  assert.equal(totalBalance(null), null);
  assert.equal(totalBalance({}), null);
});

const history = {
  version: 1,
  days: {
    "2026-09-01": { spendUsd: 9, byEvent: {}, balanceUsd: null },
    "2026-11-10": { spendUsd: 3, byEvent: {}, balanceUsd: null },
    "2026-11-11": { spendUsd: null, byEvent: { Post: 4 }, balanceUsd: null },
    "2026-11-12": { spendUsd: 0, byEvent: {}, balanceUsd: null },
    "2026-11-13": { spendUsd: 1.5, byEvent: {}, balanceUsd: 12 },
    "2026-11-20": { spendUsd: 7, byEvent: {}, balanceUsd: null },
  },
};

test("spendSeries keeps the window, drops unknown days, keeps zero days", () => {
  assert.deepEqual(spendSeries(history, "2026-11-13"), [
    { date: "2026-11-10", usd: 3 },
    { date: "2026-11-12", usd: 0 },
    { date: "2026-11-13", usd: 1.5 },
  ]);
  assert.deepEqual(spendSeries(history, "2026-11-13", 1), [{ date: "2026-11-13", usd: 1.5 }]);
  assert.deepEqual(spendSeries(history, null), []);
  assert.deepEqual(spendSeries(null, "2026-11-13"), []);
  assert.deepEqual(spendSeries(history, "not-a-date"), []);
});

test("deriveForecast feeds state and history through to a forecast", () => {
  const days = {};
  for (let d = 3; d <= 12; d++) days[`2026-11-${String(d).padStart(2, "0")}`] = { spendUsd: 3, byEvent: {}, balanceUsd: null };
  const state = {
    billingCycleStart: Date.UTC(2026, 9, 30),
    billingCycleEnd: Date.UTC(2026, 10, 30),
    spend: { usedUsd: 30, limitUsd: 50 },
    credits: { balanceUsd: 9, freeBalanceUsd: 0 },
    autoRecharge: { enabled: false, thresholdUsd: 0 },
  };
  const f = deriveForecast(state, { version: 1, days }, NOW);
  assert.equal(f.confidence, "ok");
  assert.equal(f.burnPerDayUsd, 3);
  assert.equal(f.willHitCap, true);
  assert.equal(f.willRunOutBeforeCycleEnd, true);
  assert.equal(f.creditsEmptyDate, "2026-11-16");
});

test("deriveForecast tolerates empty state and history", () => {
  for (const [state, hist] of [[null, null], [{}, {}], [{ spend: {} }, { version: 1, days: {} }]]) {
    const f = deriveForecast(state, hist, NOW);
    assert.equal(f.confidence, "none");
    assert.equal(f.burnPerDayUsd, null);
  }
});

test("webhookTarget accepts only Slack and Discord webhook URLs", () => {
  assert.deepEqual(webhookTarget("https://hooks.slack.com/services/T0/B0/abc"), {
    pattern: "https://hooks.slack.com/*",
    name: "Slack",
  });
  assert.deepEqual(webhookTarget("  https://discord.com/api/webhooks/123/token  "), {
    pattern: "https://discord.com/api/webhooks/*",
    name: "Discord",
  });
  for (const bad of [
    "",
    null,
    42,
    "not a url",
    "http://hooks.slack.com/services/T0/B0/abc",
    "https://hooks.slack.com/",
    "https://hooks.slack.com",
    "https://evil.example/hooks.slack.com/services/x",
    "https://hooks.slack.com.evil.example/services/x",
    "https://hooks.slack.com@evil.example/services/x",
    "https://user:pw@hooks.slack.com/services/x",
    "https://hooks.slack.com:8443/services/x",
    "https://discord.com/api/webhooks/",
    "https://discord.com/channels/1/2",
    "https://discord.com/api/v10/users/@me",
    "https://example.com/webhook",
    "javascript:alert(1)",
  ]) {
    assert.equal(webhookTarget(bad), null, String(bad));
  }
});

test("parseThresholds reads the usual spellings and refuses what would be dropped", () => {
  assert.deepEqual(parseThresholds("50% 80%;100, 80"), { values: [50, 80, 100], error: null });
  assert.deepEqual(parseThresholds(""), { values: [], error: null });
  assert.match(parseThresholds("50, x").error, /between 1 and 500/);
  assert.match(parseThresholds("0, 50").error, /between 1 and 500/);
  assert.match(parseThresholds("1 2 3 4 5 6 7").error, /up to 6 different thresholds, and you entered 7/);
  // Six distinct values, and repeats once rounded, are all kept by the settings.
  const { values } = parseThresholds("10 20 30 40 50 60 60.2");
  assert.equal(values.length, MAX_SPEND_THRESHOLDS);
  assert.deepEqual(normalizeAlertSettings({ spendThresholds: values }).spendThresholds, values);
});

test("kept-history wording covers other accounts", () => {
  const at = (historyDays, historyAccounts) => ({ historyDays, historyAccounts });
  assert.equal(keptHistoryText(null), "");
  assert.equal(keptHistoryText(at(0, 0)), "");
  assert.equal(keptHistoryText(at(1, 1)), "1 day of spend history from Pro is kept in this browser.");
  assert.match(keptHistoryText(at(4, 3)), /^4 days .* current X developer account\. History is also kept for 2 X developer accounts/);
  assert.match(keptHistoryText(at(0, 1)), /for 1 X developer account that is not signed in now/);
  assert.equal(deleteHistoryText(at(4, 1)).label, "Delete history");
  assert.equal(deleteHistoryText(at(4, 2)).label, "Delete history for all accounts");
  assert.equal(deleteHistoryText(at(0, 1)).label, "Delete history for all accounts");
});

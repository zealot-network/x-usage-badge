// Exercises the service-worker side of Pro against a fake chrome.* and fetch.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const DAY = 86400000;
const NOW = Date.UTC(2026, 10, 13, 12);
const CYCLE_END = Date.UTC(2026, 10, 30);
const SLACK = "https://hooks.slack.com/services/T0/B0/abc";

let store;
let granted;
let notifications;
let fetchCalls;
let fetchStatus;

globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        const list = keys == null ? Object.keys(store) : [].concat(keys);
        return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, structuredClone(store[k])]));
      },
      async set(obj) {
        Object.assign(store, structuredClone(obj));
      },
      async remove(keys) {
        for (const k of [].concat(keys)) delete store[k];
      },
    },
  },
  permissions: {
    async contains(q) {
      return (q.permissions || []).every((p) => granted.has(p)) && (q.origins || []).every((o) => granted.has(o));
    },
    onAdded: { addListener() {} },
  },
  notifications: {
    async create(id, opts) {
      notifications.push({ id, ...opts });
      return id;
    },
    clear() {},
    onClicked: { addListener() {} },
  },
  runtime: { getURL: (p) => `chrome-extension://test/${p}` },
  tabs: { create() {} },
};

globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), init });
  if (fetchStatus === "throw") throw new TypeError("down");
  return { ok: fetchStatus >= 200 && fetchStatus < 300, status: fetchStatus, json: async () => ({}) };
};

const { runProCycle, handleProMessage, maybeRecheckLicense } = await import("../pro/runtime.js");

const activeLicense = () => ({ key: "KEY-1", status: "active", activationId: null, validatedAt: NOW - DAY, checkedAt: NOW - DAY });

// 85% of the cap with a $3 balance: low balance plus threshold alerts are due.
function state(overrides = {}) {
  return {
    account: { id: "acct-A", name: "Sample Co" },
    credits: { balanceUsd: 3, freeBalanceUsd: 0, freeExpiresAt: null },
    spend: { usedUsd: 85, limitUsd: 100, remainingUsd: 15, utilization: 85, overLimit: false },
    autoRecharge: { enabled: false, thresholdUsd: 0, status: "off" },
    billingCycleStart: Date.UTC(2026, 9, 30),
    billingCycleEnd: CYCLE_END,
    ...overrides,
  };
}

const spend = { totalSpend: "85000", dailySpend: [{ date: "2026-11-12", value: "4000" }, { date: "2026-11-13", value: "1500" }] };
const eventUsage = {
  usage: { p1: { groups: { Post: { usage: "10", usageDataPoints: [{ timestamp: String(Date.UTC(2026, 10, 12)), value: "10" }] } } } },
};
const cycle = (s = state()) => runProCycle({ state: s, spend, eventUsage, now: NOW });

beforeEach(() => {
  store = {};
  granted = new Set();
  notifications = [];
  fetchCalls = [];
  fetchStatus = 200;
});

test("history is recorded for free users, and nothing else happens", async () => {
  await cycle();
  assert.equal(store.proHistory.days["2026-11-12"].spendUsd, 4);
  assert.equal(store.proHistory.days["2026-11-13"].balanceUsd, 3);
  assert.equal(store.proHistoryAccount, "acct-A");
  assert.equal("proAlertsFired" in store, false);
  assert.equal(notifications.length, 0);
  assert.equal(fetchCalls.length, 0);
});

test("with no delivery channel, alerts are not consumed", async () => {
  store.proLicense = activeLicense();
  await cycle();
  assert.equal(notifications.length, 0);
  assert.equal("proAlertsFired" in store, false);

  // The user turns notifications on: the pending alerts now arrive.
  granted.add("notifications");
  await cycle();
  assert.ok(notifications.length >= 2);
  assert.ok(notifications.some((n) => /balance/i.test(n.title)));
  assert.ok(notifications.some((n) => /80%/.test(n.title)));
  for (const n of notifications) {
    assert.match(n.id, /^xut:/);
    assert.equal(n.type, "basic");
    assert.ok(n.iconUrl && n.title && n.message);
  }
});

test("delivered alerts are not repeated on the next refresh", async () => {
  store.proLicense = activeLicense();
  granted.add("notifications");
  await cycle();
  const first = notifications.length;
  assert.ok(first > 0);
  await cycle();
  assert.equal(notifications.length, first);
});

test("alerts no channel accepted are raised again next time", async () => {
  store.proLicense = activeLicense();
  store.proAlertSettings = { webhookUrl: SLACK };
  granted.add("https://hooks.slack.com/*");
  fetchStatus = 500;
  await cycle();
  const attempts = fetchCalls.length;
  assert.ok(attempts > 0);
  // The 50% threshold is only marked, never raised, because 80% supersedes it.
  // Everything that was actually sent and refused must be free to fire again.
  const kept = Object.keys(store.proAlertsFired);
  assert.equal(kept.includes("lowbal"), false);
  assert.equal(kept.some((k) => k.endsWith(":80")), false);

  fetchStatus = 200;
  await cycle();
  assert.equal(fetchCalls.length, attempts * 2);
  assert.ok(Object.keys(store.proAlertsFired).length > 0);

  await cycle();
  assert.equal(fetchCalls.length, attempts * 2);
});

test("webhook posts go only to the saved Slack URL, without credentials", async () => {
  store.proLicense = activeLicense();
  store.proAlertSettings = { webhookUrl: SLACK };
  granted.add("https://hooks.slack.com/*");
  await cycle();
  assert.ok(fetchCalls.length > 0);
  for (const c of fetchCalls) {
    assert.equal(c.url, SLACK);
    assert.equal(c.init.method, "POST");
    assert.equal(c.init.credentials, "omit");
    assert.equal(typeof JSON.parse(c.init.body).text, "string");
  }
});

test("a webhook URL without host permission is never called", async () => {
  store.proLicense = activeLicense();
  store.proAlertSettings = { webhookUrl: SLACK };
  granted.add("notifications");
  await cycle();
  assert.equal(fetchCalls.length, 0);
  assert.ok(notifications.length > 0);
});

test("a stored webhook URL for any other host is never called", async () => {
  store.proLicense = activeLicense();
  store.proAlertSettings = { webhookUrl: "https://evil.example/hook" };
  granted.add("notifications");
  granted.add("https://evil.example/*");
  await cycle();
  assert.equal(fetchCalls.length, 0);
});

test("alerts switched off: nothing is sent", async () => {
  store.proLicense = activeLicense();
  store.proAlertSettings = { enabled: false };
  granted.add("notifications");
  await cycle();
  assert.equal(notifications.length, 0);
});

test("an expired grace window stops alerts", async () => {
  store.proLicense = { ...activeLicense(), validatedAt: NOW - 15 * DAY };
  granted.add("notifications");
  await cycle();
  assert.equal(notifications.length, 0);
});

test("switching developer account starts history and alert state afresh", async () => {
  store.proLicense = activeLicense();
  granted.add("notifications");
  await cycle();
  store.proHistory.days["2026-09-01"] = { spendUsd: 99, byEvent: {}, balanceUsd: null };
  const firstCount = notifications.length;

  await cycle(state({ account: { id: "acct-B", name: "Other Co" } }));
  assert.equal(store.proHistoryAccount, "acct-B");
  assert.equal("2026-09-01" in store.proHistory.days, false);
  // Account B is in the same bad state and has not been told yet.
  assert.ok(notifications.length > firstCount);
});

test("a refresh that cannot name the account keeps existing history", async () => {
  await cycle();
  store.proHistory.days["2026-09-01"] = { spendUsd: 99, byEvent: {}, balanceUsd: null };
  await cycle(state({ account: { id: null, name: null } }));
  assert.equal(store.proHistoryAccount, "acct-A");
  assert.equal(store.proHistory.days["2026-09-01"].spendUsd, 99);
});

test("PRO_GET reports status without exposing the key", async () => {
  store.proLicense = activeLicense();
  const s = await handleProMessage({ type: "PRO_GET" }, NOW);
  assert.equal(s.active, true);
  assert.equal(s.licenseDisplay, "••••EY-1");
  assert.equal(JSON.stringify(s).includes("KEY-1"), false);
  assert.equal(s.notifications, false);
  assert.deepEqual(s.settings.spendThresholds, [50, 80, 100]);
});

test("saving settings sanitizes them and drops unsupported webhook hosts", async () => {
  const r = await handleProMessage(
    { type: "PRO_SAVE_SETTINGS", settings: { spendThresholds: [90, "x", 90, 20], lowBalanceUsd: -4, webhookUrl: "https://example.com/hook" } },
    NOW
  );
  assert.equal(r.ok, true);
  assert.deepEqual(store.proAlertSettings.spendThresholds, [20, 90]);
  assert.equal(store.proAlertSettings.webhookUrl, "");
  assert.ok(store.proAlertSettings.lowBalanceUsd >= 0);

  await handleProMessage({ type: "PRO_SAVE_SETTINGS", settings: { webhookUrl: SLACK } }, NOW);
  assert.equal(store.proAlertSettings.webhookUrl, SLACK);
});

test("test alert reports a webhook that refuses the message", async () => {
  store.proLicense = activeLicense();
  store.proAlertSettings = { webhookUrl: SLACK };
  granted.add("https://hooks.slack.com/*");
  fetchStatus = 404;
  const r = await handleProMessage({ type: "PRO_TEST_ALERT" }, NOW);
  assert.equal(r.ok, true);
  assert.equal(r.webhookConfigured, true);
  assert.equal(r.webhooked, 0);
  assert.equal(r.notified, 0);
});

test("test alert is refused without Pro", async () => {
  const r = await handleProMessage({ type: "PRO_TEST_ALERT" }, NOW);
  assert.equal(r.ok, false);
});

test("an unconfigured build never contacts Polar and stores nothing", async () => {
  const r = await handleProMessage({ type: "PRO_ACTIVATE", key: "ANY-KEY" }, NOW);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "not_configured");
  assert.equal("proLicense" in store, false);
  store.proLicense = { ...activeLicense(), checkedAt: NOW - 5 * DAY };
  await maybeRecheckLicense(NOW);
  assert.equal(fetchCalls.length, 0);
  assert.equal(store.proLicense.checkedAt, NOW - 5 * DAY);
});

test("removing the key clears the license and alert state", async () => {
  store.proLicense = activeLicense();
  store.proAlertsFired = { lowbal: NOW };
  const s = await handleProMessage({ type: "PRO_REMOVE_LICENSE" }, NOW);
  assert.equal(s.active, false);
  assert.equal("proLicense" in store, false);
  assert.equal("proAlertsFired" in store, false);
});

test("non-Pro messages are left for the rest of the worker", () => {
  assert.equal(handleProMessage({ type: "GET_USAGE_STATE" }, NOW), null);
  assert.equal(handleProMessage(null, NOW), null);
});

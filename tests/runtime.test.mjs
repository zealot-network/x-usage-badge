// Exercises the service-worker side of Pro against a fake chrome.* and fetch.
import { after, beforeEach, test } from "node:test";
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

// polar, when set, answers requests to the license API; everything else (the
// webhooks) gets fetchStatus.
let polar;
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), init });
  if (polar && String(url).startsWith(TEST_CONFIG.apiBase)) {
    const r = await polar(String(url), JSON.parse(init.body));
    const headers = Object.fromEntries(Object.entries(r.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
      json: async () => r.json ?? {},
    };
  }
  if (fetchStatus === "throw") throw new TypeError("down");
  return { ok: fetchStatus >= 200 && fetchStatus < 300, status: fetchStatus, json: async () => ({}) };
};

const { runProCycle, handleProMessage, maybeRecheckLicense } = await import("../pro/runtime.js");
const { setProConfigForTests } = await import("../pro/config.js");

// The suite never reads the identifiers in pro/config.js: it supplies its own,
// so it passes whether that file is empty or holds the real ones.
const BENEFIT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const TEST_CONFIG = {
  sandbox: false,
  apiBase: "https://api.polar.test",
  organizationId: "11111111-2222-4333-8444-555555555555",
  benefitIds: [BENEFIT],
  checkoutUrl: "https://buy.polar.test/x-pro",
  portalUrl: "https://polar.test/zealot/portal",
};
const NOT_FOUND = { status: 404, json: { error: "ResourceNotFound", detail: "Not found" } };
const grantedAnswer = (extra = {}) => ({ status: 200, json: { benefit_id: BENEFIT, status: "granted", limit_activations: null, ...extra } });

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
  polar = null;
  setProConfigForTests(TEST_CONFIG);
});

test("a free user's refresh records nothing, stores nothing and sends nothing", async () => {
  await cycle();
  assert.deepEqual(store, {});
  assert.equal(notifications.length, 0);
  assert.equal(fetchCalls.length, 0);
});

test("history is recorded only while Pro is active, and kept after it lapses", async () => {
  store.proLicense = activeLicense();
  await cycle();
  assert.equal(store.proHistory.days["2026-11-12"].spendUsd, 4);
  assert.equal(store.proHistory.days["2026-11-13"].balanceUsd, 3);
  assert.equal(store.proHistoryAccount, "acct-A");

  // Pro lapses (no successful check for 15 days): recording stops, data stays.
  store.proLicense = { ...activeLicense(), validatedAt: NOW - 15 * DAY };
  const before = JSON.stringify(store.proHistory);
  await runProCycle({ state: state(), spend: { totalSpend: "1", dailySpend: [{ date: "2026-11-13", value: "9000" }] }, eventUsage, now: NOW });
  assert.equal(JSON.stringify(store.proHistory), before);

  // Removing the key keeps it too; the user deletes it explicitly.
  await handleProMessage({ type: "PRO_REMOVE_LICENSE" }, NOW);
  assert.ok(store.proHistory);
  const s1 = await handleProMessage({ type: "PRO_GET" }, NOW);
  assert.equal(s1.historyDays, Object.keys(store.proHistory.days).length);
  const s2 = await handleProMessage({ type: "PRO_DELETE_HISTORY" }, NOW);
  assert.equal("proHistory" in store, false);
  assert.equal("proHistoryAccount" in store, false);
  assert.equal(s2.historyDays, 0);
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
  store.proLicense = activeLicense();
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
  setProConfigForTests({ ...TEST_CONFIG, organizationId: "", benefitIds: [] });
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

test("an organization with no benefit ids counts as not configured", async () => {
  setProConfigForTests({ ...TEST_CONFIG, benefitIds: [] });
  const s = await handleProMessage({ type: "PRO_GET" }, NOW);
  assert.equal(s.configured, false);
  const r = await handleProMessage({ type: "PRO_ACTIVATE", key: "ANY-KEY" }, NOW);
  assert.equal(r.reason, "not_configured");
  assert.equal(fetchCalls.length, 0);
});

test("PRO_GET carries the checkout and portal links from the config", async () => {
  const s = await handleProMessage({ type: "PRO_GET" }, NOW);
  assert.equal(s.configured, true);
  assert.equal(s.checkoutUrl, TEST_CONFIG.checkoutUrl);
  assert.equal(s.portalUrl, TEST_CONFIG.portalUrl);
  assert.equal(s.price, "$19");
});

test("activating a good key unlocks Pro and stores only the key's own details", async () => {
  polar = async () => grantedAnswer({ customer: { email: "buyer@example.com", name: "A Buyer", billing_address: { line1: "1 Road" } }, expires_at: null });
  const r = await handleProMessage({ type: "PRO_ACTIVATE", key: " zealotx-good 1\n" }, NOW);
  assert.equal(r.ok, true);
  assert.equal(r.status.active, true);
  assert.equal(store.proLicense.key, "ZEALOTX-GOOD1");
  assert.deepEqual(Object.keys(store.proLicense).sort(), [
    "activationId",
    "checkedAt",
    "displayKey",
    "expiresAt",
    "invalidSince",
    "key",
    "retryAfterUntil",
    "status",
    "validatedAt",
  ]);
  assert.equal(JSON.stringify(store).includes("buyer@example.com"), false);
  assert.equal(JSON.stringify(store).includes("1 Road"), false);
  assert.equal(JSON.stringify(fetchCalls[0].init.body).includes("benefit_id"), false);
});

test("a mistyped or wrong-product key stores nothing and leaves a working key alone", async () => {
  polar = async () => NOT_FOUND;
  let r = await handleProMessage({ type: "PRO_ACTIVATE", key: "TYPO" }, NOW);
  assert.equal(r.ok, false);
  assert.equal("proLicense" in store, false);

  store.proLicense = activeLicense();
  r = await handleProMessage({ type: "PRO_ACTIVATE", key: "TYPO" }, NOW);
  assert.equal(store.proLicense.key, "KEY-1");
  assert.equal(store.proLicense.status, "active");

  polar = async () => ({ status: 200, json: { benefit_id: "cccccccc-3333-4333-8333-cccccccccccc", status: "granted", limit_activations: 5 } });
  r = await handleProMessage({ type: "PRO_ACTIVATE", key: "OTHER-PRODUCT" }, NOW);
  assert.equal(r.reason, "wrong_product");
  assert.equal(store.proLicense.key, "KEY-1");
  assert.equal(fetchCalls.some((c) => c.url.endsWith("/activate")), false);
});

test("two activations at once claim one seat", async () => {
  let seats = 0;
  polar = async (url, body) => {
    await new Promise((r) => setTimeout(r, 15));
    if (url.endsWith("/validate")) return grantedAnswer({ limit_activations: 1 });
    if (url.endsWith("/activate")) {
      if (seats >= 1) return { status: 403, json: { error: "NotPermitted", detail: "License key activation limit already reached" } };
      seats++;
      return { status: 200, json: { id: "act-1", license_key: { benefit_id: BENEFIT } } };
    }
    return { status: 204 };
  };
  const [a, b] = await Promise.all([
    handleProMessage({ type: "PRO_ACTIVATE", key: "KEY-SEAT" }, NOW),
    handleProMessage({ type: "PRO_ACTIVATE", key: "KEY-SEAT" }, NOW),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(seats, 1);
  assert.equal(store.proLicense.activationId, "act-1");
  assert.equal(fetchCalls.filter((c) => c.url.endsWith("/activate")).length, 1);
});

test("the daily re-check keeps the license through an outage and a non-Polar 404", async () => {
  store.proLicense = { ...activeLicense(), checkedAt: NOW - 2 * DAY };
  for (const answer of [{ status: 429, json: {} }, { status: 404, json: { detail: "Not Found" } }, { status: 500, json: {} }]) {
    store.proLicense.checkedAt = NOW - 2 * DAY;
    polar = async () => answer;
    await maybeRecheckLicense(NOW);
    assert.equal(store.proLicense.status, "active");
    assert.equal(store.proLicense.validatedAt, NOW - DAY);
  }
  store.proLicense.checkedAt = NOW - 2 * DAY;
  polar = async () => NOT_FOUND;
  await maybeRecheckLicense(NOW);
  assert.equal(store.proLicense.status, "invalid");
});

test("the daily re-check sends one request, and none when it is not due", async () => {
  store.proLicense = { ...activeLicense(), checkedAt: NOW - 2 * DAY };
  polar = async () => grantedAnswer();
  await Promise.all([maybeRecheckLicense(NOW), maybeRecheckLicense(NOW)]);
  assert.equal(fetchCalls.length, 1);
  assert.equal(store.proLicense.validatedAt, NOW);
  await maybeRecheckLicense(NOW + 60_000);
  assert.equal(fetchCalls.length, 1);
});

test("Check again is limited to one request a minute and can restore Pro", async () => {
  const T = NOW + 40 * DAY; // its own time, clear of any earlier manual check
  store.proLicense = { ...activeLicense(), validatedAt: T - 20 * DAY, checkedAt: T - 3 * DAY };
  assert.equal((await handleProMessage({ type: "PRO_GET" }, T)).active, false);
  polar = async () => ({ status: 503, json: {} });
  let r = await handleProMessage({ type: "PRO_RECHECK" }, T);
  assert.equal(r.ok, false);
  assert.equal(fetchCalls.length, 1);
  r = await handleProMessage({ type: "PRO_RECHECK" }, T + 5_000);
  assert.match(r.message, /moment ago/);
  assert.equal(fetchCalls.length, 1);
  polar = async () => grantedAnswer();
  r = await handleProMessage({ type: "PRO_RECHECK" }, T + 61_000);
  assert.equal(r.ok, true);
  assert.equal(r.status.active, true);
  assert.equal(fetchCalls.length, 2);
});

test("removing a key with an activation frees its seat at Polar", async () => {
  store.proLicense = { ...activeLicense(), activationId: "act-9" };
  polar = async () => ({ status: 204 });
  await handleProMessage({ type: "PRO_REMOVE_LICENSE" }, NOW);
  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0].url, /\/deactivate$/);
  assert.equal(JSON.parse(fetchCalls[0].init.body).activation_id, "act-9");
  assert.equal("proLicense" in store, false);
});

// Restore the real configuration for anything that runs after this file.
after(() => setProConfigForTests());

test("Check again and the daily re-check at the same time send one request", async () => {
  store.proLicense = { ...activeLicense(), checkedAt: NOW - 2 * DAY };
  polar = async () => grantedAnswer();
  const [, manual] = await Promise.all([maybeRecheckLicense(NOW), handleProMessage({ type: "PRO_RECHECK" }, NOW)]);
  assert.equal(fetchCalls.length, 1);
  assert.match(manual.message, /moment ago/);
  assert.equal(store.proLicense.validatedAt, NOW);
});

test("Remove key and the daily re-check at the same time leave no license behind", async () => {
  for (const order of ["recheck-first", "remove-first"]) {
    store = {};
    fetchCalls = [];
    store.proLicense = { ...activeLicense(), checkedAt: NOW - 2 * DAY };
    polar = async () => grantedAnswer();
    const ops = [() => maybeRecheckLicense(NOW), () => handleProMessage({ type: "PRO_REMOVE_LICENSE" }, NOW)];
    if (order === "remove-first") ops.reverse();
    await Promise.all(ops.map((op) => op()));
    assert.equal("proLicense" in store, false, order);
    assert.ok(fetchCalls.length <= 1, `${order}: ${fetchCalls.length} requests`);
  }
});

test("Check again right after an activation sends nothing", async () => {
  polar = async () => grantedAnswer();
  await handleProMessage({ type: "PRO_ACTIVATE", key: "KEY-NEW" }, NOW);
  assert.equal(fetchCalls.length, 1);
  const r = await handleProMessage({ type: "PRO_RECHECK" }, NOW + 10_000);
  assert.match(r.message, /moment ago/);
  assert.equal(fetchCalls.length, 1);
});

test("the Check again limit is stored, so it survives the worker restarting", async () => {
  // Only stored state: as a fresh worker would see it after a failed attempt.
  store.proLicense = { ...activeLicense(), validatedAt: NOW - 20 * DAY, checkedAt: NOW - 5_000 };
  const r = await handleProMessage({ type: "PRO_RECHECK" }, NOW);
  assert.match(r.message, /moment ago/);
  assert.equal(fetchCalls.length, 0);
});

test("Retry-After from Polar is stored and stops both background and manual checks", async () => {
  store.proLicense = { ...activeLicense(), checkedAt: NOW - 2 * DAY };
  polar = async () => ({ status: 429, json: {}, headers: { "retry-after": "900" } });
  await maybeRecheckLicense(NOW);
  assert.equal(store.proLicense.retryAfterUntil, NOW + 900_000);
  assert.equal(store.proLicense.status, "active");
  assert.equal(fetchCalls.length, 1);
  await maybeRecheckLicense(NOW + 600_000); // still inside the wait
  assert.equal(fetchCalls.length, 1);
  const calls = fetchCalls.length;
  store.proLicense.retryAfterUntil = NOW + 3 * DAY;
  store.proLicense.checkedAt = NOW;
  await maybeRecheckLicense(NOW + 2 * DAY);
  const manual = await handleProMessage({ type: "PRO_RECHECK" }, NOW + 2 * DAY);
  assert.equal(fetchCalls.length, calls);
  assert.match(manual.message, /wait/);
});

test("the background re-check never claims a seat", async () => {
  store.proLicense = { ...activeLicense(), checkedAt: NOW - 2 * DAY }; // no activation id
  polar = async () => grantedAnswer({ limit_activations: 5 });
  await maybeRecheckLicense(NOW);
  assert.equal(fetchCalls.some((c) => c.url.endsWith("/activate")), false);
  assert.equal(store.proLicense.status, "invalid");
});

test("re-entering the stored key that is now for another product records it as invalid", async () => {
  store.proLicense = activeLicense();
  polar = async () => ({ status: 200, json: { benefit_id: "cccccccc-3333-4333-8333-cccccccccccc", status: "granted" } });
  const r = await handleProMessage({ type: "PRO_ACTIVATE", key: "KEY-1" }, NOW);
  assert.equal(r.reason, "wrong_product");
  assert.equal(store.proLicense.status, "invalid");
  assert.equal(store.proLicense.invalidSince, NOW);
  assert.equal(r.status.licenseState, "invalid");
});

test("switching to a new key stores it before releasing the old seat", async () => {
  store.proLicense = { ...activeLicense(), activationId: "act-old" };
  let storedAtRelease = null;
  polar = async (url) => {
    if (url.endsWith("/deactivate")) {
      storedAtRelease = store.proLicense?.key;
      return { status: 204 };
    }
    return grantedAnswer();
  };
  const r = await handleProMessage({ type: "PRO_ACTIVATE", key: "KEY-2" }, NOW);
  assert.equal(r.ok, true);
  assert.equal(storedAtRelease, "KEY-2");
});

test("an expired key is not reported as unlocked", async () => {
  polar = async () => grantedAnswer({ expires_at: "2026-11-01T00:00:00Z" });
  const r = await handleProMessage({ type: "PRO_ACTIVATE", key: "KEY-OLD" }, NOW);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "expired");
  assert.equal(r.status.active, false);
});

test("PRO_GET names the state: paused, expired and invalid are told apart", async () => {
  store.proLicense = { ...activeLicense(), validatedAt: NOW - 15 * DAY };
  assert.equal((await handleProMessage({ type: "PRO_GET" }, NOW)).licenseState, "paused");
  store.proLicense = { ...activeLicense(), expiresAt: NOW - DAY };
  const exp = await handleProMessage({ type: "PRO_GET" }, NOW);
  assert.equal(exp.licenseState, "expired");
  assert.equal(exp.licenseExpiresAt, NOW - DAY);
  store.proLicense = { ...activeLicense(), status: "invalid", invalidSince: NOW };
  assert.equal((await handleProMessage({ type: "PRO_GET" }, NOW)).licenseState, "invalid");
  store.proLicense = activeLicense();
  assert.equal((await handleProMessage({ type: "PRO_GET" }, NOW)).licenseState, "active");
  delete store.proLicense;
  assert.equal((await handleProMessage({ type: "PRO_GET" }, NOW)).licenseState, "none");
});

test("while paused, the alarm retries about every 30 minutes, not every 3", async () => {
  store.proLicense = { ...activeLicense(), validatedAt: NOW - 15 * DAY, checkedAt: NOW - DAY };
  polar = async () => ({ status: 503, json: {} });
  for (let t = NOW; t < NOW + 60 * 60000; t += 3 * 60000) await maybeRecheckLicense(t);
  assert.equal(fetchCalls.length, 2); // at NOW and NOW + 30 min
});

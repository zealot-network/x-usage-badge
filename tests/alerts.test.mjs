import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_ALERT_SETTINGS,
  MIN_SPIKE_BASELINE_DAYS,
  normalizeAlertSettings,
  evaluateAlerts,
  buildWebhookRequest,
} from "../pro/alerts.js";

const DAY = 86400000;
const NOW = Date.UTC(2026, 10, 13, 12, 0, 0); // 2026-11-13T12:00Z
const CYCLE_END = Date.UTC(2026, 10, 22, 0, 0, 0); // 8.5 days out -> "9 days left"
const NEXT_CYCLE_END = Date.UTC(2026, 11, 22, 0, 0, 0);

// Invented sample account, healthy by default.
function makeState(overrides = {}) {
  const base = {
    account: { id: "acct_sample", name: "Sample Co" },
    credits: { balanceUsd: 40, freeBalanceUsd: 0, freeExpiresAt: null },
    spend: { usedUsd: 10, limitUsd: 50, remainingUsd: 40, utilization: 20, overLimit: false },
    autoRecharge: { enabled: false, thresholdUsd: 0, status: "off" },
    billingCycleStart: CYCLE_END - 30 * DAY,
    billingCycleEnd: CYCLE_END,
  };
  return {
    ...base,
    ...overrides,
    credits: { ...base.credits, ...(overrides.credits || {}) },
    spend: { ...base.spend, ...(overrides.spend || {}) },
    autoRecharge: { ...base.autoRecharge, ...(overrides.autoRecharge || {}) },
  };
}

function withSpend(usedUsd, limitUsd = 50, extra = {}) {
  return makeState({
    spend: {
      usedUsd,
      limitUsd,
      utilization: limitUsd ? (usedUsd / limitUsd) * 100 : null,
      overLimit: limitUsd ? usedUsd > limitUsd : false,
    },
    ...extra,
  });
}

function run(next, opts = {}) {
  return evaluateAlerts({ prev: null, next, forecast: null, settings: null, fired: null, now: NOW, ...opts });
}

const kinds = (result) => result.alerts.map((a) => a.kind);

// ─── Settings ───────────────────────────────────────────────────────────────

test("defaults match the spec", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(DEFAULT_ALERT_SETTINGS)), {
    enabled: true,
    spendThresholds: [50, 80, 100],
    lowBalanceUsd: 5,
    outOfCredits: true,
    overCap: true,
    freeCreditExpiryDays: 7,
    forecastCapWarning: true,
    spikeMultiplier: 3,
    webhookUrl: "",
  });
});

test("normalizeAlertSettings returns defaults for missing or junk input", () => {
  const expected = JSON.parse(JSON.stringify(DEFAULT_ALERT_SETTINGS));
  for (const raw of [undefined, null, 42, "nope", []]) {
    assert.deepEqual(normalizeAlertSettings(raw), expected);
  }
  // A fresh array each time, so callers cannot corrupt the defaults.
  assert.notEqual(normalizeAlertSettings(null).spendThresholds, DEFAULT_ALERT_SETTINGS.spendThresholds);
});

test("normalizeAlertSettings sanitizes thresholds", () => {
  const s = normalizeAlertSettings({
    spendThresholds: [90, "75", -10, 0, 0.4, 501, "abc", null, NaN, 90, 25, 500, 1],
  });
  assert.deepEqual(s.spendThresholds, [1, 25, 75, 90, 500]);

  assert.deepEqual(
    normalizeAlertSettings({ spendThresholds: [10, 20, 30, 40, 50, 60, 70, 80] }).spendThresholds,
    [10, 20, 30, 40, 50, 60]
  );
  assert.deepEqual(normalizeAlertSettings({ spendThresholds: [] }).spendThresholds, []);
  assert.deepEqual(normalizeAlertSettings({ spendThresholds: "80" }).spendThresholds, [50, 80, 100]);
});

test("normalizeAlertSettings sanitizes numbers, booleans and the webhook URL", () => {
  const s = normalizeAlertSettings({
    enabled: "yes",
    outOfCredits: false,
    lowBalanceUsd: -3,
    spikeMultiplier: 1.1,
    freeCreditExpiryDays: "14",
    webhookUrl: "http://example.com/hook",
  });
  assert.equal(s.enabled, true);
  assert.equal(s.outOfCredits, false);
  assert.equal(s.lowBalanceUsd, 0);
  assert.equal(s.spikeMultiplier, 1.5);
  assert.equal(s.freeCreditExpiryDays, 14);
  assert.equal(s.webhookUrl, "");

  assert.equal(normalizeAlertSettings({ spikeMultiplier: 0 }).spikeMultiplier, 0);
  assert.equal(normalizeAlertSettings({ spikeMultiplier: -2 }).spikeMultiplier, 3);
  assert.equal(normalizeAlertSettings({ spikeMultiplier: "x" }).spikeMultiplier, 3);
  assert.equal(normalizeAlertSettings({ spikeMultiplier: 4 }).spikeMultiplier, 4);
  assert.equal(normalizeAlertSettings({ lowBalanceUsd: "abc" }).lowBalanceUsd, 5);
  assert.equal(
    normalizeAlertSettings({ webhookUrl: "  https://example.com/hook  " }).webhookUrl,
    "https://example.com/hook"
  );
  for (const bad of ["javascript:alert(1)", "not a url", 12, null, "ftp://example.com"]) {
    assert.equal(normalizeAlertSettings({ webhookUrl: bad }).webhookUrl, "");
  }
});

// ─── Spend thresholds and cap ───────────────────────────────────────────────

test("healthy state raises nothing", () => {
  const r = run(makeState());
  assert.deepEqual(r.alerts, []);
  assert.deepEqual(r.fired, {});
});

test("crossing a threshold raises it once with dollar figures", () => {
  const next = withSpend(40.12);
  const first = run(next);
  assert.equal(first.alerts.length, 1);
  const [a] = first.alerts;
  assert.equal(a.kind, "spend_threshold");
  assert.equal(a.severity, "warning");
  assert.equal(a.title, "X API: 80% of spend cap used");
  assert.equal(a.message, "$40.12 of $50.00 this cycle. 9 days left.");
  assert.equal(a.key, `spend:${CYCLE_END}:80`);

  // 50 was crossed at the same time: marked fired, not raised.
  assert.ok(first.fired[`spend:${CYCLE_END}:50`]);
  assert.ok(first.fired[`spend:${CYCLE_END}:80`]);
  assert.equal(first.fired[`spend:${CYCLE_END}:100`], undefined);

  const second = run(next, { prev: next, fired: first.fired, now: NOW + 180000 });
  assert.deepEqual(second.alerts, []);
  assert.deepEqual(second.fired, first.fired);
});

test("exactly at a threshold counts, despite float noise", () => {
  const r = run(withSpend(40, 50));
  assert.equal(r.alerts[0].title, "X API: 80% of spend cap used");
  // 0.07 / 0.1 * 100 is 70.00000000000001 or just under, depending on the math.
  const r2 = run(withSpend(0.07, 0.1), { settings: { spendThresholds: [70] } });
  assert.equal(r2.alerts.length, 1);
});

test("thresholds are raised in turn as spend climbs", () => {
  let r = run(withSpend(26));
  assert.equal(r.alerts[0].title, "X API: 50% of spend cap used");
  assert.equal(r.alerts[0].severity, "info");

  r = run(withSpend(41), { fired: r.fired });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].title, "X API: 80% of spend cap used");

  r = run(withSpend(50), { fired: r.fired });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].title, "X API: 100% of spend cap used");
  assert.equal(r.alerts[0].severity, "critical");

  r = run(withSpend(50), { fired: r.fired });
  assert.deepEqual(r.alerts, []);
});

test("no cap set raises no spend alerts", () => {
  const next = makeState({
    spend: { usedUsd: 900, limitUsd: null, utilization: null, overLimit: false },
  });
  const r = run(next, {
    forecast: { willHitCap: true, confidence: "ok", projectedCycleSpendUsd: 2000 },
  });
  assert.deepEqual(r.alerts, []);
  assert.deepEqual(r.fired, {});
});

test("over cap is critical, once per cycle, and swallows the threshold alert", () => {
  const next = withSpend(52.1);
  const first = run(next);
  assert.deepEqual(kinds(first), ["over_cap"]);
  const [a] = first.alerts;
  assert.equal(a.severity, "critical");
  assert.equal(a.title, "X API: over spend cap");
  assert.equal(
    a.message,
    "$52.10 of $50.00 this cycle. Requests are blocked until the next cycle. 9 days left."
  );
  for (const t of [50, 80, 100]) assert.ok(first.fired[`spend:${CYCLE_END}:${t}`]);
  assert.ok(first.fired[`overcap:${CYCLE_END}`]);

  assert.deepEqual(run(next, { fired: first.fired }).alerts, []);
});

test("over cap follows the overLimit flag and can be switched off", () => {
  const flagged = makeState({ spend: { usedUsd: null, limitUsd: 50, utilization: 104, overLimit: true } });
  assert.deepEqual(kinds(run(flagged)), ["over_cap"]);

  const off = run(withSpend(52.1), { settings: { overCap: false } });
  assert.deepEqual(kinds(off), ["spend_threshold"]);
  assert.equal(off.alerts[0].title, "X API: 100% of spend cap used");
});

test("a new billing cycle prunes old keys and re-arms thresholds", () => {
  const first = run(withSpend(52.1));
  assert.ok(Object.keys(first.fired).length >= 4);

  const later = NOW + 12 * DAY;
  const fresh = withSpend(5, 50, { billingCycleEnd: NEXT_CYCLE_END });
  const quiet = run(fresh, { fired: first.fired, now: later });
  assert.deepEqual(quiet.alerts, []);
  assert.deepEqual(quiet.fired, {});

  const again = run(withSpend(26, 50, { billingCycleEnd: NEXT_CYCLE_END }), {
    fired: quiet.fired,
    now: later,
  });
  assert.equal(again.alerts.length, 1);
  assert.equal(again.alerts[0].key, `spend:${NEXT_CYCLE_END}:50`);
});

// ─── Spend cap changes ──────────────────────────────────────────────────────

// Feeds states through in order, carrying the fired map; returns alert titles per step.
function replay(steps, opts = {}) {
  let fired = opts.fired ?? null;
  const titles = steps.map(([used, cap, extra = {}]) => {
    const r = run(withSpend(used, cap), { ...opts, ...extra, fired });
    fired = r.fired;
    return r.alerts.map((a) => a.title.replace("X API: ", ""));
  });
  return { titles, fired };
}

const OVER = "over spend cap";
const at = (pct) => `${pct}% of spend cap used`;
const PACE = "on pace to hit spend cap";
const HITS = { willHitCap: true, confidence: "ok", projectedCycleSpendUsd: 300 };

test("raising the cap re-arms every alert that no longer applies", () => {
  const { titles } = replay([
    [51, 50], [51, 200], [51, 200], [110, 200], [165, 200], [200, 200], [205, 200], [205, 200],
  ]);
  assert.deepEqual(titles, [[OVER], [], [], [at(50)], [at(80)], [at(100)], [OVER], []]);
});

test("a raise keeps thresholds that spend is still above", () => {
  const { titles, fired } = replay([[51, 50], [51, 60], [52, 60], [60, 60], [61, 60]]);
  assert.deepEqual(titles, [[OVER], [], [], [at(100)], [OVER]]);
  assert.deepEqual(fired[`cap:${CYCLE_END}`], { capUsd: 60, usedUsd: 61 });
  // Barely raised, with spend above the threshold both before and after.
  assert.deepEqual(replay([[85, 100], [85, 101], [86, 102]]).titles, [[at(80)], [], []]);
});

test("spend that passes the new cap or a threshold of it before the next refresh is raised", () => {
  assert.deepEqual(replay([[51, 50], [210, 200], [260, 200]]).titles, [[OVER], [OVER], []]);
  assert.deepEqual(replay([[41, 50], [170, 200], [190, 200]]).titles, [[at(80)], [at(80)], []]);
  // Still over the new cap from before the raise: nothing new to say.
  assert.deepEqual(replay([[60, 50], [62, 55]]).titles, [[OVER], []]);
  // The same when the Console gives a percentage and no dollars.
  const pct = (utilization, limitUsd) => makeState({ spend: { usedUsd: null, limitUsd, utilization } });
  const first = run(pct(82, 50));
  assert.deepEqual(kinds(run(pct(85, 200), { fired: first.fired })), ["spend_threshold"]);
});

test("an over-limit flag left over from the old cap does not repeat the over-cap alert", () => {
  const first = run(withSpend(51));
  const stale = makeState({ spend: { usedUsd: 52, limitUsd: 200, utilization: 26, overLimit: true } });
  assert.deepEqual(run(stale, { fired: first.fired }).alerts, []);
});

test("a raise that leaves the account over the cap does not repeat the alert", () => {
  assert.deepEqual(replay([[55, 50], [55, 52], [55, 52], [55, 100], [101, 100]]).titles, [
    [OVER], [], [], [], [OVER],
  ]);
});

test("the cap can be raised twice in a cycle", () => {
  assert.deepEqual(replay([[51, 50], [51, 100], [101, 100], [101, 400], [210, 400]]).titles, [
    [OVER], [], [OVER], [], [at(50)],
  ]);
});

test("spend corrections without a cap change never repeat an alert", () => {
  assert.deepEqual(replay([[40.1, 50], [39.9, 50], [40.1, 50], [50.1, 50], [49.9, 50], [50.1, 50]]).titles, [
    [at(80)], [], [], [OVER], [], [],
  ]);
  // Float noise in the cap is not a raise.
  assert.deepEqual(replay([[40, 50], [40, 50.000001], [40.1, 50.000001]]).titles, [[at(80)], [], []]);
});

test("lowering the cap raises what it newly crosses, and raising it back re-arms", () => {
  assert.deepEqual(replay([[110, 200], [110, 120], [110, 120], [110, 200], [165, 200]]).titles, [
    [at(50)], [at(80)], [], [], [at(80)],
  ]);
});

test("a removed or zero cap stays quiet and is compared again once a cap returns", () => {
  for (const none of [null, 0]) {
    // The same cap comes back: nothing is repeated.
    assert.deepEqual(replay([[51, 50], [55, none], [55, 50]]).titles, [[OVER], [], []]);
    // A higher cap comes back: alerts are live again.
    assert.deepEqual(replay([[51, 50], [55, none], [55, 200], [110, 200]]).titles, [
      [OVER], [], [], [at(50)],
    ]);
  }
});

test("a raise is still noticed when spend is missing from that refresh", () => {
  const first = run(withSpend(51));
  const unknown = run(makeState({ spend: { usedUsd: null, limitUsd: 200, utilization: null } }), {
    fired: first.fired,
  });
  assert.deepEqual(unknown.alerts, []);
  assert.deepEqual(replay([[51, 200], [110, 200]], { fired: unknown.fired }).titles, [[], [at(50)]]);
});

test("a raise made while alerts are off, or the cycle end is missing, still re-arms", () => {
  const off = { settings: { enabled: false } };
  assert.deepEqual(replay([[51, 50], [51, 200, off], [110, 200]]).titles, [[OVER], [], [at(50)]]);

  const first = run(withSpend(51));
  const noCycle = run(withSpend(51, 200, { billingCycleEnd: null }), { fired: first.fired });
  assert.deepEqual(noCycle.alerts, []);
  assert.deepEqual(replay([[110, 200]], { fired: noCycle.fired }).titles, [[at(50)]]);
});

test("a raise re-arms the forecast alert once for the new cap", () => {
  const hit = { forecast: HITS };
  assert.deepEqual(replay([[20, 50, hit], [20, 50, hit], [20, 200, hit], [20, 200, hit]]).titles, [
    [PACE], [], [PACE], [],
  ]);
  // Raised past the projection: quiet until the pace picks up again.
  assert.deepEqual(replay([[20, 50, hit], [20, 500], [20, 500, hit]]).titles, [[PACE], [], [PACE]]);
  // The over-cap alert no longer holds the forecast back after a raise.
  assert.deepEqual(replay([[51, 50], [51, 200, hit]]).titles, [[OVER], [PACE]]);
});

test("a stalled forecast raises nothing and leaves the alert available", () => {
  const stalled = { forecast: { ...HITS, stalled: true } };
  const first = run(withSpend(10), stalled);
  assert.deepEqual(first.alerts, []);
  assert.deepEqual(first.fired, {});
  const resumed = run(withSpend(10), { forecast: { ...HITS, stalled: false }, fired: first.fired });
  assert.deepEqual(kinds(resumed), ["forecast_cap"]);
});

// ─── Balance ────────────────────────────────────────────────────────────────

test("out of credits is critical, raised once, even on the first run", () => {
  const next = makeState({ credits: { balanceUsd: -0.12, freeBalanceUsd: 0 } });
  const first = run(next);
  assert.deepEqual(kinds(first), ["out_of_credits"]);
  assert.equal(first.alerts[0].severity, "critical");
  assert.equal(first.alerts[0].title, "X API: out of credits");
  assert.match(first.alerts[0].message, /-\$0\.12/);
  // Low balance never rides along with out of credits.
  assert.equal(first.fired.lowbal, undefined);

  assert.deepEqual(run(next, { prev: next, fired: first.fired }).alerts, []);
});

test("free credits keep the account in credit", () => {
  const next = makeState({ credits: { balanceUsd: -1, freeBalanceUsd: 20 } });
  assert.deepEqual(run(next).alerts, []);
});

test("out of credits re-arms only after a top-up", () => {
  const empty = makeState({ credits: { balanceUsd: 0 } });
  const first = run(empty);
  assert.deepEqual(kinds(first), ["out_of_credits"]);

  const toppedUp = run(makeState({ credits: { balanceUsd: 25 } }), { prev: empty, fired: first.fired });
  assert.deepEqual(toppedUp.alerts, []);
  assert.equal(toppedUp.fired.nocredits, undefined);

  const emptyAgain = run(empty, { fired: toppedUp.fired });
  assert.deepEqual(kinds(emptyAgain), ["out_of_credits"]);
});

test("low balance warns once and re-arms above the threshold", () => {
  const low = makeState({ credits: { balanceUsd: 3.2 } });
  const first = run(low);
  assert.deepEqual(kinds(first), ["low_balance"]);
  assert.equal(first.alerts[0].severity, "warning");
  assert.equal(first.alerts[0].message, "$3.20 left, at or below your $5.00 alert level.");

  assert.deepEqual(run(makeState({ credits: { balanceUsd: 2.9 } }), { fired: first.fired }).alerts, []);

  const recovered = run(makeState({ credits: { balanceUsd: 30 } }), { fired: first.fired });
  assert.deepEqual(recovered.alerts, []);
  assert.equal(recovered.fired.lowbal, undefined);

  assert.deepEqual(kinds(run(low, { fired: recovered.fired })), ["low_balance"]);
});

test("low balance mentions auto-recharge when it is on", () => {
  const next = makeState({
    credits: { balanceUsd: 4 },
    autoRecharge: { enabled: true, thresholdUsd: 2, status: "on" },
  });
  const r = run(next);
  assert.equal(
    r.alerts[0].message,
    "$4.00 left, at or below your $5.00 alert level. Auto-recharge is on at $2.00, so a top-up should follow."
  );
});

test("low then empty raises out of credits; recovery into the low band stays quiet", () => {
  const low = run(makeState({ credits: { balanceUsd: 3 } }));
  const empty = run(makeState({ credits: { balanceUsd: 0 } }), { fired: low.fired });
  assert.deepEqual(kinds(empty), ["out_of_credits"]);

  // Starting empty, a small top-up into the low band is news.
  const startedEmpty = run(makeState({ credits: { balanceUsd: 0 } }));
  const smallTopUp = run(makeState({ credits: { balanceUsd: 2 } }), { fired: startedEmpty.fired });
  assert.deepEqual(kinds(smallTopUp), ["low_balance"]);
});

test("lowBalanceUsd 0 and outOfCredits false disable those alerts", () => {
  assert.deepEqual(run(makeState({ credits: { balanceUsd: 0.5 } }), { settings: { lowBalanceUsd: 0 } }).alerts, []);
  assert.deepEqual(run(makeState({ credits: { balanceUsd: 0 } }), { settings: { outOfCredits: false } }).alerts, []);
});

// ─── Free credit expiry ─────────────────────────────────────────────────────

test("free credits expiring soon raise one info alert per expiry", () => {
  const exp = NOW + 3 * DAY;
  const next = makeState({ credits: { balanceUsd: 40, freeBalanceUsd: 4.5, freeExpiresAt: exp } });
  const first = run(next);
  assert.deepEqual(kinds(first), ["free_credit_expiry"]);
  assert.equal(first.alerts[0].severity, "info");
  assert.equal(first.alerts[0].message, "$4.50 in free credits expires in 3 days, on 2026-11-16.");
  assert.deepEqual(run(next, { fired: first.fired }).alerts, []);

  // A new grant with a new expiry is a new alert.
  const exp2 = NOW + 5 * DAY;
  const renewed = makeState({ credits: { freeBalanceUsd: 10, freeExpiresAt: exp2 } });
  assert.deepEqual(kinds(run(renewed, { fired: first.fired })), ["free_credit_expiry"]);
});

test("free credit expiry is skipped when far off, empty, expired or disabled", () => {
  const far = makeState({ credits: { freeBalanceUsd: 5, freeExpiresAt: NOW + 30 * DAY } });
  const empty = makeState({ credits: { freeBalanceUsd: 0, freeExpiresAt: NOW + DAY } });
  const expired = makeState({ credits: { freeBalanceUsd: 5, freeExpiresAt: NOW - DAY } });
  const soon = makeState({ credits: { freeBalanceUsd: 5, freeExpiresAt: NOW + DAY } });
  assert.deepEqual(run(far).alerts, []);
  assert.deepEqual(run(empty).alerts, []);
  assert.deepEqual(run(expired).alerts, []);
  assert.deepEqual(run(soon, { settings: { freeCreditExpiryDays: 0 } }).alerts, []);
});

test("expired free-credit keys are pruned", () => {
  const exp = NOW + DAY;
  const r = run(makeState(), { fired: { [`freeexp:${exp}`]: NOW }, now: NOW + 2 * DAY });
  assert.deepEqual(r.fired, {});
});

// ─── Forecast ───────────────────────────────────────────────────────────────

const FORECAST = {
  willHitCap: true,
  capHitDate: "2026-11-20",
  projectedCycleSpendUsd: 62.4,
  confidence: "ok",
};

test("forecast cap warning is raised once per cycle", () => {
  const next = withSpend(30);
  const first = run(next, { forecast: FORECAST, fired: { [`spend:${CYCLE_END}:50`]: NOW } });
  assert.deepEqual(kinds(first), ["forecast_cap"]);
  assert.equal(first.alerts[0].severity, "warning");
  assert.equal(
    first.alerts[0].message,
    "On pace for $62.40 against a $50.00 cap. Expected to reach it on 2026-11-20."
  );
  assert.deepEqual(run(next, { forecast: FORECAST, fired: first.fired }).alerts, []);
});

test("forecast accepts an epoch capHitDate and missing projection", () => {
  const r = run(withSpend(10), {
    forecast: { willHitCap: true, confidence: "ok", capHitDate: Date.UTC(2026, 10, 19) },
  });
  assert.equal(
    r.alerts[0].message,
    "On pace to reach the $50.00 cap before the cycle ends. Expected to reach it on 2026-11-19."
  );
});

test("forecast is ignored when low confidence, not hitting, disabled or already at cap", () => {
  const next = withSpend(10);
  assert.deepEqual(run(next, { forecast: { ...FORECAST, confidence: "low" } }).alerts, []);
  assert.deepEqual(run(next, { forecast: { ...FORECAST, willHitCap: false } }).alerts, []);
  assert.deepEqual(run(next, { forecast: FORECAST, settings: { forecastCapWarning: false } }).alerts, []);
  assert.deepEqual(run(next, { forecast: "soon" }).alerts, []);

  // 100 threshold already fired this cycle.
  const fired100 = { [`spend:${CYCLE_END}:100`]: NOW };
  assert.deepEqual(run(next, { forecast: FORECAST, fired: fired100 }).alerts, []);
  const firedOver = { [`overcap:${CYCLE_END}`]: NOW };
  assert.deepEqual(run(next, { forecast: FORECAST, fired: firedOver }).alerts, []);

  // Reaching the cap in this same evaluation suppresses it too.
  assert.deepEqual(kinds(run(withSpend(50), { forecast: FORECAST })), ["spend_threshold"]);
  assert.deepEqual(kinds(run(withSpend(55), { forecast: FORECAST })), ["over_cap"]);
});

// ─── Spend spike ────────────────────────────────────────────────────────────

function daily(todayUsd, prior = [2, 3, 4]) {
  const rows = prior.map((usd, i) => ({
    date: new Date(NOW - (prior.length - i) * DAY).toISOString().slice(0, 10),
    usd,
  }));
  if (todayUsd != null) rows.push({ date: "2026-11-13", usd: todayUsd });
  return rows;
}

test("spend spike is raised once per UTC day", () => {
  const next = makeState({ dailySpend: daily(12.4) });
  const first = run(next);
  assert.deepEqual(kinds(first), ["spend_spike"]);
  assert.equal(first.alerts[0].severity, "warning");
  assert.equal(first.alerts[0].key, "spike:2026-11-13");
  assert.equal(first.alerts[0].message, "$12.40 so far today, 4.1x the $3.00 daily average.");

  assert.deepEqual(run(next, { fired: first.fired, now: NOW + 3600000 }).alerts, []);

  // Next day: yesterday's key is pruned and a fresh spike can fire.
  const tomorrow = NOW + DAY;
  const nextDay = makeState({
    dailySpend: [...daily(12.4), { date: "2026-11-14", usd: 40 }],
  });
  const r = run(nextDay, { fired: first.fired, now: tomorrow });
  assert.deepEqual(kinds(r), ["spend_spike"]);
  assert.deepEqual(Object.keys(r.fired), ["spike:2026-11-14"]);
});

test("spend spike needs more than $1, more than the multiplier, and a baseline", () => {
  assert.deepEqual(run(makeState({ dailySpend: daily(8.9) })).alerts, []); // under 3x of $3.00
  assert.deepEqual(run(makeState({ dailySpend: daily(0.9, [0.1, 0.1, 0.1]) })).alerts, []); // under $1
  assert.deepEqual(run(makeState({ dailySpend: daily(null) })).alerts, []); // no entry for today
  const thin = daily(50, Array(MIN_SPIKE_BASELINE_DAYS - 1).fill(1));
  assert.deepEqual(run(makeState({ dailySpend: thin })).alerts, []);
  assert.deepEqual(run(makeState({ dailySpend: daily(12.4) }), { settings: { spikeMultiplier: 0 } }).alerts, []);
  assert.deepEqual(run(makeState()).alerts, []); // no dailySpend at all
});

test("spend spike tolerates a zero baseline and junk rows", () => {
  const rows = [...daily(1.5, [0, 0, 0]), null, { date: "bad", usd: 9 }, { date: "2026-11-12" }];
  const r = run(makeState({ dailySpend: rows }));
  assert.deepEqual(kinds(r), ["spend_spike"]);
  assert.equal(r.alerts[0].message, "$1.50 so far today, against a $0.00 daily average.");
});

// ─── Cross-cutting ──────────────────────────────────────────────────────────

test("disabled settings raise nothing but still prune the fired map", () => {
  const fired = {
    [`spend:${CYCLE_END - 30 * DAY}:80`]: 1,
    [`spend:${CYCLE_END}:50`]: 2,
    "spike:2026-11-01": 3,
    nocredits: 4,
  };
  const r = run(withSpend(52.1), { settings: { enabled: false }, fired });
  assert.deepEqual(r.alerts, []);
  assert.deepEqual(r.fired, { [`spend:${CYCLE_END}:50`]: 2, [`cap:${CYCLE_END}`]: { capUsd: 50, usedUsd: 52.1 } });
});

test("several conditions at once are ordered most urgent first", () => {
  const next = withSpend(41, 50, {
    credits: { balanceUsd: 0, freeBalanceUsd: 0 },
    dailySpend: daily(12.4),
  });
  const r = run(next);
  assert.deepEqual(kinds(r), ["out_of_credits", "spend_threshold", "spend_spike"]);
  assert.deepEqual(
    r.alerts.map((a) => a.severity),
    ["critical", "warning", "warning"]
  );
});

test("inputs are never mutated and the fired map is a new object", () => {
  const fired = Object.freeze({ [`spend:${CYCLE_END}:50`]: 1 });
  const next = Object.freeze(withSpend(41));
  const settings = Object.freeze({ spendThresholds: Object.freeze([80, 50]) });
  const r = run(next, { fired, settings });
  assert.notEqual(r.fired, fired);
  assert.equal(r.alerts.length, 1);
  assert.deepEqual(Object.keys(fired), [`spend:${CYCLE_END}:50`]);
});

test("unknown fired keys are preserved, falsy ones dropped", () => {
  const r = run(makeState(), { fired: { custom: 1, stale: 0 } });
  assert.deepEqual(r.fired, { custom: 1 });
});

test("missing fields and junk arguments never throw", () => {
  const empty = { alerts: [], fired: {} };
  assert.deepEqual(evaluateAlerts(), empty);
  assert.deepEqual(evaluateAlerts({}), empty);
  assert.deepEqual(evaluateAlerts({ prev: null, next: null, forecast: null, settings: null, fired: null, now: NOW }), empty);
  assert.deepEqual(run({}), empty);
  assert.deepEqual(run({ credits: null, spend: null, autoRecharge: null, dailySpend: "x" }), empty);
  assert.deepEqual(run({ credits: { balanceUsd: NaN }, spend: { usedUsd: NaN, limitUsd: NaN } }), empty);
  assert.deepEqual(run("garbage", { fired: "garbage", settings: "garbage" }), empty);

  // An unknown balance must not read as "recovered" and re-arm the alert.
  const kept = run({}, { fired: { nocredits: 1, lowbal: 1 } });
  assert.deepEqual(kept.fired, { nocredits: 1, lowbal: 1 });
});

test("a missing clock or cycle end still yields sensible alerts", () => {
  const noCycle = run(withSpend(41, 50, { billingCycleEnd: null }));
  assert.equal(noCycle.alerts[0].message, "$41.00 of $50.00 this cycle.");
  assert.equal(noCycle.alerts[0].key, "spend:0:80");

  const noClock = run(withSpend(41), { now: NaN });
  assert.equal(noClock.alerts[0].message, "$41.00 of $50.00 this cycle.");
  assert.equal(noClock.fired[`spend:${CYCLE_END}:80`], true);

  // Unknown cycle keeps existing cycle keys rather than re-firing after a gap.
  const gap = run(makeState({ billingCycleEnd: null }), { fired: { [`spend:${CYCLE_END}:80`]: 1 } });
  assert.deepEqual(gap.fired, { [`spend:${CYCLE_END}:80`]: 1, [`cap:${CYCLE_END}`]: { capUsd: 50, usedUsd: 10 } });
});

test("one day left is singular", () => {
  const r = run(withSpend(41), { now: CYCLE_END - DAY / 2 });
  assert.equal(r.alerts[0].message, "$41.00 of $50.00 this cycle. 1 day left.");
});

// ─── Webhooks ───────────────────────────────────────────────────────────────

const ALERT = {
  key: "spend:1:80",
  kind: "spend_threshold",
  severity: "warning",
  title: "X API: 80% of spend cap used",
  message: "$40.12 of $50.00 this cycle. 9 days left.",
};

test("generic webhook gets the documented JSON body", () => {
  const req = buildWebhookRequest("https://example.com/hooks/usage", ALERT, { accountName: "Sample Co" });
  assert.equal(req.url, "https://example.com/hooks/usage");
  assert.equal(req.init.method, "POST");
  assert.deepEqual(req.init.headers, { "content-type": "application/json" });
  assert.equal(req.init.credentials, "omit");
  assert.deepEqual(JSON.parse(req.init.body), {
    source: "x-api-usage-tracker",
    kind: "spend_threshold",
    severity: "warning",
    title: ALERT.title,
    message: ALERT.message,
    account: "Sample Co",
  });

  const anon = buildWebhookRequest("https://example.com/hooks/usage", ALERT);
  assert.equal(JSON.parse(anon.init.body).account, null);
});

test("Slack webhook gets { text }", () => {
  const req = buildWebhookRequest("https://hooks.slack.com/services/T000/B000/sample", ALERT, {
    accountName: "Sample Co",
  });
  const body = JSON.parse(req.init.body);
  assert.deepEqual(Object.keys(body), ["text"]);
  assert.equal(body.text, `*${ALERT.title}*\n${ALERT.message}\nAccount: Sample Co`);
  assert.deepEqual(req.init.headers, { "content-type": "application/json" });
});

test("Discord webhook gets { content }, capped at 2000 characters", () => {
  const req = buildWebhookRequest("https://discord.com/api/webhooks/123/sample", ALERT);
  const body = JSON.parse(req.init.body);
  assert.deepEqual(Object.keys(body), ["content"]);
  assert.equal(body.content, `**${ALERT.title}**\n${ALERT.message}`);

  const sub = buildWebhookRequest("https://ptb.discord.com/api/webhooks/123/sample", ALERT);
  assert.ok("content" in JSON.parse(sub.init.body));

  const long = buildWebhookRequest("https://discord.com/api/webhooks/123/sample", {
    ...ALERT,
    message: "x".repeat(5000),
  });
  assert.equal(JSON.parse(long.init.body).content.length, 2000);
});

test("lookalike hosts get the generic body", () => {
  for (const url of ["https://evildiscord.com/hook", "https://nothooks.slack.com.example.org/hook"]) {
    const body = JSON.parse(buildWebhookRequest(url, ALERT).init.body);
    assert.equal(body.source, "x-api-usage-tracker");
  }
});

test("non-https URLs and missing alerts are rejected", () => {
  for (const url of [
    "http://example.com/hook",
    "http://hooks.slack.com/services/x",
    "ftp://example.com",
    "javascript:alert(1)",
    "example.com/hook",
    "",
    null,
    undefined,
    42,
  ]) {
    assert.equal(buildWebhookRequest(url, ALERT), null);
  }
  assert.equal(buildWebhookRequest("https://example.com/hook", null), null);
});

test("webhook requests carry no cookies or tokens", () => {
  const req = buildWebhookRequest("https://example.com/hook", ALERT, { accountName: "Sample Co" });
  assert.deepEqual(Object.keys(req.init).sort(), ["body", "credentials", "headers", "method"]);
  assert.deepEqual(Object.keys(req.init.headers), ["content-type"]);
  assert.doesNotMatch(req.init.body, /cookie|token|ct0|authorization/i);
});

// ─── Second-pass review: boundaries, hostile input, determinism ─────────────

test("review: null arguments never throw", () => {
  assert.deepEqual(evaluateAlerts(null), { alerts: [], fired: {} });
  assert.deepEqual(evaluateAlerts("x"), { alerts: [], fired: {} });
  const req = buildWebhookRequest("https://example.com/hook", ALERT, null);
  assert.equal(JSON.parse(req.init.body).account, null);
  assert.equal(JSON.parse(buildWebhookRequest("https://example.com/hook", ALERT, { accountName: 7 }).init.body).account, null);
});

test("review: normalizeAlertSettings is idempotent, fresh and drops odd numbers", () => {
  const once = normalizeAlertSettings({
    spendThresholds: [100, 80.4, "79.6", Infinity, true, {}, [90], 1e3, 500.4, 0.99],
    lowBalanceUsd: Infinity,
    spikeMultiplier: "2",
    freeCreditExpiryDays: 9999,
    webhookUrl: "HTTPS://Example.COM/hook?x=1",
    extra: "ignored",
  });
  assert.deepEqual(once.spendThresholds, [80, 100]);
  assert.equal(once.lowBalanceUsd, 5);
  assert.equal(once.spikeMultiplier, 2);
  assert.equal(once.freeCreditExpiryDays, 365);
  assert.equal(once.webhookUrl, "https://example.com/hook?x=1");
  assert.equal("extra" in once, false);
  assert.deepEqual(normalizeAlertSettings(once), once);
  assert.equal(normalizeAlertSettings({ freeCreditExpiryDays: -4 }).freeCreditExpiryDays, 0);
  assert.equal(normalizeAlertSettings({ spikeMultiplier: 1.5 }).spikeMultiplier, 1.5);
  assert.equal(normalizeAlertSettings({ spikeMultiplier: "0" }).spikeMultiplier, 0);
  assert.equal(normalizeAlertSettings({ lowBalanceUsd: 0 }).lowBalanceUsd, 0);
  // Mutating a result must not leak into the next call.
  once.spendThresholds.push(1);
  assert.deepEqual(normalizeAlertSettings(null).spendThresholds, [50, 80, 100]);
  assert.throws(() => {
    "use strict";
    DEFAULT_ALERT_SETTINGS.spendThresholds.push(1);
  });
});

test("review: webhook URLs with embedded credentials are rejected", () => {
  assert.equal(buildWebhookRequest("https://user:secret@example.com/hook", ALERT), null);
  assert.equal(buildWebhookRequest("https://hooks.slack.com@evil.example/hook", ALERT), null);
  assert.equal(normalizeAlertSettings({ webhookUrl: "https://user:secret@example.com/hook" }).webhookUrl, "");
});

test("review: just under and just over a threshold", () => {
  assert.deepEqual(run(withSpend(39.999)).alerts.map((a) => a.title), ["X API: 50% of spend cap used"]);
  assert.deepEqual(run(withSpend(24.999)).alerts, []);
  // A hair over the cap from float noise is the 100 threshold, not over cap.
  const noisy = makeState({ spend: { usedUsd: 0.1 + 0.2, limitUsd: 0.3, overLimit: false } });
  assert.deepEqual(run(noisy).alerts.map((a) => a.title), ["X API: 100% of spend cap used"]);
  assert.deepEqual(kinds(run(withSpend(50.01))), ["over_cap"]);
});

test("review: utilization is used when dollars are missing; no figures in the message", () => {
  const next = makeState({ spend: { usedUsd: null, limitUsd: 50, utilization: 83, overLimit: false } });
  const r = run(next);
  assert.equal(r.alerts[0].title, "X API: 80% of spend cap used");
  assert.equal(r.alerts[0].message, "9 days left.");
  // A zero or negative cap is "no cap".
  assert.deepEqual(run(makeState({ spend: { usedUsd: 9, limitUsd: 0 } })).alerts, []);
  assert.deepEqual(run(makeState({ spend: { usedUsd: 9, limitUsd: -5, overLimit: true } })).alerts, []);
});

test("review: thresholds above 100 fire after the cap, and over cap comes after the 100 alert", () => {
  const settings = { spendThresholds: [100, 150] };
  let r = run(withSpend(50), { settings });
  assert.deepEqual(r.alerts.map((a) => a.title), ["X API: 100% of spend cap used"]);
  r = run(withSpend(60), { settings, fired: r.fired });
  assert.deepEqual(kinds(r), ["over_cap"]);
  r = run(withSpend(76), { settings, fired: r.fired });
  assert.deepEqual(r.alerts.map((a) => a.title), ["X API: 150% of spend cap used"]);
  assert.equal(r.alerts[0].severity, "critical");
  assert.deepEqual(run(withSpend(90), { settings, fired: r.fired }).alerts, []);
});

test("review: a lower threshold added mid-cycle is marked, not announced", () => {
  const first = run(withSpend(45));
  assert.equal(first.alerts[0].title, "X API: 80% of spend cap used");
  const r = run(withSpend(45), { fired: first.fired, settings: { spendThresholds: [50, 60, 80, 100] } });
  assert.deepEqual(r.alerts, []);
  assert.ok(r.fired[`spend:${CYCLE_END}:60`]);

  // Same after over cap: adding 100 later does not announce "100%".
  const over = run(withSpend(55), { settings: { spendThresholds: [] } });
  assert.deepEqual(kinds(over), ["over_cap"]);
  assert.deepEqual(run(withSpend(55), { fired: over.fired }).alerts, []);
});

test("review: a missing cycle end for one refresh does not repeat alerts", () => {
  const first = run(withSpend(55), { forecast: null });
  const gap = run(withSpend(55, 50, { billingCycleEnd: null }), { fired: first.fired });
  assert.deepEqual(gap.alerts, []);
  assert.deepEqual(gap.fired, first.fired);

  // Unknown first, known later: the "0" keys move to the real cycle.
  const unknown = run(withSpend(41, 50, { billingCycleEnd: null }));
  assert.deepEqual(Object.keys(unknown.fired).sort(), ["cap:0", "spend:0:50", "spend:0:80"]);
  const known = run(withSpend(41), { fired: unknown.fired });
  assert.deepEqual(known.alerts, []);
  assert.deepEqual(Object.keys(known.fired).sort(), [
    `cap:${CYCLE_END}`,
    `spend:${CYCLE_END}:50`,
    `spend:${CYCLE_END}:80`,
  ]);

  // A cycle that has already ended is not adopted.
  const stale = run(withSpend(41, 50, { billingCycleEnd: null }), {
    fired: { [`spend:${NOW - DAY}:80`]: 1 },
  });
  assert.equal(stale.alerts[0].key, "spend:0:80");
});

test("review: a cycle end in seconds-old string form and a later cycle key", () => {
  const r = run(withSpend(41, 50, { billingCycleEnd: String(CYCLE_END) }));
  assert.equal(r.alerts[0].key, `spend:${CYCLE_END}:80`);
  // A key for a later cycle than the state reports is kept, not pruned.
  const future = { [`spend:${NEXT_CYCLE_END}:80`]: 1 };
  assert.deepEqual(run(makeState(), { fired: future }).fired, future);
});

test("review: money rounding at the balance boundaries", () => {
  // 0.1 + 0.2 - 0.3 is 5.5e-17 in floats: that is out of credits, not "low".
  const dust = makeState({ credits: { balanceUsd: -0.3, freeBalanceUsd: 0.1 + 0.2 } });
  const r = run(dust);
  assert.deepEqual(kinds(r), ["out_of_credits"]);
  assert.match(r.alerts[0].message, /^Balance is \$0\.00\./);

  const tiny = run(makeState({ credits: { balanceUsd: -0.001 } }));
  assert.match(tiny.alerts[0].message, /^Balance is \$0\.00\./);

  assert.deepEqual(kinds(run(makeState({ credits: { balanceUsd: 5 } }))), ["low_balance"]);
  assert.deepEqual(run(makeState({ credits: { balanceUsd: 5.01 } })).alerts, []);
  assert.deepEqual(kinds(run(makeState({ credits: { balanceUsd: 0.01 } }))), ["low_balance"]);
  // Numeric strings from storage are read as numbers.
  assert.deepEqual(kinds(run(makeState({ credits: { balanceUsd: "3.5", freeBalanceUsd: "0" } }))), ["low_balance"]);
  // Free credits alone, with no prepaid figure, leave the balance unknown.
  assert.deepEqual(run(makeState({ credits: { balanceUsd: null, freeBalanceUsd: 0 } })).alerts, []);
});

test("review: low balance auto-recharge wording without a threshold figure", () => {
  const next = makeState({ credits: { balanceUsd: 4 }, autoRecharge: { enabled: null, thresholdUsd: null, status: "on" } });
  assert.equal(
    run(next).alerts[0].message,
    "$4.00 left, at or below your $5.00 alert level. Auto-recharge is on, so a top-up should follow."
  );
  const byThreshold = makeState({ credits: { balanceUsd: 4 }, autoRecharge: { enabled: null, thresholdUsd: 10, status: null } });
  assert.match(run(byThreshold).alerts[0].message, /Auto-recharge is on at \$10\.00/);
});

test("review: raising lowBalanceUsd re-evaluates against the new level", () => {
  const first = run(makeState({ credits: { balanceUsd: 8 } }), { settings: { lowBalanceUsd: 10 } });
  assert.deepEqual(kinds(first), ["low_balance"]);
  // Back at the default level of 5, $8 is healthy and the key is released.
  assert.deepEqual(run(makeState({ credits: { balanceUsd: 8 } }), { fired: first.fired }).fired, {});
});

test("review: free credit expiry boundaries", () => {
  const at = (ms, days) =>
    run(makeState({ credits: { freeBalanceUsd: 2, freeExpiresAt: ms } }), days == null ? {} : { settings: { freeCreditExpiryDays: days } });
  assert.deepEqual(kinds(at(NOW + 7 * DAY)), ["free_credit_expiry"]); // exactly on the window edge
  assert.deepEqual(at(NOW + 7 * DAY + 1).alerts, []);
  assert.deepEqual(at(NOW).alerts, []); // already expired this instant
  assert.match(at(NOW + 1).alerts[0].message, /expires in less than a day, on 2026-11-13\./);
  assert.match(at(NOW + DAY).alerts[0].message, /expires in 1 day, on 2026-11-14\./);
  assert.match(at(NOW + DAY + 1).alerts[0].message, /expires in 2 days, on 2026-11-14\./);
  // A balance of zero or a missing clock skips it.
  assert.deepEqual(run(makeState({ credits: { freeBalanceUsd: 2, freeExpiresAt: NOW + DAY } }), { now: undefined }).alerts, []);
  assert.deepEqual(run(makeState({ credits: { freeBalanceUsd: -1, freeExpiresAt: NOW + DAY } })).alerts, []);
});

test("review: forecast accepts ISO timestamps and ignores junk dates", () => {
  const iso = run(withSpend(10), { forecast: { ...FORECAST, capHitDate: "2026-11-20T04:00:00.000Z" } });
  assert.match(iso.alerts[0].message, /Expected to reach it on 2026-11-20\.$/);
  const epochString = run(withSpend(10), { forecast: { ...FORECAST, capHitDate: String(Date.UTC(2026, 10, 19)) } });
  assert.match(epochString.alerts[0].message, /on 2026-11-19\.$/);
  const junk = run(withSpend(10), { forecast: { ...FORECAST, capHitDate: "soon", projectedCycleSpendUsd: "n/a" } });
  assert.equal(junk.alerts[0].message, "On pace to reach the $50.00 cap before the cycle ends.");
  // Truthy-but-not-true flags do not count.
  assert.deepEqual(run(withSpend(10), { forecast: { ...FORECAST, willHitCap: "yes" } }).alerts, []);
  assert.deepEqual(run(withSpend(10), { forecast: { ...FORECAST, confidence: "OK" } }).alerts, []);
});

test("review: forecast rides alongside a sub-100 threshold but not a custom 100+ one", () => {
  const both = run(withSpend(41), { forecast: FORECAST });
  assert.deepEqual(kinds(both), ["spend_threshold", "forecast_cap"]);
  const fired = { [`spend:${CYCLE_END}:120`]: 1 };
  assert.deepEqual(run(withSpend(10), { forecast: FORECAST, fired }).alerts, []);
  // A new cycle re-arms the forecast.
  const next = run(withSpend(10, 50, { billingCycleEnd: NEXT_CYCLE_END }), {
    forecast: FORECAST,
    fired: both.fired,
    now: NOW + 12 * DAY,
  });
  assert.deepEqual(kinds(next), ["forecast_cap"]);
  assert.deepEqual(Object.keys(next.fired).sort(), [`cap:${NEXT_CYCLE_END}`, `forecast:${NEXT_CYCLE_END}`]);
});

test("review: spike uses the UTC day at both edges of midnight", () => {
  const rows = [
    { date: "2026-11-10", usd: 1 },
    { date: "2026-11-11", usd: 1 },
    { date: "2026-11-12", usd: 1 },
    { date: "2026-11-13", usd: 9 },
    { date: "2026-11-14", usd: 0.2 },
  ];
  const lastMs = run(makeState({ dailySpend: rows }), { now: Date.UTC(2026, 10, 13, 23, 59, 59, 999) });
  assert.equal(lastMs.alerts[0].key, "spike:2026-11-13");
  // One millisecond later it is the 14th: the 13th becomes baseline, 0.2 is no spike.
  const firstMs = run(makeState({ dailySpend: rows }), {
    now: Date.UTC(2026, 10, 14, 0, 0, 0, 0),
    fired: lastMs.fired,
  });
  assert.deepEqual(firstMs.alerts, []);
  assert.deepEqual(firstMs.fired, {});
});

test("review: spike boundaries, order, duplicates and bad values", () => {
  const base = [
    { date: "2026-11-12", usd: 2 },
    { date: "2026-11-10", usd: 2 },
    { date: "2026-11-11", usd: 2 },
  ];
  const spike = (today, extra = [], settings) =>
    run(makeState({ dailySpend: [{ date: "2026-11-13", usd: today }, ...base, ...extra] }), settings ? { settings } : {});
  assert.deepEqual(spike(6).alerts, []); // exactly 3x is not "exceeds"
  assert.deepEqual(kinds(spike(6.01)), ["spend_spike"]);
  assert.deepEqual(kinds(spike(3.01, [], { spikeMultiplier: 0.2 })), ["spend_spike"]); // clamped to 1.5x
  assert.deepEqual(spike(2.99, [], { spikeMultiplier: 0.2 }).alerts, []);
  // Future days, negative values and impossible numbers are ignored.
  const noisy = [{ date: "2026-11-20", usd: 500 }, { date: "2026-11-09", usd: -900 }, { date: "2026-11-08", usd: Infinity }];
  assert.deepEqual(spike(6).alerts, spike(6, noisy).alerts);
  assert.equal(spike(7, noisy).alerts[0].message, "$7.00 so far today, 3.5x the $2.00 daily average.");
  // A repeated date is one day, not two: two rows on one day cannot fake a baseline.
  const thin = [
    { date: "2026-11-12", usd: 1 },
    { date: "2026-11-12", usd: 1 },
    { date: "2026-11-11", usd: 1 },
    { date: "2026-11-13", usd: 50 },
  ];
  assert.deepEqual(run(makeState({ dailySpend: thin })).alerts, []);
  // Exactly $1 today is not "exceeds $1".
  const cheap = [...daily(null, [0, 0, 0]), { date: "2026-11-13", usd: 1 }];
  assert.deepEqual(run(makeState({ dailySpend: cheap })).alerts, []);
  // A sub-cent average does not print a silly ratio.
  const dust = run(makeState({ dailySpend: daily(2, [0.001, 0.001, 0.001]) }));
  assert.equal(dust.alerts[0].message, "$2.00 so far today, against a $0.00 daily average.");
});

test("review: a very large dailySpend array is handled", () => {
  const rows = [];
  for (let i = 0; i < 200000; i++) rows.push({ date: "2026-11-0" + ((i % 9) + 1), usd: 0.01 });
  rows.push({ date: "2026-11-13", usd: 5000000.005 });
  const r = run(makeState({ dailySpend: rows }));
  assert.deepEqual(kinds(r), ["spend_spike"]);
  assert.match(r.alerts[0].message, /^\$5000000\.0[01] so far today/);
});

test("review: hostile fired maps and state strings", () => {
  const fired = JSON.parse('{"__proto__": {"nocredits": 1, "lowbal": 1}, "spend:x:80": 1, "spike:not-a-date": 1, "freeexp:abc": 1, "constructor": 1}');
  const r = run(makeState({ credits: { balanceUsd: 0 } }), { fired });
  assert.deepEqual(kinds(r), ["out_of_credits"]);
  assert.equal(Object.getPrototypeOf(r.fired), Object.prototype);
  assert.equal(Object.hasOwn(r.fired, "__proto__"), false);

  const hostile = {
    account: { name: "<script>" },
    credits: { balanceUsd: "1e999", freeBalanceUsd: {} },
    spend: { usedUsd: [], limitUsd: "0x32", utilization: "abc", overLimit: "true" },
    autoRecharge: "on",
    billingCycleEnd: "tomorrow",
    dailySpend: [1, "x", [], { date: 20261113, usd: 99 }, { date: "2026-11-13", usd: {} }],
  };
  assert.doesNotThrow(() => run(hostile, { forecast: { willHitCap: true, confidence: "ok", capHitDate: {} } }));
});

test("review: evaluation is deterministic and leaves every input untouched", () => {
  const deepFreeze = (o) => {
    for (const v of Object.values(o)) if (v && typeof v === "object") deepFreeze(v);
    return Object.freeze(o);
  };
  const args = () =>
    deepFreeze({
      prev: makeState(),
      next: withSpend(41, 50, {
        credits: { balanceUsd: 3, freeBalanceUsd: 1, freeExpiresAt: NOW + 2 * DAY },
        dailySpend: daily(12.4),
      }),
      forecast: { ...FORECAST },
      settings: { spendThresholds: [80, 50, 100], webhookUrl: "https://example.com/h" },
      fired: { [`spend:${CYCLE_END - 40 * DAY}:50`]: 1, "spike:2026-11-01": 1 },
      now: NOW,
    });
  const a = evaluateAlerts(args());
  const b = evaluateAlerts(args());
  assert.deepEqual(a, b);
  assert.deepEqual(kinds(a), ["low_balance", "spend_threshold", "forecast_cap", "spend_spike", "free_credit_expiry"]);
  for (const alert of a.alerts) {
    assert.deepEqual(Object.keys(alert), ["key", "kind", "severity", "title", "message"]);
    assert.ok(a.fired[alert.key]);
    assert.ok(alert.title.startsWith("X API: "));
    assert.ok(alert.message.length > 0 && alert.message.length < 160);
  }
  // prev plays no part: de-duplication is carried by the fired map alone.
  const { prev, ...rest } = args();
  assert.deepEqual(evaluateAlerts({ ...rest, prev: null }), a);
  // Everything fired: a second pass with the returned map is silent and stable.
  const again = evaluateAlerts({ ...args(), fired: a.fired, now: NOW + 60000 });
  assert.deepEqual(again.alerts, []);
  assert.deepEqual(again.fired, a.fired);
});

test("review: each alert can be switched off on its own", () => {
  const next = withSpend(55, 50, {
    credits: { balanceUsd: 0, freeBalanceUsd: 0 },
    dailySpend: daily(12.4),
  });
  const off = {
    spendThresholds: [],
    overCap: false,
    outOfCredits: false,
    lowBalanceUsd: 0,
    freeCreditExpiryDays: 0,
    forecastCapWarning: false,
    spikeMultiplier: 0,
  };
  assert.deepEqual(run(next, { settings: off, forecast: FORECAST }), { alerts: [], fired: {} });
});

test("review: webhook host matching edge cases", () => {
  const bodyOf = (url, alert = ALERT, opts) => JSON.parse(buildWebhookRequest(url, alert, opts).init.body);
  assert.ok("text" in bodyOf("https://HOOKS.SLACK.COM/services/T/B/x"));
  assert.ok("text" in bodyOf("https://hooks.slack.com./services/T/B/x"));
  assert.ok("content" in bodyOf("https://discordapp.com/api/webhooks/1/x"));
  assert.ok("content" in bodyOf("https://discord.com:443/api/webhooks/1/x"));
  for (const url of [
    "https://slack.com/hook",
    "https://example.com/hooks.slack.com",
    "https://example.com/?to=discord.com",
    "https://discord.com.evil.example/hook",
    "https://xhooks.slack.com/hook",
  ]) {
    assert.equal(bodyOf(url).source, "x-api-usage-tracker");
  }
  // The query string and path of the user's URL are preserved exactly.
  assert.equal(
    buildWebhookRequest("https://example.com/a%20b?x=1&y=%2F#frag", ALERT).url,
    "https://example.com/a%20b?x=1&y=%2F#frag"
  );
});

test("review: webhook bodies survive hostile and missing text", () => {
  const bodyOf = (url, alert, opts) => JSON.parse(buildWebhookRequest(url, alert, opts).init.body);
  const nasty = 'Evil "Co"\n\r\t<!channel> & @everyone \u0000' + "z".repeat(500);

  const generic = bodyOf("https://example.com/h", ALERT, { accountName: nasty });
  assert.equal(generic.account.length, 100);
  assert.doesNotMatch(generic.account, /[\u0000-\u001f]/);

  const slack = bodyOf("https://hooks.slack.com/services/T/B/x", ALERT, { accountName: nasty });
  assert.doesNotMatch(slack.text, /<!channel>/);
  assert.match(slack.text, /&lt;!channel&gt; &amp; /);
  assert.equal(slack.text.split("\n").length, 3);

  const discord = bodyOf("https://discord.com/api/webhooks/1/x", ALERT, { accountName: nasty });
  assert.doesNotMatch(discord.content, /@everyone/);
  assert.equal(discord.content.split("\n").length, 3);

  // Whitespace-only names count as none; partial alerts still build.
  assert.equal(bodyOf("https://example.com/h", ALERT, { accountName: "  \n " }).account, null);
  assert.deepEqual(bodyOf("https://example.com/h", {}), {
    source: "x-api-usage-tracker",
    kind: null,
    severity: null,
    title: "",
    message: "",
    account: null,
  });
  assert.equal(buildWebhookRequest("https://example.com/h", "alert"), null);
  // The same input always builds the same request.
  assert.deepEqual(
    buildWebhookRequest("https://example.com/h", ALERT, { accountName: "Sample Co" }),
    buildWebhookRequest("https://example.com/h", ALERT, { accountName: "Sample Co" })
  );
});

test("review: the module exports exactly the specified API plus one constant", async () => {
  const mod = await import("../pro/alerts.js");
  assert.deepEqual(Object.keys(mod).sort(), [
    "DEFAULT_ALERT_SETTINGS",
    "MIN_SPIKE_BASELINE_DAYS",
    "buildWebhookRequest",
    "evaluateAlerts",
    "normalizeAlertSettings",
  ]);
  assert.equal(Object.isFrozen(DEFAULT_ALERT_SETTINGS), true);
});

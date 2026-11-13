import { test } from "node:test";
import assert from "node:assert/strict";
import { computeForecast, describeForecast } from "../pro/forecast.js";

const DAY = 86400000;
const TODAY = "2026-11-13";
const NOW = Date.UTC(2026, 10, 13, 12, 0, 0); // noon UTC
const CYCLE_START = Date.UTC(2026, 10, 1);

// Consecutive days ending yesterday, oldest first.
function history(values, today = TODAY) {
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  return values.map((usd, i) => ({
    date: new Date(todayMs - (values.length - i) * DAY).toISOString().slice(0, 10),
    usd,
  }));
}

function base(overrides = {}) {
  return {
    dailySpend: history([2, 3, 4, 3, 2, 3, 4]),
    today: TODAY,
    now: NOW,
    cycleStart: CYCLE_START,
    cycleEnd: NOW + 10 * DAY,
    spentUsd: 30,
    capUsd: 100,
    balanceUsd: 12,
    autoRecharge: { enabled: false, thresholdUsd: 0 },
    ...overrides,
  };
}

function near(actual, expected, msg) {
  assert.ok(Math.abs(actual - expected) < 1e-9, msg || `${actual} is not close to ${expected}`);
}

test("no data returns confidence none with nulls and no lines", () => {
  for (const input of [undefined, null, {}, { dailySpend: [], today: TODAY, now: NOW }, { dailySpend: null }]) {
    const f = computeForecast(input);
    assert.equal(f.confidence, "none");
    assert.equal(f.burnPerDayUsd, null);
    assert.equal(f.basisDays, 0);
    assert.equal(f.projectedCycleSpendUsd, null);
    assert.equal(f.capHitDate, null);
    assert.equal(f.capHitInDays, null);
    assert.equal(f.creditsEmptyDate, null);
    assert.equal(f.creditsEmptyInDays, null);
    assert.equal(f.willHitCap, false);
    assert.equal(f.willRunOutBeforeCycleEnd, false);
    assert.equal(f.stalled, false);
    assert.deepEqual(describeForecast(f, {}), []);
  }
  assert.deepEqual(describeForecast(null), []);
  assert.deepEqual(describeForecast(undefined, undefined), []);
});

test("normal week: mean burn, projection, cap and credit dates", () => {
  const f = computeForecast(base());
  near(f.burnPerDayUsd, 3);
  assert.equal(f.basisDays, 7);
  assert.equal(f.confidence, "ok");
  near(f.daysLeftInCycle, 10);
  near(f.projectedCycleSpendUsd, 60);
  near(f.capHitInDays, 70 / 3);
  assert.equal(f.capHitDate, "2026-12-06");
  assert.equal(f.willHitCap, false);
  near(f.creditsEmptyInDays, 4);
  assert.equal(f.creditsEmptyDate, "2026-11-17");
  assert.equal(f.willRunOutBeforeCycleEnd, true);
  assert.equal(f.autoRechargeCovers, false);
  assert.equal(f.stalled, false);

  assert.deepEqual(describeForecast(f, { capUsd: 100, balanceUsd: 12 }), [
    "At $3.00/day, credits run out in about 4 days (Nov 17)",
    "On pace for $60.00 this cycle, under your $100.00 cap",
  ]);
});

test("only the most recent 7 complete days count, and today is excluded", () => {
  const dailySpend = [...history([50, 50, 50, 1, 1, 1, 1, 1, 1, 1]), { date: TODAY, usd: 99 }];
  const f = computeForecast(base({ dailySpend }));
  near(f.burnPerDayUsd, 1);
  assert.equal(f.basisDays, 7);
});

test("single complete day is low confidence", () => {
  const f = computeForecast(base({ dailySpend: history([5]) }));
  near(f.burnPerDayUsd, 5);
  assert.equal(f.basisDays, 1);
  assert.equal(f.confidence, "low");
  const lines = describeForecast(f, { capUsd: 100, balanceUsd: 12 });
  assert.ok(lines.length <= 3);
  assert.ok(lines.includes("Early estimate from 1 day of data"));
});

test("two days is low, three is ok", () => {
  assert.equal(computeForecast(base({ dailySpend: history([1, 1]) })).confidence, "low");
  assert.equal(computeForecast(base({ dailySpend: history([1, 1, 1]) })).confidence, "ok");
});

test("today only: scaled by the elapsed fraction of the UTC day", () => {
  const f = computeForecast(base({ dailySpend: [{ date: TODAY, usd: 2 }] }));
  near(f.burnPerDayUsd, 4); // $2 by noon
  assert.equal(f.basisDays, 0);
  assert.equal(f.confidence, "low");

  // Just after midnight the divisor is floored at one hour.
  const early = computeForecast(base({ dailySpend: [{ date: TODAY, usd: 1 }], now: NOW - 12 * 3600000 + 60000 }));
  near(early.burnPerDayUsd, 24);

  // Without "now" today's spend is used as-is.
  const noNow = computeForecast({ dailySpend: [{ date: TODAY, usd: 2 }], today: TODAY });
  near(noNow.burnPerDayUsd, 2);
  assert.equal(noNow.confidence, "low");
});

test("today is derived from now when missing", () => {
  const f = computeForecast(base({ today: undefined }));
  near(f.burnPerDayUsd, 3);
  assert.equal(f.creditsEmptyDate, "2026-11-17");
});

test("all zeros: zero burn, no dates, not stalled", () => {
  const f = computeForecast(base({ dailySpend: history([0, 0, 0, 0, 0, 0, 0]) }));
  assert.equal(f.burnPerDayUsd, 0);
  assert.equal(f.basisDays, 7);
  assert.equal(f.confidence, "ok");
  assert.equal(f.stalled, false);
  assert.equal(f.capHitDate, null);
  assert.equal(f.capHitInDays, null);
  assert.equal(f.creditsEmptyDate, null);
  assert.equal(f.willHitCap, false);
  assert.equal(f.willRunOutBeforeCycleEnd, false);
  near(f.projectedCycleSpendUsd, 30);
  assert.deepEqual(describeForecast(f, { capUsd: 100, balanceUsd: 12 }), ["No spend in the last 7 days"]);
});

test("already over cap: hit today in 0 days", () => {
  const f = computeForecast(base({ spentUsd: 105 }));
  assert.equal(f.capHitInDays, 0);
  assert.equal(f.capHitDate, TODAY);
  assert.equal(f.willHitCap, true);
  near(f.projectedCycleSpendUsd, 135); // not clamped to the cap
  const lines = describeForecast(f, { capUsd: 100, balanceUsd: 12 });
  assert.equal(lines[0], "You have reached your $100.00 cap, so requests are blocked until the next cycle");

  const exact = computeForecast(base({ spentUsd: 100 }));
  assert.equal(exact.capHitInDays, 0);
  assert.equal(exact.capHitDate, TODAY);
});

test("zero balance: empty today, auto-recharge does not cover", () => {
  const f = computeForecast(base({ balanceUsd: 0, autoRecharge: { enabled: true, thresholdUsd: 5 } }));
  assert.equal(f.creditsEmptyInDays, 0);
  assert.equal(f.creditsEmptyDate, TODAY);
  assert.equal(f.willRunOutBeforeCycleEnd, true);
  assert.equal(f.autoRechargeCovers, false);
  assert.equal(describeForecast(f, { capUsd: 100, balanceUsd: 0 })[0], "Credits are empty, so API requests are blocked");
});

test("negative balance behaves like empty", () => {
  const f = computeForecast(base({ balanceUsd: -0.42, autoRecharge: { enabled: true, thresholdUsd: 5 } }));
  assert.equal(f.creditsEmptyInDays, 0);
  assert.equal(f.creditsEmptyDate, TODAY);
  assert.equal(f.willRunOutBeforeCycleEnd, true);
  assert.equal(f.autoRechargeCovers, false);
});

test("auto-recharge covers a positive balance", () => {
  const f = computeForecast(base({ autoRecharge: { enabled: true, thresholdUsd: 5 } }));
  assert.equal(f.autoRechargeCovers, true);
  // enabled inferred from a positive threshold
  assert.equal(computeForecast(base({ autoRecharge: { thresholdUsd: 5 } })).autoRechargeCovers, true);
  assert.equal(computeForecast(base({ autoRecharge: null })).autoRechargeCovers, false);
  assert.equal(computeForecast(base({ balanceUsd: null, autoRecharge: { enabled: true } })).autoRechargeCovers, false);

  const lines = describeForecast(f, { capUsd: 100, balanceUsd: 12 });
  assert.deepEqual(lines, [
    "At $3.00/day, on pace for $60.00 this cycle, under your $100.00 cap",
    "Credits would last about 4 days (Nov 17), but auto-recharge is on",
  ]);
});

test("no cap: no cap dates, projection still reported", () => {
  for (const capUsd of [null, undefined, 0, NaN]) {
    const f = computeForecast(base({ capUsd }));
    assert.equal(f.capHitDate, null);
    assert.equal(f.capHitInDays, null);
    assert.equal(f.willHitCap, false);
    near(f.projectedCycleSpendUsd, 60);
  }
  const lines = describeForecast(computeForecast(base({ capUsd: null, balanceUsd: null })), {});
  assert.deepEqual(lines, ["At $3.00/day, on pace for $60.00 this cycle"]);
});

test("null balance: no credit dates", () => {
  const f = computeForecast(base({ balanceUsd: null }));
  assert.equal(f.creditsEmptyDate, null);
  assert.equal(f.creditsEmptyInDays, null);
  assert.equal(f.willRunOutBeforeCycleEnd, false);
});

test("cycle ending today: fractional days left", () => {
  const f = computeForecast(base({ cycleEnd: NOW + 6 * 3600000 }));
  near(f.daysLeftInCycle, 0.25);
  near(f.projectedCycleSpendUsd, 30.75);
  assert.equal(f.willHitCap, false);
  assert.equal(f.willRunOutBeforeCycleEnd, false);

  const past = computeForecast(base({ cycleEnd: NOW - DAY }));
  assert.equal(past.daysLeftInCycle, 0);
  near(past.projectedCycleSpendUsd, 30);
});

test("missing cycleEnd: no projection, nothing claimed about the cycle", () => {
  const f = computeForecast(base({ cycleEnd: null }));
  assert.equal(f.daysLeftInCycle, null);
  assert.equal(f.projectedCycleSpendUsd, null);
  assert.equal(f.willHitCap, false);
  assert.equal(f.willRunOutBeforeCycleEnd, false);
  assert.equal(f.creditsEmptyDate, "2026-11-17");
});

test("stalled spend [3,3,3,3,0,0,0] reports the pre-stall burn", () => {
  const f = computeForecast(base({ dailySpend: history([3, 3, 3, 3, 0, 0, 0]), balanceUsd: 0 }));
  assert.equal(f.stalled, true);
  assert.equal(f.stalledSince, "2026-11-10");
  near(f.burnPerDayUsd, 3);
  assert.equal(f.basisDays, 4);
  assert.equal(f.confidence, "ok");
  assert.deepEqual(describeForecast(f, { capUsd: 100, balanceUsd: 0 }), [
    "Credits are empty, so API requests are blocked",
    "Spend has stopped since Nov 10",
    "It was running at $3.00/day before that",
  ]);
});

test("stall detection edge cases", () => {
  // One zero day is not a stall.
  const one = computeForecast(base({ dailySpend: history([3, 3, 3, 0]) }));
  assert.equal(one.stalled, false);
  near(one.burnPerDayUsd, 9 / 4);

  // Only the last non-zero run counts, not spend before an earlier gap.
  const run = computeForecast(base({ dailySpend: history([9, 0, 4, 2, 0, 0]) }));
  assert.equal(run.stalled, true);
  near(run.burnPerDayUsd, 3);
  assert.equal(run.basisDays, 2);
  assert.equal(run.confidence, "low");

  // A stall longer than a week still finds the earlier run.
  const long = computeForecast(base({ dailySpend: history([5, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }));
  assert.equal(long.stalled, true);
  near(long.burnPerDayUsd, 5);

  // Spend today means it has resumed.
  const resumed = computeForecast(base({
    dailySpend: [...history([3, 3, 3, 3, 0, 0, 0]), { date: TODAY, usd: 1 }],
  }));
  assert.equal(resumed.stalled, false);
  near(resumed.burnPerDayUsd, 12 / 7);
});

test("out-of-order days and duplicates: last wins", () => {
  const ordered = history([2, 3, 4, 3, 2, 3, 4]);
  const shuffled = [ordered[4], ordered[0], ordered[6], ordered[2], ordered[1], ordered[5], ordered[3]];
  const withDupes = [
    { date: ordered[6].date, usd: 500 },
    ...shuffled,
    { date: ordered[0].date, usd: 9 }, // overrides the 2
  ];
  const f = computeForecast(base({ dailySpend: withDupes }));
  near(f.burnPerDayUsd, 28 / 7);
  assert.equal(f.basisDays, 7);
});

test("cap hit landing exactly on cycleEnd is not a hit; just inside is", () => {
  const dailySpend = history([2, 2, 2, 2, 2, 2, 2]);
  const exact = computeForecast(base({ dailySpend, spentUsd: 90, cycleEnd: NOW + 5 * DAY }));
  near(exact.capHitInDays, 5);
  assert.equal(exact.capHitDate, "2026-11-18");
  assert.equal(exact.willHitCap, false);
  near(exact.projectedCycleSpendUsd, 100);

  const inside = computeForecast(base({ dailySpend, spentUsd: 90, cycleEnd: NOW + 5 * DAY + 1 }));
  assert.equal(inside.willHitCap, true);
  assert.equal(
    describeForecast(inside, { capUsd: 100, balanceUsd: null })[0].startsWith("At $2.00/day, "),
    true,
  );
});

test("cap hit before credits: soonest first, at most 3 lines", () => {
  const f = computeForecast(base({ spentUsd: 94, balanceUsd: 15, dailySpend: history([3, 3]) }));
  assert.equal(f.willHitCap, true);
  const lines = describeForecast(f, { capUsd: 100, balanceUsd: 15 });
  assert.deepEqual(lines, [
    "At $3.00/day, you hit your $100.00 cap in about 2 days (Nov 15)",
    "Credits run out in about 5 days (Nov 18)",
    "Early estimate from 2 days of data",
  ]);
});

test("spentUsd missing: summed from days in the cycle", () => {
  const f = computeForecast(base({ spentUsd: null }));
  near(f.projectedCycleSpendUsd, 21 + 30);
  const unknown = computeForecast(base({ spentUsd: null, cycleStart: null }));
  assert.equal(unknown.projectedCycleSpendUsd, null);
  assert.equal(unknown.capHitDate, null);
});

test("garbage entries and stale history are ignored without throwing", () => {
  const junk = [
    null, undefined, 7, "x", {}, { date: "2026-13-40", usd: 1 }, { date: "nope", usd: 1 },
    { date: "2026-11-12", usd: NaN }, { date: "2026-11-11", usd: "4" }, { date: "2026-11-10", usd: -3 },
  ];
  const f = computeForecast(base({ dailySpend: junk }));
  near(f.burnPerDayUsd, 2); // "4" parsed, -3 clamped to 0
  assert.equal(f.basisDays, 2);

  const stale = computeForecast(base({ dailySpend: [{ date: "2026-10-01", usd: 9 }] }));
  assert.equal(stale.confidence, "none");

  assert.equal(computeForecast({ dailySpend: history([1, 2, 3]), today: "garbage", now: NaN }).confidence, "none");
});

test("dates format as Mon D without leading zeros", () => {
  const f = computeForecast(base({
    dailySpend: history([1, 1, 1], "2026-12-30"),
    today: "2026-12-30",
    now: Date.UTC(2026, 11, 30, 12),
    cycleEnd: Date.UTC(2027, 0, 15),
    balanceUsd: 6,
    capUsd: null,
  }));
  assert.equal(f.creditsEmptyDate, "2027-01-05");
  assert.equal(describeForecast(f, { balanceUsd: 6 })[0], "At $1.00/day, credits run out in about 6 days (Jan 5)");
});

// ---- Second-pass tests: inputs the first pass did not cover ----

const SHAPE = [
  "autoRechargeCovers", "basisDays", "burnPerDayUsd", "capHitDate", "capHitInDays", "confidence",
  "creditsEmptyDate", "creditsEmptyInDays", "daysLeftInCycle", "projectedCycleSpendUsd", "stalled",
  "stalledSince", "willHitCap", "willRunOutBeforeCycleEnd",
];

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

test("return shape is identical for every confidence level", () => {
  const inputs = [undefined, {}, base(), base({ dailySpend: history([1]) }), base({ dailySpend: history([3, 3, 0, 0]) })];
  for (const input of inputs) {
    const f = computeForecast(input);
    assert.deepEqual(Object.keys(f).sort(), SHAPE);
    assert.ok(["none", "low", "ok"].includes(f.confidence));
    for (const key of ["willHitCap", "willRunOutBeforeCycleEnd", "autoRechargeCovers", "stalled"]) {
      assert.equal(typeof f[key], "boolean", key);
    }
  }
});

test("inputs are never mutated and results are deterministic", () => {
  const input = deepFreeze(base({
    dailySpend: [...history([2, 3, 4, 3, 2, 3, 4]).reverse(), { date: TODAY, usd: -1 }],
    autoRecharge: { enabled: true, thresholdUsd: 5 },
  }));
  const before = JSON.stringify(input);
  const a = computeForecast(input);
  const b = computeForecast(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(a, b);

  const frozen = deepFreeze(a);
  const ctx = deepFreeze({ capUsd: 100, balanceUsd: 12 });
  assert.deepEqual(describeForecast(frozen, ctx), describeForecast(frozen, ctx));
});

test("no output is ever NaN, Infinity or undefined, even for absurd numbers", () => {
  const cases = [
    base({ dailySpend: history([1e308, 1e308, 1e308]) }),
    base({ dailySpend: history([5e-324, 5e-324, 5e-324]) }),
    base({ dailySpend: history([1e-12, 1e-12, 1e-12]), balanceUsd: 1e300, capUsd: 1e300 }),
    base({ spentUsd: 1e308, dailySpend: history([1e307, 1e307, 1e307]), cycleEnd: NOW + 1000 * DAY }),
    base({ now: 8.64e15, today: undefined }),
    base({ now: -8.64e15, today: undefined }),
    base({ cycleEnd: Infinity, cycleStart: -Infinity, spentUsd: Infinity, capUsd: Infinity, balanceUsd: -Infinity }),
    base({ now: "abc", cycleEnd: {}, spentUsd: [], capUsd: () => 1, balanceUsd: Symbol.iterator.toString() }),
  ];
  for (const input of cases) {
    const f = computeForecast(input);
    for (const [key, value] of Object.entries(f)) {
      assert.notEqual(value, undefined, key);
      if (typeof value === "number") assert.ok(Number.isFinite(value), `${key} = ${value}`);
      if (key.endsWith("Date") && value !== null) assert.match(value, /^\d{4}-\d{2}-\d{2}$/, key);
    }
    for (const line of describeForecast(f, { capUsd: input.capUsd, balanceUsd: input.balanceUsd })) {
      assert.doesNotMatch(line, /NaN|Infinity|undefined|null/);
    }
  }
});

test("a run-out date past year 9999 is null, not a mangled string", () => {
  const f = computeForecast(base({ dailySpend: history([0.001, 0.001, 0.001]), balanceUsd: 1e7, capUsd: null }));
  near(f.creditsEmptyInDays, 1e10);
  assert.equal(f.creditsEmptyDate, null);
  assert.equal(f.willRunOutBeforeCycleEnd, false);
  // Far-off run-outs are worded without a day count or date.
  const slow = computeForecast(base({ dailySpend: history([0.01, 0.01, 0.01]), balanceUsd: 50, capUsd: null }));
  assert.equal(describeForecast(slow, {})[0], "At $0.01/day, credits run out in over a year");
});

test("float noise in money does not hide a blocked state", () => {
  // 0.1 + 0.2 summed against a 0.3 cap, and thirty 0.1 days against a 3.00 cap.
  const tenths = Array.from({ length: 30 }, () => 0.1).reduce((a, b) => a + b, 0);
  assert.notEqual(tenths, 3);
  for (const [spentUsd, capUsd] of [[0.1 + 0.2, 0.3], [tenths, 3], [99.99999999999999, 100]]) {
    const f = computeForecast(base({ spentUsd, capUsd }));
    assert.equal(f.capHitInDays, 0, `${spentUsd} of ${capUsd}`);
    assert.equal(f.capHitDate, TODAY);
    assert.equal(f.willHitCap, true);
  }
  // One whole milli-dollar under the cap is real money, not noise.
  const under = computeForecast(base({ spentUsd: 99.999, capUsd: 100 }));
  assert.ok(under.capHitInDays > 0);

  // prepaid + free that should cancel to zero.
  const f = computeForecast(base({ balanceUsd: 0.1 + 0.2 - 0.3, autoRecharge: { enabled: true, thresholdUsd: 5 } }));
  assert.equal(f.creditsEmptyInDays, 0);
  assert.equal(f.creditsEmptyDate, TODAY);
  assert.equal(f.autoRechargeCovers, false);
  const tiny = computeForecast(base({ balanceUsd: 0.001 }));
  assert.ok(tiny.creditsEmptyInDays > 0);
});

test("a division that lands a hair off the boundary still rounds onto cycleEnd", () => {
  // (100 - 99.7) / 0.1 is 2.9999999999999716, not 3.
  const f = computeForecast(base({ dailySpend: history([0.1, 0.1, 0.1]), spentUsd: 99.7, cycleEnd: NOW + 3 * DAY }));
  assert.equal(f.capHitDate, "2026-11-16");
  assert.equal(f.willHitCap, false);
  assert.equal(
    describeForecast(f, { capUsd: 100 })[0],
    "At $0.10/day, credits run out in about 120 days (Mar 13)",
  );
  assert.ok(describeForecast(f, { capUsd: 100 }).includes("On pace for $100.00 this cycle, right at your $100.00 cap"));
});

test("on-pace line never says under when the amounts say otherwise", () => {
  const f = computeForecast(base({ balanceUsd: null }));
  assert.deepEqual(describeForecast(f, { capUsd: 100 }), ["At $3.00/day, on pace for $60.00 this cycle, under your $100.00 cap"]);
  // The popup passes a cap that disagrees with the one the forecast was built from.
  assert.deepEqual(describeForecast(f, { capUsd: 50 }), ["At $3.00/day, on pace for $60.00 this cycle, over your $50.00 cap"]);
  assert.deepEqual(describeForecast(f, { capUsd: 60 }), ["At $3.00/day, on pace for $60.00 this cycle, right at your $60.00 cap"]);
  assert.deepEqual(describeForecast(f, { capUsd: "100" }), ["At $3.00/day, on pace for $60.00 this cycle, under your $100.00 cap"]);
  for (const ctx of [undefined, null, {}, { capUsd: NaN }, { capUsd: -5 }, { capUsd: "<b>" }, "junk", 7]) {
    assert.deepEqual(describeForecast(f, ctx), ["At $3.00/day, on pace for $60.00 this cycle"]);
  }
});

test("UTC day boundaries: the last and first millisecond of a day", () => {
  const midnight = Date.UTC(2026, 10, 13);
  const lastMs = computeForecast(base({ today: undefined, now: midnight - 1 }));
  // 23:59:59.999 on the 12th: the 12th is today and is excluded as partial.
  assert.equal(lastMs.basisDays, 6);
  near(lastMs.burnPerDayUsd, 17 / 6);

  const firstMs = computeForecast(base({ today: undefined, now: midnight }));
  assert.equal(firstMs.basisDays, 7);
  near(firstMs.burnPerDayUsd, 3);
  assert.equal(firstMs.creditsEmptyDate, "2026-11-17");

  // A run-out late in the day stays on that UTC day; one more cent of balance tips it over.
  const late = computeForecast(base({ now: midnight + 23 * 3600000, balanceUsd: 0.12 }));
  assert.equal(late.creditsEmptyDate, "2026-11-13");
  const over = computeForecast(base({ now: midnight + 23 * 3600000, balanceUsd: 0.13 }));
  assert.equal(over.creditsEmptyDate, "2026-11-14");
});

test("results do not depend on the machine time zone", () => {
  const saved = process.env.TZ;
  const seen = new Set();
  try {
    for (const tz of ["UTC", "Pacific/Kiritimati", "America/Los_Angeles", "Asia/Kolkata"]) {
      process.env.TZ = tz;
      const f = computeForecast(base({ now: Date.UTC(2026, 10, 13, 23, 30), today: undefined, spentUsd: 94 }));
      seen.add(JSON.stringify([f, describeForecast(f, { capUsd: 100, balanceUsd: 12 })]));
    }
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
  assert.equal(seen.size, 1);
});

test("leap day and year rollover", () => {
  const f = computeForecast(base({
    dailySpend: history([1, 1, 1], "2028-02-27"),
    today: "2028-02-27",
    now: Date.UTC(2028, 1, 27, 6),
    cycleEnd: Date.UTC(2028, 2, 15),
    balanceUsd: 2,
    capUsd: null,
  }));
  assert.equal(f.creditsEmptyDate, "2028-02-29");
  assert.equal(describeForecast(f, {})[0], "At $1.00/day, credits run out in about 2 days (Feb 29)");
  // Feb 29 in a non-leap year is not a date, so the entry is dropped.
  const bad = computeForecast(base({ dailySpend: [{ date: "2026-02-29", usd: 5 }], today: "2026-03-01", now: Date.UTC(2026, 2, 1, 12) }));
  assert.equal(bad.confidence, "none");
});

test("today and now that disagree do not throw or extrapolate wildly", () => {
  const todayOnly = [{ date: TODAY, usd: 2 }];
  // now is on the previous day: elapsed is floored at one hour.
  near(computeForecast(base({ dailySpend: todayOnly, now: NOW - DAY })).burnPerDayUsd, 48);
  // now is days later: elapsed is capped at a full day.
  near(computeForecast(base({ dailySpend: todayOnly, now: NOW + 5 * DAY })).burnPerDayUsd, 2);
  // Numeric strings (the API sends epoch ms as strings) work for now and the cycle bounds.
  const f = computeForecast(base({ now: String(NOW), cycleEnd: String(NOW + 10 * DAY), spentUsd: "30", capUsd: "100", balanceUsd: "12" }));
  assert.deepEqual(f, computeForecast(base()));
});

test("malformed dates and hostile strings are dropped", () => {
  const hostile = [
    { date: "2026-11-12\n", usd: 9 }, { date: " 2026-11-12", usd: 9 }, { date: "2026-11-12T00:00:00Z", usd: 9 },
    { date: "2026-1-2", usd: 9 }, { date: "２０２６-11-12", usd: 9 }, { date: "0000-00-00", usd: 9 },
    { date: "2026-11-31", usd: 9 }, { date: "__proto__", usd: 9 }, { date: "constructor", usd: 9 },
    { date: "<img src=x onerror=alert(1)>", usd: 9 }, { date: 20261112, usd: 9 }, { date: new String("2026-11-12"), usd: 9 },
    { date: "2026-11-12", usd: "$5" }, { date: "2026-11-12", usd: "" }, { date: "2026-11-12", usd: "  " },
    { date: "2026-11-12", usd: null }, { date: "2026-11-12", usd: true }, { date: "2026-11-12", usd: [3] },
    { date: "2026-11-12", usd: Infinity }, { date: "2026-11-12", usd: "Infinity" },
  ];
  const f = computeForecast(base({ dailySpend: hostile }));
  assert.equal(f.confidence, "none");
  assert.equal(({}).polluted, undefined);

  for (const dailySpend of ["2026-11-12", 42, {}, { length: 3 }, new Map(), () => []]) {
    assert.equal(computeForecast(base({ dailySpend })).confidence, "none");
  }
  for (const input of ["text", 42, [], true, () => {}]) {
    assert.equal(computeForecast(input).confidence, "none");
  }
});

test("an invalid duplicate does not erase an earlier valid entry; future days are ignored", () => {
  const f = computeForecast(base({
    dailySpend: [
      { date: "2026-11-12", usd: 4 }, { date: "2026-11-12", usd: NaN },
      { date: "2026-11-11", usd: 1 }, { date: "2026-11-11", usd: 2 },
      { date: "2026-11-14", usd: 999 }, { date: "2027-01-01", usd: 999 },
    ],
    spentUsd: null,
  }));
  near(f.burnPerDayUsd, 3);
  assert.equal(f.basisDays, 2);
  // The cycle sum stops at today, so the future 999s are not counted as spent.
  near(f.projectedCycleSpendUsd, 6 + 30);
});

test("basis window: gaps are skipped, exactly 7 days back counts, 8 does not", () => {
  const gap = computeForecast(base({ dailySpend: [{ date: "2026-11-06", usd: 7 }, { date: "2026-11-12", usd: 1 }] }));
  near(gap.burnPerDayUsd, 4);
  assert.equal(gap.basisDays, 2);
  const edge = computeForecast(base({ dailySpend: [{ date: "2026-11-05", usd: 7 }, { date: "2026-11-06", usd: 1 }] }));
  near(edge.burnPerDayUsd, 1);
  assert.equal(edge.basisDays, 1);
  const stale = computeForecast(base({ dailySpend: [{ date: "2026-11-05", usd: 7 }] }));
  assert.equal(stale.confidence, "none");
  // Stale complete days plus spend today falls back to the today estimate.
  const fresh = computeForecast(base({ dailySpend: [{ date: "2026-11-05", usd: 7 }, { date: TODAY, usd: 1 }] }));
  near(fresh.burnPerDayUsd, 2);
  assert.equal(fresh.basisDays, 0);
  assert.equal(fresh.confidence, "low");
});

test("large history is handled and only the recent week matters", () => {
  const values = Array.from({ length: 50000 }, (_, i) => (i < 49993 ? 1000 : 2));
  const dailySpend = history(values).reverse();
  const f = computeForecast(base({ dailySpend }));
  near(f.burnPerDayUsd, 2);
  assert.equal(f.basisDays, 7);
});

test("stalled: more cases", () => {
  // A stall still reports what resumes: cap and credit dates at the pre-stall pace.
  const f = computeForecast(base({ dailySpend: history([3, 3, 3, 3, 0, 0, 0]), balanceUsd: 12 }));
  assert.equal(f.stalled, true);
  assert.equal(f.creditsEmptyDate, "2026-11-17");
  near(f.projectedCycleSpendUsd, 60);
  assert.deepEqual(describeForecast(f, { capUsd: 100 }), [
    "Spend has stopped since Nov 10",
    "It was running at $3.00/day before that",
  ]);

  // Exactly two zero days is the threshold; a zero today does not un-stall.
  const two = computeForecast(base({ dailySpend: [...history([4, 0, 0]), { date: TODAY, usd: 0 }] }));
  assert.equal(two.stalled, true);
  assert.equal(two.stalledSince, "2026-11-11");
  assert.equal(two.basisDays, 1);
  assert.equal(two.confidence, "low");

  // The pre-stall run is capped at 7 days.
  const longRun = computeForecast(base({ dailySpend: history([9, 9, 9, 1, 1, 1, 1, 1, 1, 1, 0, 0]) }));
  near(longRun.burnPerDayUsd, 1);
  assert.equal(longRun.basisDays, 7);

  // Negative values are clamped to zero, so they count as zero days.
  const neg = computeForecast(base({ dailySpend: history([3, 3, 3, -1, -1]) }));
  assert.equal(neg.stalled, true);

  // Blocked on both counts while stalled: still at most 3 lines, blocked states first.
  const both = computeForecast(base({ dailySpend: history([3, 3, 3, 0, 0]), balanceUsd: -1, spentUsd: 100 }));
  assert.deepEqual(describeForecast(both, { capUsd: 100, balanceUsd: -1 }), [
    "Credits are empty, so API requests are blocked",
    "You have reached your $100.00 cap, so requests are blocked until the next cycle",
    "Spend has stopped since Nov 11",
  ]);
});

test("a cycle that has already ended claims nothing about the cycle", () => {
  const f = computeForecast(base({ cycleEnd: NOW - 1, spentUsd: 120, balanceUsd: 0 }));
  assert.equal(f.daysLeftInCycle, 0);
  assert.equal(f.capHitInDays, 0);
  assert.equal(f.creditsEmptyInDays, 0);
  assert.equal(f.willHitCap, false);
  assert.equal(f.willRunOutBeforeCycleEnd, false);
  // cycleEnd exactly now: zero days left, nothing lands before it.
  const atEnd = computeForecast(base({ cycleEnd: NOW, balanceUsd: 0.0001 }));
  assert.equal(atEnd.daysLeftInCycle, 0);
  near(atEnd.projectedCycleSpendUsd, 30);
  assert.equal(atEnd.willRunOutBeforeCycleEnd, false);
});

test("run-out exactly on cycleEnd is not before it; one ms inside is", () => {
  const exact = computeForecast(base({ balanceUsd: 30, cycleEnd: NOW + 10 * DAY }));
  near(exact.creditsEmptyInDays, 10);
  assert.equal(exact.willRunOutBeforeCycleEnd, false);
  const inside = computeForecast(base({ balanceUsd: 30, cycleEnd: NOW + 10 * DAY + 1 }));
  assert.equal(inside.willRunOutBeforeCycleEnd, true);
});

test("negative spend and cap are treated as zero spend and no cap", () => {
  const f = computeForecast(base({ spentUsd: -5 }));
  near(f.projectedCycleSpendUsd, 30);
  near(f.capHitInDays, 100 / 3);
  const noCap = computeForecast(base({ capUsd: -100 }));
  assert.equal(noCap.capHitDate, null);
  assert.equal(noCap.willHitCap, false);
});

test("auto-recharge flag variants", () => {
  const cover = (autoRecharge, balanceUsd = 12) => computeForecast(base({ autoRecharge, balanceUsd })).autoRechargeCovers;
  assert.equal(cover({ enabled: true, thresholdUsd: 0 }), true);
  assert.equal(cover({ enabled: false, thresholdUsd: 5 }), false); // explicit off wins
  assert.equal(cover({ thresholdUsd: "5" }), true);
  assert.equal(cover({ thresholdUsd: 0 }), false);
  assert.equal(cover({ thresholdUsd: -1 }), false);
  assert.equal(cover({ enabled: "true" }), false);
  assert.equal(cover({}), false);
  assert.equal(cover("on"), false);
  assert.equal(cover(undefined), false);
  assert.equal(cover({ enabled: true }, 0.01), true);
  assert.equal(cover({ enabled: true }, -0.01), false);
  // Still reported when there is no spend data at all.
  assert.equal(computeForecast({ balanceUsd: 5, autoRecharge: { enabled: true } }).autoRechargeCovers, true);
});

test("describeForecast: money and count wording", () => {
  const f = computeForecast(base({ dailySpend: history([2.914, 2.914, 2.914]), balanceUsd: 2.914 * 1.49, capUsd: null }));
  const lines = describeForecast(f, {});
  assert.equal(lines[0], "At $2.91/day, credits run out in about 1 day (Nov 14)");
  const underDay = computeForecast(base({ balanceUsd: 1, capUsd: null }));
  assert.equal(describeForecast(underDay, {})[0], "At $3.00/day, credits run out in under a day (Nov 13)");
  // 1234.5 has no thousands separator and always two decimals.
  const big = computeForecast(base({ dailySpend: history([100, 100, 100]), spentUsd: 234.5, balanceUsd: null, capUsd: null }));
  assert.deepEqual(describeForecast(big, {}), ["At $100.00/day, on pace for $1234.50 this cycle"]);
});

test("describeForecast: zero burn wording does not claim a day it cannot know", () => {
  // The one zero day on record is five days ago, not yesterday.
  const f = computeForecast(base({ dailySpend: [{ date: "2026-11-08", usd: 0 }] }));
  assert.equal(f.burnPerDayUsd, 0);
  assert.deepEqual(describeForecast(f, { capUsd: 100 }), ["No recent spend"]);
  // Over the cap with zero burn still reports the block first.
  const blocked = computeForecast(base({ dailySpend: history([0, 0, 0]), spentUsd: 100 }));
  assert.deepEqual(describeForecast(blocked, { capUsd: 100 }), [
    "You have reached your $100.00 cap, so requests are blocked until the next cycle",
    "No spend in the last 3 days",
  ]);
  assert.equal(describeForecast(blocked, {})[0], "You have reached your spend cap, so requests are blocked until the next cycle");
});

test("describeForecast: a tampered or stored forecast cannot inject text or throw", () => {
  const evil = "<img src=x onerror=alert(1)>";
  const good = computeForecast(base({ dailySpend: history([3, 3]), spentUsd: 94, balanceUsd: 15 }));
  const tampered = {
    ...good,
    basisDays: evil,
    capHitDate: evil,
    creditsEmptyDate: `2026-11-18${evil}`,
    stalledSince: evil,
  };
  const all = [
    ...describeForecast(tampered, { capUsd: evil, balanceUsd: evil }),
    ...describeForecast({ ...tampered, stalled: true }, { capUsd: evil }),
    ...describeForecast({ ...tampered, burnPerDayUsd: 0 }, {}),
    ...describeForecast({ ...tampered, capHitInDays: "2", creditsEmptyInDays: "5" }, {}),
  ];
  assert.ok(all.length > 0);
  for (const line of all) assert.doesNotMatch(line, /[<>=]|NaN|undefined/);

  for (const junk of ["ok", 5, [], {}, { confidence: "ok" }, { confidence: evil, burnPerDayUsd: 1 },
    { confidence: "ok", burnPerDayUsd: evil }, { confidence: "ok", burnPerDayUsd: NaN }]) {
    assert.deepEqual(describeForecast(junk, {}), []);
  }
  // A forecast that went through JSON (as chrome.storage would do) reads the same.
  const roundTripped = JSON.parse(JSON.stringify(good));
  assert.deepEqual(describeForecast(roundTripped, { capUsd: 100 }), describeForecast(good, { capUsd: 100 }));
});

test("describeForecast: never more than 3 lines, each a non-empty single line", () => {
  const variants = [];
  for (const dailySpend of [history([3]), history([3, 3, 3]), history([3, 3, 0, 0]), history([0, 0]), [{ date: TODAY, usd: 1 }]]) {
    for (const spentUsd of [0, 94, 100, 250]) {
      for (const balanceUsd of [null, -1, 0, 0.5, 15, 5000]) {
        for (const enabled of [true, false]) {
          variants.push(base({ dailySpend, spentUsd, balanceUsd, autoRecharge: { enabled, thresholdUsd: 5 } }));
        }
      }
    }
  }
  for (const input of variants) {
    const lines = describeForecast(computeForecast(input), input);
    assert.ok(lines.length >= 1 && lines.length <= 3);
    for (const line of lines) {
      assert.equal(typeof line, "string");
      assert.match(line, /^[A-Z][^\n]*[^.\s]$/);
    }
    assert.equal(new Set(lines).size, lines.length);
  }
});

test("month table covers all twelve months", () => {
  const seen = [];
  for (let m = 0; m < 12; m += 1) {
    const now = Date.UTC(2027, m, 9, 12);
    const today = new Date(now).toISOString().slice(0, 10);
    const f = computeForecast(base({ dailySpend: history([1, 1, 1], today), today, now, cycleEnd: now + 20 * DAY, balanceUsd: 1.2, capUsd: null }));
    seen.push(describeForecast(f, {})[0].match(/\((\w+) (\d+)\)$/).slice(1).join(" "));
  }
  assert.deepEqual(seen, ["Jan 10", "Feb 10", "Mar 10", "Apr 10", "May 10", "Jun 10", "Jul 10", "Aug 10", "Sep 10", "Oct 10", "Nov 10", "Dec 10"]);
});

test("describeForecast: while blocked it reports the past pace, not a projection", () => {
  const days = [];
  for (let d = 1; d <= 12; d++) days.push({ date: `2026-11-${String(d).padStart(2, "0")}`, usd: 5 });
  const empty = computeForecast({
    dailySpend: days,
    today: "2026-11-13",
    now: Date.UTC(2026, 10, 13, 12),
    cycleStart: Date.UTC(2026, 10, 1),
    cycleEnd: Date.UTC(2026, 11, 1),
    spentUsd: 60,
    capUsd: 200,
    balanceUsd: 0,
    autoRecharge: null,
  });
  const lines = describeForecast(empty, { capUsd: 200 });
  assert.deepEqual(lines, ["Credits are empty, so API requests are blocked", "It was running at $5.00/day"]);
  assert.equal(lines.some((l) => /on pace|run out/.test(l)), false);
});

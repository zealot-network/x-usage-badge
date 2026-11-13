import { test } from "node:test";
import assert from "node:assert/strict";

import {
  XAI_REWARD_TIERS,
  xaiRewards,
  describeXaiRewards,
  formatUsd,
  formatShortDate,
  daysBetween,
} from "../pro/rewards.js";

test("tier table matches the published bands", () => {
  assert.deepEqual(
    XAI_REWARD_TIERS.map((t) => [t.minUsd, t.pct]),
    [[0, 0], [200, 10], [500, 15], [1000, 20]]
  );
  assert.ok(Object.isFrozen(XAI_REWARD_TIERS));
});

test("xaiRewards: exact tier boundaries", () => {
  const cases = [
    [199.99, 0, 0],
    [200, 10, 20],
    [499.99, 10, 50],
    [500, 15, 75],
    [999.99, 15, 150],
    [1000, 20, 200],
  ];
  for (const [amount, pct, earned] of cases) {
    const r = xaiRewards(amount);
    assert.equal(r.tierPct, pct, `tierPct at ${amount}`);
    assert.equal(r.earnedUsd, earned, `earnedUsd at ${amount}`);
  }
});

test("xaiRewards: next tier, distance and reward on arrival", () => {
  assert.deepEqual(xaiRewards(161.8), {
    amountUsd: 161.8,
    tierPct: 0,
    earnedUsd: 0,
    nextTier: { minUsd: 200, pct: 10 },
    toNextUsd: 38.2,
    earnedAtNextUsd: 20,
  });

  const mid = xaiRewards(350);
  assert.equal(mid.earnedUsd, 35);
  assert.deepEqual(mid.nextTier, { minUsd: 500, pct: 15 });
  assert.equal(mid.toNextUsd, 150);
  assert.equal(mid.earnedAtNextUsd, 75);

  const upper = xaiRewards(550);
  assert.equal(upper.earnedUsd, 82.5);
  assert.deepEqual(upper.nextTier, { minUsd: 1000, pct: 20 });
  assert.equal(upper.toNextUsd, 450);
  assert.equal(upper.earnedAtNextUsd, 200);

  assert.equal(xaiRewards(199.99).toNextUsd, 0.01);
  assert.equal(xaiRewards(499.99).toNextUsd, 0.01);
});

test("xaiRewards: a gap under a cent still shows as a cent", () => {
  const r = xaiRewards(199.999);
  assert.equal(r.tierPct, 0);
  assert.equal(r.toNextUsd, 0.01);
});

test("xaiRewards: cumulative totals match the published worked example", () => {
  // Purchases of 100, 100, 150, 150, 250, 250 → total owed after each.
  const owed = [100, 200, 350, 500, 750, 1000].map((a) => xaiRewards(a).earnedUsd);
  assert.deepEqual(owed, [0, 20, 35, 75, 112.5, 200]);
});

test("xaiRewards: top tier has no next tier", () => {
  const r = xaiRewards(2500);
  assert.equal(r.tierPct, 20);
  assert.equal(r.earnedUsd, 500);
  assert.equal(r.nextTier, null);
  assert.equal(r.toNextUsd, 0);
  assert.equal(r.earnedAtNextUsd, 500);
});

test("xaiRewards: huge values", () => {
  const r = xaiRewards(1e12);
  assert.equal(r.tierPct, 20);
  assert.equal(r.earnedUsd, 2e11);
  assert.equal(r.nextTier, null);
});

test("xaiRewards: zero, negative and invalid inputs give the empty result", () => {
  const empty = {
    amountUsd: 0,
    tierPct: 0,
    earnedUsd: 0,
    nextTier: { minUsd: 200, pct: 10 },
    toNextUsd: 200,
    earnedAtNextUsd: 20,
  };
  for (const bad of [0, -5, NaN, Infinity, -Infinity, null, undefined, "300", {}]) {
    assert.deepEqual(xaiRewards(bad), empty, `input ${String(bad)}`);
  }
  assert.deepEqual(xaiRewards(), empty);
});

test("xaiRewards: returned nextTier is a copy, not the frozen table row", () => {
  const r = xaiRewards(10);
  r.nextTier.pct = 99;
  assert.equal(XAI_REWARD_TIERS[1].pct, 10);
});

test("describeXaiRewards: below the first tier", () => {
  assert.equal(
    describeXaiRewards(xaiRewards(161.8)),
    "Spend $38.20 more this cycle to earn 10% back in xAI credits ($20.00)"
  );
});

test("describeXaiRewards: earning", () => {
  assert.equal(
    describeXaiRewards(xaiRewards(550)),
    "Earning 15% back in xAI credits: $82.50 so far"
  );
  assert.equal(
    describeXaiRewards(xaiRewards(200)),
    "Earning 10% back in xAI credits: $20.00 so far"
  );
  assert.equal(
    describeXaiRewards(xaiRewards(4000)),
    "Earning 20% back in xAI credits: $800.00 so far"
  );
});

test("describeXaiRewards: empty for zero, invalid or malformed input", () => {
  assert.equal(describeXaiRewards(xaiRewards(0)), "");
  assert.equal(describeXaiRewards(xaiRewards(-10)), "");
  assert.equal(describeXaiRewards(xaiRewards(NaN)), "");
  assert.equal(describeXaiRewards(null), "");
  assert.equal(describeXaiRewards(undefined), "");
  assert.equal(describeXaiRewards({}), "");
  assert.equal(describeXaiRewards({ amountUsd: 50 }), "");
  assert.equal(describeXaiRewards("nope"), "");
});

test("formatUsd: ordinary amounts", () => {
  assert.equal(formatUsd(12.34), "$12.34");
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(30.67), "$30.67");
  assert.equal(formatUsd(1234.5), "$1234.50");
});

test("formatUsd: negative and tiny amounts", () => {
  assert.equal(formatUsd(-2.5), "-$2.50");
  assert.equal(formatUsd(-0.04), "-$0.04");
  assert.equal(formatUsd(0.004), "<$0.01");
  assert.equal(formatUsd(0.0099), "<$0.01");
  assert.equal(formatUsd(0.01), "$0.01");
  assert.equal(formatUsd(-0.001), "$0.00");
  assert.equal(formatUsd(-0), "$0.00");
});

test("formatUsd: signed", () => {
  assert.equal(formatUsd(3, { signed: true }), "+$3.00");
  assert.equal(formatUsd(-3, { signed: true }), "-$3.00");
  assert.equal(formatUsd(0, { signed: true }), "$0.00");
  assert.equal(formatUsd(0.001, { signed: true }), "<$0.01");
});

test("formatUsd: missing or invalid values", () => {
  for (const bad of [null, undefined, NaN, Infinity, -Infinity, "12", {}]) {
    assert.equal(formatUsd(bad), "—", `input ${String(bad)}`);
  }
  assert.equal(formatUsd(5, undefined), "$5.00");
});

test("formatShortDate: day strings", () => {
  assert.equal(formatShortDate("2026-11-17"), "Nov 17");
  assert.equal(formatShortDate("2026-10-30"), "Oct 30");
  assert.equal(formatShortDate("2026-01-01"), "Jan 1");
  assert.equal(formatShortDate("2026-12-31"), "Dec 31");
});

test("formatShortDate: epoch ms as number or digit string, read in UTC", () => {
  const midnight = Date.UTC(2026, 9, 13);
  assert.equal(formatShortDate(midnight), "Oct 13");
  assert.equal(formatShortDate(String(midnight)), "Oct 13");
  // One ms before midnight UTC is still the previous UTC day.
  assert.equal(formatShortDate(midnight - 1), "Oct 12");
  assert.equal(formatShortDate(0), "Jan 1");
});

test("formatShortDate: leap day", () => {
  assert.equal(formatShortDate("2028-02-29"), "Feb 29");
  assert.equal(formatShortDate("2027-02-29"), "");
});

test("formatShortDate: invalid input", () => {
  for (const bad of [
    null, undefined, NaN, Infinity, "", "soon", "2026-13-01", "2026-02-30",
    "2026-00-10", "2026-1-5", "11/17/2026", 9e15, {}, [],
  ]) {
    assert.equal(formatShortDate(bad), "", `input ${String(bad)}`);
  }
});

test("daysBetween: whole UTC days", () => {
  assert.equal(daysBetween("2026-11-13", "2026-11-17"), 4);
  assert.equal(daysBetween("2026-11-13", "2026-11-13"), 0);
  assert.equal(daysBetween("2026-11-17", "2026-11-13"), -4);
  assert.equal(daysBetween("2026-12-31", "2027-01-01"), 1);
  assert.equal(daysBetween("2026-01-01", "2027-01-01"), 365);
});

test("daysBetween: leap day", () => {
  assert.equal(daysBetween("2028-02-28", "2028-03-01"), 2);
  assert.equal(daysBetween("2027-02-28", "2027-03-01"), 1);
  assert.equal(daysBetween("2028-01-01", "2029-01-01"), 366);
  assert.equal(daysBetween("2028-02-29", "2028-03-01"), 1);
});

test("daysBetween: invalid dates return null", () => {
  assert.equal(daysBetween("2027-02-29", "2027-03-01"), null);
  assert.equal(daysBetween("2026-11-13", "nope"), null);
  assert.equal(daysBetween(null, "2026-11-13"), null);
  assert.equal(daysBetween("2026-11-13", undefined), null);
  assert.equal(daysBetween(1791936000000, "2026-11-13"), null);
  assert.equal(daysBetween(), null);
});

// ---- Second-pass review: inputs the first pass did not cover ----

test("exports: exactly the specified names", async () => {
  const mod = await import("../pro/rewards.js");
  assert.deepEqual(Object.keys(mod).sort(), [
    "XAI_REWARD_TIERS",
    "daysBetween",
    "describeXaiRewards",
    "formatShortDate",
    "formatUsd",
    "xaiRewards",
  ]);
});

test("tier table: ascending, deeply frozen, mutation attempts fail", () => {
  for (let i = 1; i < XAI_REWARD_TIERS.length; i++) {
    assert.ok(XAI_REWARD_TIERS[i].minUsd > XAI_REWARD_TIERS[i - 1].minUsd);
    assert.ok(XAI_REWARD_TIERS[i].pct > XAI_REWARD_TIERS[i - 1].pct);
  }
  for (const tier of XAI_REWARD_TIERS) assert.ok(Object.isFrozen(tier));
  assert.throws(() => { XAI_REWARD_TIERS[1].pct = 50; }, TypeError);
  assert.throws(() => { XAI_REWARD_TIERS.push({ minUsd: 1, pct: 99 }); }, TypeError);
  assert.equal(xaiRewards(250).tierPct, 10);
});

test("xaiRewards: result has the specified fields and is a fresh object each call", () => {
  const a = xaiRewards(350);
  const b = xaiRewards(350);
  for (const key of ["tierPct", "earnedUsd", "nextTier", "toNextUsd", "earnedAtNextUsd"]) {
    assert.ok(key in a, key);
  }
  assert.deepEqual(a, b);
  assert.notEqual(a, b);
  assert.notEqual(a.nextTier, b.nextTier);
  a.earnedUsd = -1;
  a.nextTier.minUsd = 1;
  assert.deepEqual(xaiRewards(350), b);
});

test("xaiRewards: earned is exact to the cent for every cent amount", () => {
  // Integer arithmetic as the reference: amount in cents times a whole percent.
  for (let cents = 0; cents <= 250000; cents += 7) {
    const amount = cents / 100;
    const r = xaiRewards(amount);
    const pct = cents >= 100000 ? 20 : cents >= 50000 ? 15 : cents >= 20000 ? 10 : 0;
    const expected = Math.round((cents * pct) / 100) / 100;
    assert.equal(r.tierPct, pct, `tierPct at ${amount}`);
    assert.equal(r.earnedUsd, expected, `earnedUsd at ${amount}`);
  }
});

test("xaiRewards: half-cent rewards round up despite float noise", () => {
  assert.equal(xaiRewards(200.05).earnedUsd, 20.01);
  assert.equal(xaiRewards(1005.025).earnedUsd, 201.01);
  assert.equal(xaiRewards(500.03).earnedUsd, 75);
  assert.equal(xaiRewards(500.04).earnedUsd, 75.01);
});

test("xaiRewards: milli-dollar amounts, as the spend endpoint reports them", () => {
  const r = xaiRewards(30670 / 1000);
  assert.equal(r.tierPct, 0);
  assert.equal(r.toNextUsd, 169.33);
  assert.equal(xaiRewards(199999 / 1000).toNextUsd, 0.01);
  assert.equal(xaiRewards(200001 / 1000).tierPct, 10);
  assert.equal(xaiRewards(499999 / 1000).earnedUsd, 50);
  assert.equal(xaiRewards(499999 / 1000).toNextUsd, 0.01);
});

test("xaiRewards: toNextUsd is exact for every cent below a threshold", () => {
  for (let cents = 1; cents < 20000; cents += 3) {
    const r = xaiRewards(cents / 100);
    assert.equal(r.toNextUsd, (20000 - cents) / 100, `toNextUsd at ${cents / 100}`);
  }
});

test("xaiRewards: a hair under a threshold never reports zero left to go", () => {
  for (const amount of [199.99999999999, 200 - Number.EPSILON * 128, 499.999999999999, 999.9999999999]) {
    const r = xaiRewards(amount);
    assert.ok(r.nextTier, `nextTier at ${amount}`);
    assert.ok(amount < r.nextTier.minUsd);
    assert.equal(r.toNextUsd, 0.01, `toNextUsd at ${amount}`);
  }
  assert.equal(
    describeXaiRewards(xaiRewards(199.99999999999)),
    "Spend $0.01 more this cycle to earn 10% back in xAI credits ($20.00)"
  );
});

test("xaiRewards: tiny positive amounts", () => {
  const r = xaiRewards(Number.MIN_VALUE);
  assert.equal(r.tierPct, 0);
  assert.equal(r.earnedUsd, 0);
  assert.equal(r.toNextUsd, 200);
  assert.equal(xaiRewards(0.001).toNextUsd, 200);
  assert.equal(xaiRewards(0.01).toNextUsd, 199.99);
});

test("xaiRewards: extreme magnitudes stay finite", () => {
  for (const amount of [1e15, Number.MAX_SAFE_INTEGER, 1e300, Number.MAX_VALUE]) {
    const r = xaiRewards(amount);
    assert.equal(r.tierPct, 20);
    assert.ok(Number.isFinite(r.earnedUsd), `earnedUsd finite at ${amount}`);
    assert.ok(Number.isFinite(r.earnedAtNextUsd));
    assert.ok(Math.abs(r.earnedUsd / amount - 0.2) < 1e-9);
    assert.equal(typeof describeXaiRewards(r), "string");
  }
});

test("xaiRewards: non-number inputs never throw and give the empty result", () => {
  const empty = xaiRewards(0);
  const hostile = [
    "", " ", "1e3", "<script>", true, false, [], [500], { valueOf: () => 500 },
    Symbol("x"), 10n, () => 500, new Number(500), new Date(0),
  ];
  for (const bad of hostile) {
    assert.deepEqual(xaiRewards(bad), empty);
  }
  assert.equal(Object.is(xaiRewards(-0).amountUsd, 0), true);
});

test("xaiRewards: split purchases never change the total owed", () => {
  // Paying out deltas means the sum of payouts equals the total at the end.
  const purchases = [37.5, 162.5, 0.01, 299.99, 500, 250.25];
  let cumulative = 0;
  let credited = 0;
  for (const p of purchases) {
    cumulative += p;
    const owed = xaiRewards(cumulative).earnedUsd;
    assert.ok(owed >= credited, "total owed never decreases");
    credited = owed;
  }
  assert.equal(credited, xaiRewards(purchases.reduce((a, b) => a + b, 0)).earnedUsd);
});

test("xaiRewards: earned and tier never decrease as the amount grows", () => {
  let prev = xaiRewards(0);
  for (let amount = 0.5; amount <= 1500; amount += 0.5) {
    const r = xaiRewards(amount);
    assert.ok(r.earnedUsd >= prev.earnedUsd);
    assert.ok(r.tierPct >= prev.tierPct);
    assert.ok(r.earnedAtNextUsd >= r.earnedUsd);
    prev = r;
  }
});

test("describeXaiRewards: every tier-0 and next-tier wording", () => {
  assert.equal(
    describeXaiRewards(xaiRewards(0.01)),
    "Spend $199.99 more this cycle to earn 10% back in xAI credits ($20.00)"
  );
  assert.equal(
    describeXaiRewards(xaiRewards(199.99)),
    "Spend $0.01 more this cycle to earn 10% back in xAI credits ($20.00)"
  );
  assert.equal(
    describeXaiRewards(xaiRewards(1000)),
    "Earning 20% back in xAI credits: $200.00 so far"
  );
});

test("describeXaiRewards: works on a result with only the specified fields", () => {
  // The specified shape has no amountUsd; an integrator may rebuild or store it.
  const strip = ({ amountUsd, ...rest }) => rest;
  assert.equal(
    describeXaiRewards(strip(xaiRewards(161.8))),
    "Spend $38.20 more this cycle to earn 10% back in xAI credits ($20.00)"
  );
  assert.equal(
    describeXaiRewards(strip(xaiRewards(550))),
    "Earning 15% back in xAI credits: $82.50 so far"
  );
  assert.equal(describeXaiRewards(strip(xaiRewards(0))), "");
  assert.equal(describeXaiRewards(strip(xaiRewards(NaN))), "");
  // Survives a JSON round trip (chrome.storage, message passing).
  assert.equal(
    describeXaiRewards(JSON.parse(JSON.stringify(xaiRewards(550)))),
    "Earning 15% back in xAI credits: $82.50 so far"
  );
});

test("describeXaiRewards: malformed and hostile results give an empty line", () => {
  const good = xaiRewards(161.8);
  const earning = xaiRewards(550);
  const bad = [
    { ...good, toNextUsd: -5 },
    { ...good, toNextUsd: 0 },
    { ...good, toNextUsd: NaN },
    { ...good, toNextUsd: "38.2" },
    { ...good, nextTier: null },
    { ...good, nextTier: "10" },
    { ...good, nextTier: { minUsd: 200, pct: "<img src=x onerror=alert(1)>" } },
    { ...good, nextTier: { minUsd: 200, pct: 0 } },
    { ...good, tierPct: "<b>10</b>" },
    { ...good, tierPct: NaN },
    { ...good, tierPct: -10 },
    { ...good, amountUsd: "161.8" },
    { ...good, amountUsd: null },
    { ...earning, earnedUsd: undefined },
    { ...earning, earnedUsd: NaN },
    { ...earning, earnedUsd: "82.5" },
    { ...earning, earnedUsd: 0 },
    { ...earning, earnedUsd: -1 },
    { amountUsd: 5, tierPct: 10, nextTier: { minUsd: 500, pct: 15 }, toNextUsd: 450 },
    [], 42, true, () => {}, Symbol("x"),
  ];
  for (const result of bad) {
    assert.equal(describeXaiRewards(result), "");
  }
  assert.equal(describeXaiRewards(), "");
});

test("describeXaiRewards: omits the bracket when earnedAtNextUsd is unusable", () => {
  const r = { ...xaiRewards(161.8), earnedAtNextUsd: NaN };
  assert.equal(
    describeXaiRewards(r),
    "Spend $38.20 more this cycle to earn 10% back in xAI credits"
  );
});

test("describeXaiRewards: does not mutate its argument and is repeatable", () => {
  const r = Object.freeze({ ...xaiRewards(161.8), nextTier: Object.freeze({ minUsd: 200, pct: 10 }) });
  const first = describeXaiRewards(r);
  assert.equal(describeXaiRewards(r), first);
});

test("formatUsd: half cents round up despite float noise", () => {
  assert.equal(formatUsd(1.005), "$1.01");
  assert.equal(formatUsd(-1.005), "-$1.01");
  assert.equal(formatUsd(8.345), "$8.35");
  assert.equal(formatUsd(3185 / 1000), "$3.19");
  assert.equal(formatUsd(0.015), "$0.02");
  assert.equal(formatUsd(0.994), "$0.99");
  assert.equal(formatUsd(0.995), "$1.00");
  assert.equal(formatUsd(0.1 + 0.2), "$0.30");
  assert.equal(formatUsd(38.19999999999999), "$38.20");
});

test("formatUsd: every milli-dollar value agrees with integer rounding", () => {
  for (let milli = 0; milli <= 60000; milli++) {
    const cents = Math.round(milli / 10);
    const expected = milli > 0 && milli < 10
      ? "<$0.01"
      : `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
    assert.equal(formatUsd(milli / 1000), expected, `milli ${milli}`);
  }
});

test("formatUsd: small negatives and the cent boundary", () => {
  assert.equal(formatUsd(-0.004), "$0.00");
  assert.equal(formatUsd(-0.005), "-$0.01");
  assert.equal(formatUsd(-0.01), "-$0.01");
  assert.equal(formatUsd(0.0100000001), "$0.01");
  assert.equal(formatUsd(Number.MIN_VALUE), "<$0.01");
  assert.equal(formatUsd(-Number.MIN_VALUE), "$0.00");
  assert.equal(formatUsd(-0.004, { signed: true }), "$0.00");
});

test("formatUsd: large amounts", () => {
  assert.equal(formatUsd(1000000), "$1000000.00");
  assert.equal(formatUsd(-1234567.891), "-$1234567.89");
  assert.equal(formatUsd(123456789012.34), "$123456789012.34");
  assert.ok(formatUsd(Number.MAX_VALUE).startsWith("$"));
  assert.ok(formatUsd(-Number.MAX_VALUE).startsWith("-$"));
});

test("formatUsd: options are read defensively", () => {
  assert.equal(formatUsd(5, null), "$5.00");
  assert.equal(formatUsd(5, {}), "$5.00");
  assert.equal(formatUsd(5, { signed: false }), "$5.00");
  assert.equal(formatUsd(5, { signed: undefined }), "$5.00");
  assert.equal(formatUsd(5, "signed"), "$5.00");
  assert.equal(formatUsd(5, 1), "$5.00");
  assert.equal(formatUsd(null, { signed: true }), "—");
  assert.equal(formatUsd(NaN, null), "—");
  const options = Object.freeze({ signed: true });
  assert.equal(formatUsd(0.5, options), "+$0.50");
  assert.equal(formatUsd(-0.5, options), "-$0.50");
});

test("formatUsd: non-number values never throw", () => {
  for (const bad of ["", "$5", true, [], [5], 5n, Symbol("x"), new Number(5), () => 5]) {
    assert.equal(formatUsd(bad), "—");
  }
});

test("formatShortDate: UTC day boundaries from epoch ms", () => {
  const start = Date.UTC(2026, 10, 17);
  assert.equal(formatShortDate(start), "Nov 17");
  assert.equal(formatShortDate(start + 86399999), "Nov 17");
  assert.equal(formatShortDate(start + 86400000), "Nov 18");
  assert.equal(formatShortDate(start - 1), "Nov 16");
  assert.equal(formatShortDate(start + 0.5), "Nov 17");
  assert.equal(formatShortDate(Date.UTC(2026, 11, 31, 23, 59, 59, 999)), "Dec 31");
  assert.equal(formatShortDate(Date.UTC(2027, 0, 1)), "Jan 1");
  assert.equal(formatShortDate(-1), "Dec 31");
  assert.equal(formatShortDate("1791936000000"), "Oct 14");
});

test("formatShortDate: every month of the fixed table", () => {
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  names.forEach((name, i) => {
    const mm = String(i + 1).padStart(2, "0");
    assert.equal(formatShortDate(`2026-${mm}-09`), `${name} 9`);
    assert.equal(formatShortDate(Date.UTC(2026, i, 28)), `${name} 28`);
  });
});

test("formatShortDate: the result does not depend on the local time zone", () => {
  const saved = process.env.TZ;
  try {
    for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "America/Los_Angeles", "Asia/Kolkata", "UTC"]) {
      process.env.TZ = tz;
      assert.equal(formatShortDate("2026-11-17"), "Nov 17", tz);
      assert.equal(formatShortDate(Date.UTC(2026, 10, 17)), "Nov 17", tz);
      assert.equal(formatShortDate(Date.UTC(2026, 10, 17, 23, 59)), "Nov 17", tz);
      assert.equal(daysBetween("2026-03-07", "2026-03-09"), 2, tz);
      assert.equal(daysBetween("2026-10-31", "2026-11-02"), 2, tz);
    }
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

test("formatShortDate: range limits and leap rules", () => {
  assert.equal(formatShortDate(8.64e15), "Sep 13");
  assert.equal(formatShortDate(-8.64e15), "Apr 20");
  assert.equal(formatShortDate(8.64e15 + 1), "");
  assert.equal(formatShortDate("99999999999999999999999"), "");
  assert.equal(formatShortDate("2000-02-29"), "Feb 29");
  assert.equal(formatShortDate("2100-02-29"), "");
  assert.equal(formatShortDate("2026-04-31"), "");
  assert.equal(formatShortDate("2026-12-32"), "");
  assert.equal(formatShortDate("9999-12-31"), "Dec 31");
});

test("formatShortDate: hostile and malformed strings", () => {
  const bad = [
    "2026-11-17T00:00:00Z", "2026-11-17 extra", "x2026-11-17", "2026/11/17",
    "20261117", "-2026-11-17", "2026-11-17\n2026-11-18", "٢٠٢٦-١١-١٧",
    "0000-01-01", "0099-01-01", "1e12", "0x1234567890", "-1791936000000",
    "1791936000000.5", "NaN", "Infinity", "__proto__", "<script>alert(1)</script>",
    true, false, 10n, Symbol("x"), new Date(0), () => 0, new Number(0), ["2026-11-17"],
  ];
  for (const value of bad) {
    assert.equal(formatShortDate(value), "");
  }
  assert.equal(formatShortDate(), "");
  assert.equal(formatShortDate("x".repeat(100000)), "");
  assert.equal(formatShortDate(" 2026-11-17 "), "Nov 17");
});

test("daysBetween: long spans and antisymmetry", () => {
  assert.equal(daysBetween("1970-01-01", "2026-11-13"), Date.UTC(2026, 10, 13) / 86400000);
  assert.equal(daysBetween("2000-01-01", "2100-01-01"), 36525);
  assert.equal(daysBetween("2100-02-28", "2100-03-01"), 1);
  assert.equal(daysBetween("2000-02-28", "2000-03-01"), 2);
  assert.equal(daysBetween("0100-01-01", "9999-12-31"), 3615899);
  const pairs = [["2026-10-14", "2026-11-13"], ["2028-02-29", "2027-02-28"], ["2026-12-31", "2026-01-01"]];
  for (const [a, b] of pairs) {
    assert.equal(daysBetween(a, b), -daysBetween(b, a));
    assert.equal(Number.isInteger(daysBetween(a, b)), true);
  }
});

test("daysBetween: a billing cycle and its daily entries", () => {
  // 31 daily entries from 2026-10-14 to 2026-11-13 inclusive span 30 days.
  assert.equal(daysBetween("2026-10-14", "2026-11-13"), 30);
  assert.equal(daysBetween("2026-11-13", "2026-11-14"), 1);
});

test("daysBetween: malformed input never throws", () => {
  const bad = [
    "", " ", "2026-11-13T00:00:00Z", "2026-13-01", "2026-02-30", "13/11/2026",
    "0000-01-01", 0, NaN, {}, [], true, Symbol("x"), 10n, new Date(0),
  ];
  for (const value of bad) {
    assert.equal(daysBetween(value, "2026-11-13"), null);
    assert.equal(daysBetween("2026-11-13", value), null);
  }
  assert.equal(daysBetween("2026-11-13"), null);
});

test("determinism: no clock is read", () => {
  const RealDate = globalThis.Date;
  const realNow = RealDate.now;
  let clockReads = 0;
  RealDate.now = () => { clockReads++; return realNow(); };
  globalThis.Date = new Proxy(RealDate, {
    construct(target, args) {
      if (args.length === 0) clockReads++;
      return Reflect.construct(target, args);
    },
  });
  try {
    xaiRewards(350);
    describeXaiRewards(xaiRewards(161.8));
    formatUsd(12.34, { signed: true });
    formatShortDate("2026-11-17");
    formatShortDate(1791936000000);
    daysBetween("2026-10-14", "2026-11-13");
  } finally {
    globalThis.Date = RealDate;
    RealDate.now = realNow;
  }
  assert.equal(clockReads, 0);
});

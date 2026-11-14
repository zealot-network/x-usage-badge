import { test } from "node:test";
import assert from "node:assert/strict";
import { daysBetween, formatShortDate, formatUsd } from "../pro/format.js";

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
  RealDate.now = () => {
    clockReads++;
    return realNow();
  };
  globalThis.Date = new Proxy(RealDate, {
    construct(target, args) {
      if (args.length === 0) clockReads++;
      return Reflect.construct(target, args);
    },
  });
  try {
    formatUsd(12.34, { signed: true });
    formatUsd(-0.004);
    formatShortDate("2026-11-17");
    formatShortDate(1791936000000);
    daysBetween("2026-10-14", "2026-11-13");
  } finally {
    globalThis.Date = RealDate;
    RealDate.now = realNow;
  }
  assert.equal(clockReads, 0);
});

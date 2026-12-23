import test from "node:test";
import assert from "node:assert/strict";

import { niceMax, renderSparkline, renderSpendChart } from "../pro/chart.js";

// Invented sample data only.
function makeRows(count, valueAt = (i) => (i % 5) * 0.4, start = "2026-10-01") {
  const base = Date.parse(`${start}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) => ({
    date: new Date(base + i * 86400000).toISOString().slice(0, 10),
    spendUsd: valueAt(i),
  }));
}

// Simple XML well-formedness check: every tag closes in order, attributes are
// quoted, and no raw "<" or unescaped "&" appears in text or attribute values.
function assertWellFormed(svg) {
  const stack = [];
  const tagRe = /<(\/?)([A-Za-z][\w-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/gy;
  let pos = 0;
  while (pos < svg.length) {
    const lt = svg.indexOf("<", pos);
    const text = svg.slice(pos, lt === -1 ? svg.length : lt);
    assert.ok(!text.includes(">"), `raw ">" in text: ${text}`);
    assert.ok(!/&(?!(amp|lt|gt|quot|#39);)/.test(text), `unescaped "&" in text: ${text}`);
    if (lt === -1) break;
    tagRe.lastIndex = lt;
    const m = tagRe.exec(svg);
    assert.ok(m, `malformed tag at ${lt}: ${svg.slice(lt, lt + 60)}`);
    const [, closing, name, attrs, selfClosing] = m;
    assert.ok(!/&(?!(amp|lt|gt|quot|#39);)/.test(attrs), `unescaped "&" in attrs: ${attrs}`);
    if (closing) {
      assert.equal(stack.pop(), name, `unbalanced </${name}>`);
    } else if (!selfClosing) {
      stack.push(name);
    }
    pos = tagRe.lastIndex;
  }
  assert.deepEqual(stack, [], "unclosed tags");
  assert.ok(svg.startsWith("<svg "));
  assert.ok(svg.endsWith("</svg>"));
}

const count = (s, re) => (s.match(re) || []).length;

test("niceMax rounds up to 1, 2, 2.5, 5 times a power of ten", () => {
  assert.equal(niceMax(1), 1);
  assert.equal(niceMax(1.01), 2);
  assert.equal(niceMax(2), 2);
  assert.equal(niceMax(2.1), 2.5);
  assert.equal(niceMax(2.5), 2.5);
  assert.equal(niceMax(2.51), 5);
  assert.equal(niceMax(5), 5);
  assert.equal(niceMax(5.01), 10);
  assert.equal(niceMax(10), 10);
  assert.equal(niceMax(3.185), 5);
  assert.equal(niceMax(37), 50);
  assert.equal(niceMax(250), 250);
  assert.equal(niceMax(999), 1000);
  assert.equal(niceMax(1234), 2000);
});

test("niceMax handles fractions without float noise", () => {
  assert.equal(niceMax(0.3), 0.5);
  assert.equal(niceMax(0.2), 0.2);
  assert.equal(niceMax(0.25), 0.25);
  assert.equal(niceMax(0.07), 0.1);
  assert.equal(niceMax(0.003), 0.005);
});

test("niceMax falls back to 1 for zero, negative and non-finite input", () => {
  for (const v of [0, -4, NaN, Infinity, -Infinity, null, undefined, "abc"]) {
    assert.equal(niceMax(v), 1);
  }
});

test("empty or missing rows give the placeholder", () => {
  for (const rows of [[], null, undefined, "nope", [null, undefined]]) {
    const svg = renderSpendChart(rows);
    assertWellFormed(svg);
    assert.match(svg, /No spend history yet/);
    assert.match(svg, /role="img"/);
    assert.doesNotMatch(svg, /xub-bar/);
  }
  assertWellFormed(renderSpendChart([], null));
});

test("the placeholder text can be replaced, and is escaped", () => {
  const svg = renderSpendChart([], { emptyText: 'No <spend> & "more"' });
  assertWellFormed(svg);
  assert.equal(count(svg, /No &lt;spend&gt; &amp; &quot;more&quot;/g), 2); // label and text
  assert.doesNotMatch(svg, /No spend history yet/);
});

test("all-null and non-finite values give the placeholder", () => {
  const rows = [
    { date: "2026-10-01", spendUsd: null },
    { date: "2026-10-02", spendUsd: NaN },
    { date: "2026-10-03", spendUsd: Infinity },
    { date: "2026-10-04" },
  ];
  assert.match(renderSpendChart(rows), /No spend history yet/);
});

test("normal case: labels, titles, axis and structure", () => {
  const rows = makeRows(30, (i) => (i === 29 ? 3.185 : 0.95));
  const svg = renderSpendChart(rows);
  assertWellFormed(svg);

  // 29 x 950 + 3185 = 30735 milli-dollars, half-up to the cent: $30.74. (This
  // used to assert total.toFixed(2), which encoded float noise as $30.73.)
  assert.ok(
    svg.includes(
      `aria-label="Daily spend, last 30 days. Total $30.74, peak $3.19 on Oct 30."`
    )
  );
  assert.match(svg, /width="268" height="96"/);
  assert.equal(count(svg, /<g class="xub-day/g), 30);
  assert.equal(count(svg, /<title>/g), 30);
  assert.equal(count(svg, /<path class="xub-bar"/g), 30);
  assert.ok(svg.includes("<title>Oct 30, 2026: $3.19</title>"));
  assert.ok(svg.includes("<title>Oct 1, 2026: $0.95</title>"));
  assert.match(svg, /class="xub-baseline"/);
  assert.match(svg, /class="xub-grid"/);
  assert.match(svg, /class="xub-ymax"[^>]*>\$5<\/text>/);
  assert.match(svg, /class="xub-xlabel" x="0"[^>]*>Oct 1<\/text>/);
  assert.match(svg, /class="xub-xlabel" x="268"[^>]*text-anchor="end"[^>]*>Oct 30<\/text>/);
});

test("uses popup CSS variables and no hardcoded colors", () => {
  const svg = renderSpendChart(makeRows(30), { capUsd: 1, cycleStart: "2026-10-15" });
  assert.match(svg, /var\(--text\)/);
  assert.match(svg, /var\(--text-muted\)/);
  assert.match(svg, /var\(--font-mono\)/);
  assert.doesNotMatch(svg, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(svg, /rgba?\(/);
  assert.doesNotMatch(svg, /gradient/i);
});

test("width and height options are honoured, bad ones fall back", () => {
  const svg = renderSpendChart(makeRows(5), { width: 400, height: 120 });
  assert.match(svg, /width="400" height="120" viewBox="0 0 400 120"/);
  const bad = renderSpendChart(makeRows(5), { width: NaN, height: -3, maxBars: 0 });
  assert.match(bad, /width="268" height="96"/);
  assertWellFormed(bad);
});

test("one row draws a single bar and one centred date label", () => {
  const svg = renderSpendChart([{ date: "2026-11-02", spendUsd: 1.5 }]);
  assertWellFormed(svg);
  assert.equal(count(svg, /<g class="xub-day/g), 1);
  assert.equal(count(svg, /class="xub-xlabel"/g), 1);
  assert.match(svg, /text-anchor="middle"[^>]*>Nov 2<\/text>/);
  assert.match(svg, /last 1 day\. Total \$1\.50, peak \$1\.50 on Nov 2\./);
});

test("all zeros draw stubs, not blanks, and no peak in the label", () => {
  const svg = renderSpendChart(makeRows(10, () => 0));
  assertWellFormed(svg);
  assert.equal(count(svg, /xub-bar-zero/g), 10);
  assert.equal(count(svg, /<path /g), 0);
  assert.match(svg, /aria-label="Daily spend, last 10 days\. Total \$0\.00\."/);
  assert.match(svg, /class="xub-ymax"[^>]*>\$1<\/text>/);
});

test("zero days inside real data are stubs; missing days draw no mark", () => {
  const svg = renderSpendChart([
    { date: "2026-10-01", spendUsd: 2 },
    { date: "2026-10-02", spendUsd: 0 },
    { date: "2026-10-03", spendUsd: NaN },
    { date: "2026-10-04", spendUsd: null },
    { date: "2026-10-05", spendUsd: Infinity },
    { date: "2026-10-06", spendUsd: "1.25" },
  ]);
  assertWellFormed(svg);
  assert.equal(count(svg, /xub-bar-zero/g), 1);
  assert.equal(count(svg, /<path class="xub-bar"/g), 2);
  assert.equal(count(svg, /: no data<\/title>/g), 3);
  assert.equal(count(svg, /<g class="xub-day/g), 6);
  assert.doesNotMatch(svg, /NaN|Infinity|undefined|null/);
  assert.match(svg, /Total \$3\.25, peak \$2\.00 on Oct 1\./);
});

test("negative values clamp to zero", () => {
  const svg = renderSpendChart([
    { date: "2026-10-01", spendUsd: -5 },
    { date: "2026-10-02", spendUsd: 1 },
  ]);
  assertWellFormed(svg);
  assert.equal(count(svg, /xub-bar-zero/g), 1);
  assert.match(svg, /Total \$1\.00/);
});

test("a single huge outlier keeps small days visible and coordinates finite", () => {
  const svg = renderSpendChart(makeRows(30, (i) => (i === 12 ? 4800 : 0.02)));
  assertWellFormed(svg);
  assert.match(svg, /class="xub-ymax"[^>]*>\$5000<\/text>/);
  assert.match(svg, /peak \$4800\.00 on Oct 13\./);
  assert.equal(count(svg, /<path class="xub-bar"/g), 30);
  assert.doesNotMatch(svg, /NaN|Infinity/);

  // Every bar is at least 2px tall and none rises above the plot top (y=13).
  const tops = [...svg.matchAll(/<path class="xub-bar" d="M[\d.]+,([\d.]+)V([\d.]+)/g)];
  assert.equal(tops.length, 30);
  for (const [, base, shoulder] of tops) {
    assert.ok(Number(base) - Number(shoulder) >= 0);
    assert.ok(Number(shoulder) >= 13);
  }
  const ys = [...svg.matchAll(/Q[\d.]+,([\d.]+) /g)].map((m) => Number(m[1]));
  assert.ok(Math.min(...ys) >= 13);
  assert.ok(ys.filter((y) => y <= 81).length >= 58, "small bars keep a 2px floor");
});

test("more rows than maxBars keeps only the most recent", () => {
  const rows = makeRows(45, () => 1);
  const svg = renderSpendChart(rows);
  assertWellFormed(svg);
  assert.equal(count(svg, /<g class="xub-day/g), 30);
  assert.ok(!svg.includes("Oct 15, 2026"));
  assert.ok(svg.includes("<title>Oct 16, 2026: $1.00</title>"));
  assert.ok(svg.includes("<title>Nov 14, 2026: $1.00</title>"));
  assert.match(svg, /last 30 days\. Total \$30\.00/);

  const seven = renderSpendChart(rows, { maxBars: 7 });
  assert.equal(count(seven, /<g class="xub-day/g), 7);
  assert.match(seven, /last 7 days\. Total \$7\.00/);
});

test("today's bar is distinguished and labelled as partial", () => {
  const rows = makeRows(10, () => 1);
  const svg = renderSpendChart(rows, { today: "2026-10-10" });
  assertWellFormed(svg);
  assert.equal(count(svg, /xub-bar-today/g), 1);
  assert.equal(count(svg, /<path class="xub-bar"/g), 9);
  assert.ok(svg.includes("<title>Oct 10, 2026: $1.00 so far (today)</title>"));

  const none = renderSpendChart(rows, { today: "2026-12-25" });
  assert.equal(count(none, /xub-bar-today/g), 0);
});

test("billing cycle marker appears only inside the window", () => {
  const rows = makeRows(20, () => 1);
  const byDate = renderSpendChart(rows, { cycleStart: "2026-10-11" });
  assertWellFormed(byDate);
  assert.equal(count(byDate, /class="xub-cycle"/g), 1);
  assert.ok(byDate.includes("<title>Billing cycle starts Oct 11, 2026</title>"));
  // Marker sits on the boundary before bar index 10: x = 10 * 268 / 20.
  assert.match(byDate, /class="xub-cycle" x1="134"/);

  const byEpoch = renderSpendChart(rows, {
    cycleStart: Date.parse("2026-10-11T07:30:00Z"),
  });
  assert.equal(count(byEpoch, /class="xub-cycle"/g), 1);

  for (const cycleStart of [null, "2026-10-01", "2026-09-01", "garbage", NaN]) {
    assert.equal(count(renderSpendChart(rows, { cycleStart }), /class="xub-cycle"/g), 0);
  }
});

test("cap line is drawn only when it falls inside the y range", () => {
  const rows = makeRows(10, () => 4);
  const inside = renderSpendChart(rows, { capUsd: 3 });
  assertWellFormed(inside);
  assert.equal(count(inside, /class="xub-cap"/g), 1);
  assert.match(inside, />cap \$3<\/text>/);
  assert.match(inside, /Spend cap \$3\.00\."/);

  for (const capUsd of [null, 0, -1, NaN, 50]) {
    assert.equal(count(renderSpendChart(rows, { capUsd }), /class="xub-cap"/g), 0);
  }
});

test("hostile date strings are escaped everywhere", () => {
  const hostile = `"><script>alert('x')</script>&`;
  const svg = renderSpendChart(
    [
      { date: hostile, spendUsd: 9 },
      { date: "2026-10-02", spendUsd: 1 },
      { date: `</svg><img src=x onerror="1">`, spendUsd: 2 },
    ],
    { today: hostile, cycleStart: hostile }
  );
  assertWellFormed(svg);
  assert.doesNotMatch(svg, /<script/i);
  assert.doesNotMatch(svg, /<img/i);
  assert.equal(count(svg, /<\/svg>/g), 1);
  assert.ok(svg.includes("&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;"));
  // The peak date lands in the aria-label attribute, so it must not break out.
  const aria = /aria-label="([^"]*)"/.exec(svg)[1];
  assert.ok(aria.includes("peak $9.00 on &quot;&gt;&lt;script&gt;"));
});

test("output is deterministic", () => {
  const rows = makeRows(30);
  const opts = { today: "2026-10-30", cycleStart: "2026-10-20", capUsd: 2 };
  assert.equal(renderSpendChart(rows, opts), renderSpendChart(rows, opts));
});

test("sparkline: empty string for fewer than 2 finite points", () => {
  for (const values of [[], [1], null, undefined, "12", [NaN, 3], [null, undefined, Infinity]]) {
    assert.equal(renderSparkline(values), "");
  }
});

test("sparkline: polyline scaled into the box", () => {
  const svg = renderSparkline([0, 5, 10]);
  assertWellFormed(svg);
  assert.match(svg, /width="80" height="20"/);
  assert.match(svg, /<polyline points="1\.5,18\.5 40,10 78\.5,1\.5"/);
  assert.match(svg, /var\(--text\)/);
  assert.doesNotMatch(svg, /#[0-9a-fA-F]{3,8}\b/);

  const sized = renderSparkline([1, 2], { width: 40, height: 10 });
  assert.match(sized, /width="40" height="10"/);
});

test("sparkline: flat line when all values are equal", () => {
  const svg = renderSparkline([3, 3, 3]);
  assertWellFormed(svg);
  assert.match(svg, /points="1\.5,10 40,10 78\.5,10"/);
  assert.doesNotMatch(svg, /NaN/);
});

test("sparkline: non-finite values are skipped", () => {
  const svg = renderSparkline([1, NaN, null, 2, Infinity, 3]);
  assertWellFormed(svg);
  assert.equal(count(/points="([^"]*)"/.exec(svg)[1], /,/g), 3);
});

// ---- Second-pass tests: inputs the first pass did not cover. ----

const ariaOf = (svg) => /aria-label="([^"]*)"/.exec(svg)[1];
const xLabels = (svg) =>
  [...svg.matchAll(/class="xub-xlabel"[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);

test("exports are exactly the three specified functions", async () => {
  const mod = await import("../pro/chart.js");
  assert.deepEqual(Object.keys(mod).sort(), ["niceMax", "renderSparkline", "renderSpendChart"]);
  assert.equal(typeof renderSpendChart([]), "string");
  assert.equal(typeof renderSparkline([]), "string");
  assert.equal(typeof niceMax(3), "number");
});

test("money rounds half-up to the cent, without float noise", () => {
  const svg = renderSpendChart([
    { date: "2026-10-01", spendUsd: 1.005 },
    { date: "2026-10-02", spendUsd: 0.615 },
    { date: "2026-10-03", spendUsd: 0.1 },
    { date: "2026-10-04", spendUsd: 0.2 },
  ]);
  assert.ok(svg.includes("<title>Oct 1, 2026: $1.01</title>"));
  assert.ok(svg.includes("<title>Oct 2, 2026: $0.62</title>"));
  assert.equal(ariaOf(svg), "Daily spend, last 4 days. Total $1.92, peak $1.01 on Oct 1.");

  // The spec's own example: 3185 milli-dollars reads $3.19.
  const example = renderSpendChart([{ date: "2026-10-30", spendUsd: 3185 / 1000 }]);
  assert.match(example, /peak \$3\.19 on Oct 30\./);
});

test("sub-cent spend is not shown as $0.00", () => {
  const svg = renderSpendChart([
    { date: "2026-10-01", spendUsd: 0.001 },
    { date: "2026-10-02", spendUsd: 0.004 },
  ]);
  assertWellFormed(svg);
  assert.ok(svg.includes("<title>Oct 1, 2026: &lt;$0.01</title>"));
  assert.equal(ariaOf(svg), "Daily spend, last 2 days. Total &lt;$0.01, peak &lt;$0.01 on Oct 2.");
  assert.equal(count(svg, /<path class="xub-bar"/g), 2);
  assert.match(svg, /class="xub-ymax"[^>]*>\$0\.005<\/text>/);
});

test("niceMax never returns less than the value, zero, or a non-finite number", () => {
  // Deterministic sweep across 24 orders of magnitude.
  for (let e = -12; e <= 12; e++) {
    for (const m of [1, 1.0001, 1.5, 2, 2.0001, 2.5, 2.5001, 3, 4.999, 5, 5.0001, 7, 9.999]) {
      const v = m * 10 ** e;
      const nice = niceMax(v);
      assert.ok(Number.isFinite(nice) && nice > 0, `niceMax(${v}) = ${nice}`);
      assert.ok(nice >= v * (1 - 1e-9), `niceMax(${v}) = ${nice} is below the value`);
      assert.ok(nice <= v * 2.0001, `niceMax(${v}) = ${nice} overshoots`);
    }
  }
  assert.equal(niceMax(0.1 + 0.2), 0.5);
  assert.equal(niceMax(1e-7), 1e-7);
  assert.equal(niceMax(1e15), 1e15);
  assert.equal(niceMax("3"), 5);
});

test("niceMax at the edges of the double range stays usable", () => {
  assert.equal(niceMax(Number.MIN_VALUE), Number.MIN_VALUE);
  assert.equal(niceMax(1.5e308), 1.5e308);
  assert.equal(niceMax(Number.MAX_VALUE), Number.MAX_VALUE);
  for (const spendUsd of [Number.MIN_VALUE, 1e308, Number.MAX_VALUE]) {
    const svg = renderSpendChart([
      { date: "2026-10-01", spendUsd },
      { date: "2026-10-02", spendUsd },
    ]);
    assertWellFormed(svg);
    assert.doesNotMatch(svg, /NaN|Infinity/);
  }
});

test("rows given out of order are drawn ascending, without mutating the input", () => {
  const rows = [
    { date: "2026-10-03", spendUsd: 3 },
    { date: "2026-10-01", spendUsd: 1 },
    { date: "2026-10-04", spendUsd: 4 },
    { date: "2026-10-02", spendUsd: 2 },
  ];
  const before = JSON.stringify(rows);
  const svg = renderSpendChart(rows, { maxBars: 3 });
  assert.equal(JSON.stringify(rows), before);
  assert.deepEqual(xLabels(svg), ["Oct 2", "Oct 4"]);
  assert.ok(!svg.includes("Oct 1, 2026"));
  const order = [...svg.matchAll(/<title>(Oct \d), 2026/g)].map((m) => m[1]);
  assert.deepEqual(order, ["Oct 2", "Oct 3", "Oct 4"]);
  assert.equal(svg, renderSpendChart([...rows].reverse(), { maxBars: 3 }));
});

test("frozen rows and options are accepted and left untouched", () => {
  const rows = Object.freeze(
    makeRows(5, (i) => i).map((r) => Object.freeze(r))
  );
  const opts = Object.freeze({ today: "2026-10-05", cycleStart: "2026-10-03", capUsd: 2 });
  const svg = renderSpendChart(rows, opts);
  assertWellFormed(svg);
  assert.equal(rows.length, 5);
  assert.equal(rows[4].spendUsd, 4);
});

test("month and year boundaries read correctly, with no local-time drift", () => {
  const svg = renderSpendChart(makeRows(4, () => 1, "2026-12-30"));
  assert.deepEqual(xLabels(svg), ["Dec 30", "Jan 2"]);
  assert.ok(svg.includes("<title>Dec 31, 2026: $1.00</title>"));
  assert.ok(svg.includes("<title>Jan 1, 2027: $1.00</title>"));
  // Leap day.
  const leap = renderSpendChart(makeRows(2, () => 1, "2028-02-29"));
  assert.deepEqual(xLabels(leap), ["Feb 29", "Mar 1"]);
});

test("timestamp-style row dates are read as their UTC day", () => {
  const svg = renderSpendChart(
    [
      { date: "2026-10-30T00:00:00.000Z", spendUsd: 1 },
      { date: "2026-10-31T00:00:00Z", spendUsd: 2 },
    ],
    { today: "2026-10-31" }
  );
  assert.ok(svg.includes("<title>Oct 30, 2026: $1.00</title>"));
  assert.ok(svg.includes("<title>Oct 31, 2026: $2.00 so far (today)</title>"));
});

test("cycleStart epoch ms uses the UTC day at both ends of the day", () => {
  const rows = makeRows(20, () => 1);
  const start = Date.parse("2026-10-11T00:00:00Z");
  for (const cycleStart of [start, start + 86399999, String(start), "2026-10-11T00:00:00Z"]) {
    const svg = renderSpendChart(rows, { cycleStart });
    assert.match(svg, /class="xub-cycle" x1="134"/, String(cycleStart));
    assert.ok(svg.includes("<title>Billing cycle starts Oct 11, 2026</title>"));
  }
  // One millisecond earlier is still the 10th.
  assert.match(renderSpendChart(rows, { cycleStart: start - 1 }), /class="xub-cycle" x1="120\.6"/);
  // After the window, absurd, or the wrong type: no marker and no throw.
  for (const cycleStart of ["2026-12-01", 8.64e15 + 1, -8.64e15 - 1, {}, [], true, "2026-13-40"]) {
    assert.equal(count(renderSpendChart(rows, { cycleStart }), /class="xub-cycle"/g), 0);
  }
});

test("cycle marker survives a gap in the rows on the start day", () => {
  const rows = makeRows(10, () => 1).filter((r) => r.date !== "2026-10-05");
  const svg = renderSpendChart(rows, { cycleStart: "2026-10-05" });
  assert.equal(count(svg, /class="xub-cycle"/g), 1);
  // Boundary sits before Oct 6, the fifth of nine bars: x = 4 * 268 / 9.
  assert.match(svg, /class="xub-cycle" x1="119\.11"/);
});

test("today accepts epoch ms and marks a zero day as partial too", () => {
  const rows = makeRows(3, (i) => (i === 2 ? 0 : 1));
  const svg = renderSpendChart(rows, { today: Date.parse("2026-10-03T23:59:59Z") });
  assert.equal(count(svg, /xub-day-today/g), 1);
  assert.ok(svg.includes("<title>Oct 3, 2026: $0.00 so far (today)</title>"));
  assert.equal(count(svg, /xub-bar-zero/g), 1);
  for (const today of [null, undefined, NaN, {}, "", "garbage"]) {
    assert.equal(count(renderSpendChart(rows, { today }), /xub-day-today/g), 0);
  }
});

test("malformed rows and fields never throw", () => {
  const rows = [
    42,
    "row",
    [],
    {},
    { date: null, spendUsd: 1 },
    { date: 20261001, spendUsd: 1 },
    { date: Symbol("d"), spendUsd: 1 },
    { date: { toString() { throw new Error("boom"); } }, spendUsd: 1 },
    { date: "2026-02-31", spendUsd: 1 },
    { date: "2026-10-01", spendUsd: "" },
    { date: "2026-10-02", spendUsd: "  " },
    { date: "2026-10-03", spendUsd: "1e2" },
    { date: "2026-10-04", spendUsd: true },
    { date: "2026-10-05", spendUsd: [5] },
    { date: "2026-10-06", spendUsd: 10n },
    { date: "2026-10-07", spendUsd: {} },
  ];
  const svg = renderSpendChart(rows, { today: 5, cycleStart: {}, capUsd: "x", maxBars: "20" });
  assertWellFormed(svg);
  assert.doesNotMatch(svg, /NaN|Infinity|undefined|\[object/);
  // Strings and primitives are dropped; the 14 objects (arrays included) stay.
  assert.equal(count(svg, /<g class="xub-day/g), 14);
  // Only real numbers and numeric strings count: 5 x $1 + $100.
  assert.match(svg, /Total \$105\.00, peak \$100\.00 on Oct 3\./);

  for (const options of [null, undefined, "abc", 7, [], () => {}]) {
    assertWellFormed(renderSpendChart(makeRows(3), options));
  }
});

test("control characters and markup in dates cannot break the document", () => {
  const svg = renderSpendChart([
    { date: "a\u0000b\u0008c\u001f", spendUsd: 2 },
    { date: "]]><!-- x --><![CDATA[", spendUsd: 1 },
    { date: "&amp;&#60;&lt;", spendUsd: 1 },
    { date: "x\" onload=\"alert(1)", spendUsd: 1 },
    { date: "‮😀 <b>", spendUsd: 1 },
  ]);
  assertWellFormed(svg);
  assert.doesNotMatch(svg, /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
  assert.doesNotMatch(svg, /<!--|<!\[CDATA\[|<b>/);
  assert.ok(svg.includes("&amp;amp;&amp;#60;&amp;lt;"));
  assert.ok(svg.includes("peak $2.00 on abc."));
  // No attribute other than the ones the module writes itself.
  assert.doesNotMatch(svg, /\sonload="/);
});

test("very large inputs render quickly and stay bounded by maxBars", () => {
  const rows = makeRows(20000, (i) => (i % 97) / 10, "1990-01-01");
  const svg = renderSpendChart(rows);
  assertWellFormed(svg);
  assert.equal(count(svg, /<g class="xub-day/g), 30);

  const wide = renderSpendChart(rows, { maxBars: 5000 });
  assertWellFormed(wide);
  assert.equal(count(wide, /<g class="xub-day/g), 5000);
  assert.doesNotMatch(wide, /NaN|Infinity|width="-|height="-/);
});

test("fractional and string options are coerced sensibly", () => {
  const rows = makeRows(10, () => 1);
  assert.equal(count(renderSpendChart(rows, { maxBars: 3.9 }), /<g class="xub-day/g), 3);
  assert.equal(count(renderSpendChart(rows, { maxBars: 0.4 }), /<g class="xub-day/g), 1);
  assert.equal(count(renderSpendChart(rows, { maxBars: Infinity }), /<g class="xub-day/g), 10);
  assert.equal(count(renderSpendChart(rows, { maxBars: "4" }), /<g class="xub-day/g), 4);
  assert.match(renderSpendChart(rows, { width: "300", height: "100" }), /width="300" height="100"/);
});

test("a height too small for the labels is raised so nothing draws outside the box", () => {
  const svg = renderSpendChart(makeRows(5, () => 1), { height: 10 });
  assertWellFormed(svg);
  const h = Number(/ height="([\d.]+)"/.exec(svg)[1]);
  const baseY = Number(/class="xub-baseline"[^>]*y1="([\d.]+)"/.exec(svg)[1]);
  const labelY = Number(/class="xub-xlabel"[^>]*y="([\d.]+)"/.exec(svg)[1]);
  assert.ok(baseY < labelY && labelY <= h, `baseline ${baseY}, label ${labelY}, height ${h}`);
});

test("every drawn coordinate stays inside the viewBox", () => {
  const cases = [
    [makeRows(30, (i) => (i * 7) % 11), {}],
    [makeRows(1, () => 5), {}],
    [makeRows(2, () => 0.01), { width: 40, height: 40 }],
    [makeRows(30, (i) => (i === 3 ? 999 : 0.001)), { capUsd: 999, cycleStart: "2026-10-09" }],
  ];
  for (const [rows, opts] of cases) {
    const svg = renderSpendChart(rows, opts);
    const [w, h] = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg).slice(1).map(Number);
    for (const m of svg.matchAll(/\s(x|x1|x2|y|y1|y2)="(-?[\d.]+)"/g)) {
      const limit = m[1].startsWith("x") ? w : h;
      assert.ok(Number(m[2]) >= 0 && Number(m[2]) <= limit, `${m[1]}=${m[2]} outside ${limit}`);
    }
    for (const d of svg.matchAll(/ d="([^"]*)"/g)) {
      assert.doesNotMatch(d[1], /-|NaN|Infinity/);
    }
  }
});

test("bars scale linearly to the y maximum and peak ties name the first day", () => {
  const svg = renderSpendChart([
    { date: "2026-10-01", spendUsd: 5 },
    { date: "2026-10-02", spendUsd: 2.5 },
    { date: "2026-10-03", spendUsd: 5 },
  ]);
  // Plot runs y=13..83 (70px) and niceMax(5) = 5, so $5 reaches the top.
  const tops = [...svg.matchAll(/V[\d.]+Q[\d.]+,([\d.]+) /g)].map((m) => Number(m[1]));
  assert.deepEqual(tops, [13, 48, 13]);
  assert.match(svg, /peak \$5\.00 on Oct 1\./);
});

test("cap line sits at the right height and equals-the-max is included", () => {
  const rows = makeRows(4, () => 4); // y max $5
  const svg = renderSpendChart(rows, { capUsd: 2.5 });
  assert.match(svg, /class="xub-cap" x1="0" y1="48"/);
  assert.match(svg, />cap \$2\.50<\/text>/);
  assert.equal(count(renderSpendChart(rows, { capUsd: 5 }), /class="xub-cap"/g), 1);
  assert.equal(count(renderSpendChart(rows, { capUsd: 5.01 }), /class="xub-cap"/g), 0);
  assert.equal(count(renderSpendChart(rows, { capUsd: "3" }), /class="xub-cap"/g), 1);
});

test("placeholder honours width, caps its height, and has one text node", () => {
  const svg = renderSpendChart([], { width: 200, height: 96 });
  assertWellFormed(svg);
  assert.match(svg, /width="200" height="40" viewBox="0 0 200 40"/);
  assert.match(svg, /aria-label="No spend history yet"/);
  assert.equal(count(svg, /<text /g), 1);
  assert.doesNotMatch(svg, /#[0-9a-fA-F]{3,8}\b/);
});

test("required structure is present for every non-empty chart", () => {
  for (const n of [1, 2, 7, 30]) {
    const svg = renderSpendChart(makeRows(n, (i) => i % 3));
    assert.match(svg, /^<svg [^>]*role="img"[^>]*aria-label="[^"]+"/);
    assert.equal(count(svg, /class="xub-grid"/g), 1);
    assert.equal(count(svg, /class="xub-ymax"/g), 1);
    assert.equal(count(svg, /class="xub-baseline"/g), 1);
    assert.equal(count(svg, /<title>/g), n);
    assert.equal(count(svg, /class="xub-xlabel"/g), n === 1 ? 1 : 2);
    assert.doesNotMatch(svg, /<style|<script|<defs|<legend|javascript:/i);
  }
});

test("sparkline: long series, descending data and odd options", () => {
  const long = renderSparkline(Array.from({ length: 200000 }, (_, i) => i % 13));
  assert.ok(long.startsWith("<svg ") && long.endsWith("</svg>"));
  assert.doesNotMatch(long, /NaN|Infinity/);

  assert.match(renderSparkline([10, 0]), /points="1\.5,1\.5 78\.5,18\.5"/);
  assert.match(renderSparkline([-5, 5]), /points="1\.5,18\.5 78\.5,1\.5"/);
  assert.match(renderSparkline(["1", "3"]), /points="1\.5,18\.5 78\.5,1\.5"/);

  for (const options of [null, undefined, "x", { width: -1, height: NaN }, { width: 0 }]) {
    assert.match(renderSparkline([1, 2], options), /width="80" height="20"/);
  }
  const tiny = renderSparkline([1, 2, 3], { width: 2, height: 2 });
  assertWellFormed(tiny);
  assert.match(tiny, /points="1,1 1,1 1,1"/);

  const input = [3, 1, 2];
  renderSparkline(input);
  assert.deepEqual(input, [3, 1, 2]);
  assert.equal(renderSparkline(input), renderSparkline([3, 1, 2]));
  assert.match(renderSparkline([1e308, -1e308]), /points="1\.5,1\.5 78\.5,18\.5"/);
});

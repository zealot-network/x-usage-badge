import { test } from "node:test";
import assert from "node:assert/strict";

import {
  HISTORY_VERSION,
  emptyHistory,
  buildSnapshot,
  calendarRows,
  mergeHistory,
  historyRows,
  summarizeHistory,
  toCsv,
} from "../pro/history.js";

// Invented sample data only.
const ts = (date) => String(Date.parse(`${date}T00:00:00Z`));

const SPEND = {
  fromDate: "2031-03-01",
  toDate: "2031-03-03",
  totalSpend: "4750",
  dailySpend: [
    { date: "2031-03-01", value: "1250" },
    { date: "2031-03-02", value: "0" },
    { date: "2031-03-03", value: "3500" },
  ],
};

const EVENT_USAGE = {
  usage: {
    "prod-a": {
      groups: {
        Post: {
          usage: "30",
          usageDataPoints: [
            { timestamp: ts("2031-03-01"), value: "10" },
            { timestamp: ts("2031-03-02"), value: "0" },
            { timestamp: ts("2031-03-03"), value: "20" },
          ],
        },
        User: {
          usage: "4",
          usageDataPoints: [{ timestamp: ts("2031-03-03"), value: "4" }],
        },
        _total: {
          usage: "34",
          usageDataPoints: [{ timestamp: ts("2031-03-03"), value: "999" }],
        },
      },
      _total: { usage: "34" },
    },
    "prod-b": {
      groups: {
        Post: {
          usage: "5",
          usageDataPoints: [{ timestamp: ts("2031-03-03"), value: "5" }],
        },
        Like: {
          usage: "2",
          usageDataPoints: [{ timestamp: ts("2031-03-01"), value: "2" }],
        },
      },
    },
    _total: {
      groups: {
        Post: { usage: "999", usageDataPoints: [{ timestamp: ts("2031-03-03"), value: "999" }] },
      },
    },
  },
};

function sampleSnapshot() {
  return buildSnapshot({
    spend: SPEND,
    eventUsage: EVENT_USAGE,
    balanceUsd: 12.5,
    today: "2031-03-03",
  });
}

// ─── emptyHistory ───────────────────────────────────────────────────────────

test("emptyHistory returns a fresh versioned object each call", () => {
  const a = emptyHistory();
  assert.deepEqual(a, { version: HISTORY_VERSION, days: {} });
  assert.equal(typeof HISTORY_VERSION, "number");
  assert.notEqual(a, emptyHistory());
  assert.notEqual(a.days, emptyHistory().days);
});

// ─── buildSnapshot ──────────────────────────────────────────────────────────

test("buildSnapshot converts milli-dollars and keeps zero days", () => {
  const snap = sampleSnapshot();
  assert.equal(snap.today, "2031-03-03");
  assert.equal(snap.balanceUsd, 12.5);
  assert.deepEqual(snap.dailySpend, [
    { date: "2031-03-01", usd: 1.25 },
    { date: "2031-03-02", usd: 0 },
    { date: "2031-03-03", usd: 3.5 },
  ]);
});

test("buildSnapshot sums across two product ids and ignores _total", () => {
  const snap = sampleSnapshot();
  assert.deepEqual(Object.keys(snap.dailyEvents), ["Like", "Post", "User"]);
  assert.deepEqual(snap.dailyEvents.Post, [
    { date: "2031-03-01", count: 10 },
    { date: "2031-03-02", count: 0 },
    { date: "2031-03-03", count: 25 },
  ]);
  assert.deepEqual(snap.dailyEvents.User, [{ date: "2031-03-03", count: 4 }]);
  assert.deepEqual(snap.dailyEvents.Like, [{ date: "2031-03-01", count: 2 }]);
});

test("buildSnapshot maps a timestamp to its UTC day", () => {
  const lateEvening = Date.parse("2031-03-01T23:59:59Z");
  const snap = buildSnapshot({
    eventUsage: {
      usage: { p: { groups: { Post: { usageDataPoints: [{ timestamp: lateEvening, value: 3 }] } } } },
    },
    today: "2031-03-02",
  });
  assert.deepEqual(snap.dailyEvents.Post, [{ date: "2031-03-01", count: 3 }]);
});

test("buildSnapshot with empty inputs returns an empty snapshot", () => {
  const empty = { today: null, balanceUsd: null, dailySpend: [], dailyEvents: {} };
  assert.deepEqual(buildSnapshot(), empty);
  assert.deepEqual(buildSnapshot({}), empty);
  assert.deepEqual(
    buildSnapshot({ spend: null, eventUsage: null, balanceUsd: NaN, today: undefined }),
    empty
  );
  assert.deepEqual(
    buildSnapshot({ spend: {}, eventUsage: { usage: {} }, balanceUsd: null, today: "nope" }),
    empty
  );
  assert.deepEqual(
    buildSnapshot({ spend: { dailySpend: "x" }, eventUsage: { usage: { p: null, q: { groups: 7 } } } }),
    empty
  );
});

test("buildSnapshot skips non-numeric strings and bad dates", () => {
  const snap = buildSnapshot({
    spend: {
      dailySpend: [
        { date: "2031-03-01", value: "abc" },
        { date: "2031-03-02", value: "" },
        { date: "2031-02-31", value: "100" },
        { date: "03/04/2031", value: "100" },
        null,
        { date: "2031-03-05", value: "250" },
      ],
    },
    eventUsage: {
      usage: {
        p: {
          groups: {
            Post: {
              usageDataPoints: [
                { timestamp: "not-a-time", value: "5" },
                { timestamp: ts("2031-03-05"), value: "n/a" },
                { timestamp: "9".repeat(30), value: "5" },
                null,
                { timestamp: ts("2031-03-05"), value: "7" },
              ],
            },
            Empty: { usageDataPoints: [{ timestamp: "x", value: "y" }] },
          },
        },
      },
    },
    balanceUsd: "12",
    today: "2031-03-05",
  });
  assert.deepEqual(snap.dailySpend, [{ date: "2031-03-05", usd: 0.25 }]);
  assert.deepEqual(snap.dailyEvents, { Post: [{ date: "2031-03-05", count: 7 }] });
  assert.equal(snap.balanceUsd, null);
});

test("buildSnapshot keeps a negative balance", () => {
  assert.equal(buildSnapshot({ balanceUsd: -0.42, today: "2031-03-05" }).balanceUsd, -0.42);
});

// ─── mergeHistory ───────────────────────────────────────────────────────────

test("mergeHistory builds days from a snapshot, zero days included", () => {
  const history = mergeHistory(emptyHistory(), sampleSnapshot());
  assert.equal(history.version, HISTORY_VERSION);
  assert.deepEqual(Object.keys(history.days), ["2031-03-01", "2031-03-02", "2031-03-03"]);
  assert.deepEqual(history.days["2031-03-01"], {
    spendUsd: 1.25,
    byEvent: { Like: 2, Post: 10 },
    balanceUsd: null,
  });
  assert.deepEqual(history.days["2031-03-02"], {
    spendUsd: 0,
    byEvent: { Post: 0 },
    balanceUsd: null,
  });
  assert.deepEqual(history.days["2031-03-03"], {
    spendUsd: 3.5,
    byEvent: { Post: 25, User: 4 },
    balanceUsd: 12.5,
  });
});

test("mergeHistory replaces a value that grows between two merges", () => {
  const first = mergeHistory(null, {
    today: "2031-03-03",
    balanceUsd: 20,
    dailySpend: [{ date: "2031-03-03", usd: 1 }],
    dailyEvents: { Post: [{ date: "2031-03-03", count: 10 }] },
  });
  const second = mergeHistory(first, {
    today: "2031-03-03",
    balanceUsd: 18.5,
    dailySpend: [{ date: "2031-03-03", usd: 2.5 }],
    dailyEvents: { Post: [{ date: "2031-03-03", count: 40 }] },
  });
  // Replaced, not added.
  assert.deepEqual(second.days["2031-03-03"], {
    spendUsd: 2.5,
    byEvent: { Post: 40 },
    balanceUsd: 18.5,
  });
});

test("mergeHistory keeps fields the snapshot does not mention", () => {
  const first = mergeHistory(null, sampleSnapshot());
  const second = mergeHistory(first, {
    today: "2031-03-04",
    balanceUsd: 9,
    dailySpend: [{ date: "2031-03-03", usd: 4 }],
    dailyEvents: { User: [{ date: "2031-03-01", count: 1 }] },
  });
  assert.deepEqual(second.days["2031-03-01"], {
    spendUsd: 1.25,
    byEvent: { Like: 2, Post: 10, User: 1 },
    balanceUsd: null,
  });
  assert.deepEqual(second.days["2031-03-02"], first.days["2031-03-02"]);
  // Yesterday's balance stays on yesterday; today's goes on today only.
  assert.deepEqual(second.days["2031-03-03"], {
    spendUsd: 4,
    byEvent: { Post: 25, User: 4 },
    balanceUsd: 12.5,
  });
  assert.deepEqual(second.days["2031-03-04"], { spendUsd: null, byEvent: {}, balanceUsd: 9 });
});

test("mergeHistory does not record a null balance over a stored one", () => {
  const first = mergeHistory(null, { today: "2031-03-03", balanceUsd: 7, dailySpend: [], dailyEvents: {} });
  const second = mergeHistory(first, { today: "2031-03-03", balanceUsd: null, dailySpend: [], dailyEvents: {} });
  assert.equal(second.days["2031-03-03"].balanceUsd, 7);
});

test("mergeHistory prunes strictly older than maxDays before today", () => {
  const history = {
    version: HISTORY_VERSION,
    days: {
      "2031-02-28": { spendUsd: 1, byEvent: {}, balanceUsd: null },
      "2031-03-01": { spendUsd: 2, byEvent: {}, balanceUsd: null },
      "2031-03-02": { spendUsd: 3, byEvent: {}, balanceUsd: null },
    },
  };
  const snap = { today: "2031-03-11", balanceUsd: null, dailySpend: [], dailyEvents: {} };
  // 2031-03-01 is exactly 10 days before today: kept. The day before: dropped.
  const pruned = mergeHistory(history, snap, { maxDays: 10 });
  assert.deepEqual(Object.keys(pruned.days), ["2031-03-01", "2031-03-02"]);
  assert.deepEqual(Object.keys(mergeHistory(history, snap, { maxDays: 0 }).days), []);
  // Default keeps two years.
  assert.equal(Object.keys(mergeHistory(history, snap).days).length, 3);
  const old = { version: 1, days: { "2029-03-10": { spendUsd: 1 }, "2029-03-11": { spendUsd: 1 } } };
  assert.deepEqual(Object.keys(mergeHistory(old, snap).days), ["2029-03-11"]);
});

test("mergeHistory prunes old dates arriving in the snapshot itself", () => {
  const merged = mergeHistory(
    null,
    {
      today: "2031-03-11",
      balanceUsd: 1,
      dailySpend: [
        { date: "2031-03-01", usd: 1 },
        { date: "2031-03-10", usd: 2 },
      ],
      dailyEvents: {},
    },
    { maxDays: 5 }
  );
  assert.deepEqual(Object.keys(merged.days), ["2031-03-10", "2031-03-11"]);
});

test("mergeHistory without a valid today neither prunes nor records balance", () => {
  const history = { version: 1, days: { "2020-01-01": { spendUsd: 1, byEvent: {}, balanceUsd: null } } };
  const merged = mergeHistory(history, {
    today: null,
    balanceUsd: 5,
    dailySpend: [{ date: "2031-03-01", usd: 2 }],
    dailyEvents: {},
  });
  assert.deepEqual(Object.keys(merged.days), ["2020-01-01", "2031-03-01"]);
  assert.equal(merged.days["2031-03-01"].balanceUsd, null);
});

test("mergeHistory never mutates its inputs", () => {
  const history = mergeHistory(null, sampleSnapshot());
  const snapshot = {
    today: "2031-03-04",
    balanceUsd: 3,
    dailySpend: [{ date: "2031-03-03", usd: 9 }],
    dailyEvents: { Post: [{ date: "2031-03-03", count: 99 }] },
  };
  const historyBefore = structuredClone(history);
  const snapshotBefore = structuredClone(snapshot);
  const deepFreeze = (o) => {
    for (const v of Object.values(o)) if (v && typeof v === "object") deepFreeze(v);
    return Object.freeze(o);
  };
  deepFreeze(history);
  deepFreeze(snapshot);

  const merged = mergeHistory(history, snapshot, { maxDays: 1 });
  assert.deepEqual(history, historyBefore);
  assert.deepEqual(snapshot, snapshotBefore);
  assert.notEqual(merged, history);
  assert.notEqual(merged.days, history.days);
  assert.notEqual(merged.days["2031-03-03"], history.days["2031-03-03"]);
  assert.notEqual(merged.days["2031-03-03"].byEvent, history.days["2031-03-03"].byEvent);
  assert.equal(merged.days["2031-03-03"].byEvent.Post, 99);
});

test("mergeHistory tolerates a missing or malformed history", () => {
  const snap = sampleSnapshot();
  const expected = mergeHistory(emptyHistory(), snap);
  for (const bad of [undefined, null, 42, "history", [], {}, { version: 1 }, { version: 1, days: [] }, { days: "x" }]) {
    assert.deepEqual(mergeHistory(bad, snap), expected);
  }
});

test("mergeHistory starts fresh on an unknown future version", () => {
  const future = {
    version: HISTORY_VERSION + 1,
    days: { "2031-03-01": { spendUsd: 99, byEvent: { Post: 99 }, balanceUsd: 99 } },
  };
  const merged = mergeHistory(future, {
    today: "2031-03-03",
    balanceUsd: 1,
    dailySpend: [{ date: "2031-03-03", usd: 2 }],
    dailyEvents: {},
  });
  assert.equal(merged.version, HISTORY_VERSION);
  assert.deepEqual(Object.keys(merged.days), ["2031-03-03"]);
});

test("mergeHistory drops malformed stored days and values", () => {
  const messy = {
    version: 1,
    days: {
      "not-a-date": { spendUsd: 1 },
      "2031-03-01": null,
      "2031-03-02": { spendUsd: "abc", byEvent: { Post: "x", User: 3, Like: NaN }, balanceUsd: Infinity },
    },
  };
  const merged = mergeHistory(messy, null);
  assert.deepEqual(merged.days, {
    "2031-03-01": { spendUsd: null, byEvent: {}, balanceUsd: null },
    "2031-03-02": { spendUsd: null, byEvent: { User: 3 }, balanceUsd: null },
  });
});

test("mergeHistory tolerates a missing or malformed snapshot", () => {
  const history = mergeHistory(null, sampleSnapshot());
  for (const bad of [undefined, null, 7, "x", [], {}, { dailySpend: "x", dailyEvents: [], today: 5 }]) {
    assert.deepEqual(mergeHistory(history, bad), history);
  }
  assert.deepEqual(mergeHistory(undefined, undefined), emptyHistory());
  assert.deepEqual(
    mergeHistory(null, {
      today: "2031-03-03",
      dailySpend: [null, { date: "bad", usd: 1 }, { date: "2031-03-03", usd: "x" }],
      dailyEvents: { Post: "nope", User: [null, { date: "2031-03-03", count: "abc" }] },
    }),
    emptyHistory()
  );
});

test("mergeHistory ignores a __proto__ event key", () => {
  const snap = JSON.parse(
    '{"today":"2031-03-03","dailySpend":[],"dailyEvents":{"__proto__":[{"date":"2031-03-03","count":5}],"Post":[{"date":"2031-03-03","count":1}]}}'
  );
  const merged = mergeHistory(null, snap);
  assert.deepEqual(merged.days["2031-03-03"].byEvent, { Post: 1 });
  assert.equal(Object.getPrototypeOf(merged.days["2031-03-03"].byEvent), Object.prototype);
  assert.equal({}.polluted, undefined);
});

// ─── historyRows ────────────────────────────────────────────────────────────

test("historyRows returns sorted rows with totals", () => {
  const history = mergeHistory(null, sampleSnapshot());
  // Scramble insertion order to prove the sort.
  const scrambled = {
    version: history.version,
    days: Object.fromEntries(Object.entries(history.days).reverse()),
  };
  assert.deepEqual(historyRows(scrambled), [
    {
      date: "2031-03-01",
      spendUsd: 1.25,
      posts: 10,
      users: 0,
      totalEvents: 12,
      balanceUsd: null,
      byEvent: { Like: 2, Post: 10 },
    },
    {
      date: "2031-03-02",
      spendUsd: 0,
      posts: 0,
      users: 0,
      totalEvents: 0,
      balanceUsd: null,
      byEvent: { Post: 0 },
    },
    {
      date: "2031-03-03",
      spendUsd: 3.5,
      posts: 25,
      users: 4,
      totalEvents: 29,
      balanceUsd: 12.5,
      byEvent: { Post: 25, User: 4 },
    },
  ]);
});

test("historyRows bounds are inclusive and optional", () => {
  const history = mergeHistory(null, sampleSnapshot());
  const dates = (opts) => historyRows(history, opts).map((r) => r.date);
  assert.deepEqual(dates({ from: "2031-03-02" }), ["2031-03-02", "2031-03-03"]);
  assert.deepEqual(dates({ to: "2031-03-02" }), ["2031-03-01", "2031-03-02"]);
  assert.deepEqual(dates({ from: "2031-03-02", to: "2031-03-02" }), ["2031-03-02"]);
  assert.deepEqual(dates({ from: "2031-03-03", to: "2031-03-01" }), []);
  assert.deepEqual(dates({ from: "garbage", to: null }).length, 3);
});

test("historyRows handles empty and malformed history, and does not alias it", () => {
  assert.deepEqual(historyRows(emptyHistory()), []);
  assert.deepEqual(historyRows(null), []);
  assert.deepEqual(historyRows(undefined), []);
  assert.deepEqual(historyRows({ version: HISTORY_VERSION + 5, days: { "2031-03-01": {} } }), []);

  const history = mergeHistory(null, sampleSnapshot());
  const rows = historyRows(history);
  rows[0].byEvent.Post = 12345;
  assert.equal(history.days["2031-03-01"].byEvent.Post, 10);
});

// ─── summarizeHistory ───────────────────────────────────────────────────────

test("summarizeHistory totals the trailing window", () => {
  const history = mergeHistory(null, sampleSnapshot());
  assert.deepEqual(summarizeHistory(history, { today: "2031-03-03", days: 30 }), {
    days: 3,
    windowDays: 30,
    spendUsd: 4.75,
    posts: 35,
    users: 4,
    totalEvents: 41,
    avgDailySpendUsd: 1.583333,
    firstDate: "2031-03-01",
    lastDate: "2031-03-03",
  });
});

test("summarizeHistory window is inclusive of today and exactly `days` long", () => {
  const history = mergeHistory(null, sampleSnapshot());
  const two = summarizeHistory(history, { today: "2031-03-03", days: 2 });
  assert.equal(two.days, 2);
  assert.equal(two.firstDate, "2031-03-02");
  assert.equal(two.lastDate, "2031-03-03");
  assert.equal(two.spendUsd, 3.5);
  assert.equal(two.avgDailySpendUsd, 1.75);

  const one = summarizeHistory(history, { today: "2031-03-03", days: 1 });
  assert.equal(one.days, 1);
  assert.equal(one.posts, 25);

  // A window ending before any data is empty.
  const before = summarizeHistory(history, { today: "2031-02-20", days: 7 });
  assert.equal(before.days, 0);
  assert.equal(before.firstDate, null);
});

test("summarizeHistory averages only over days that have spend", () => {
  let history = mergeHistory(null, sampleSnapshot());
  history = mergeHistory(history, { today: "2031-03-04", balanceUsd: 5, dailySpend: [], dailyEvents: {} });
  const s = summarizeHistory(history, { today: "2031-03-04", days: 30 });
  assert.equal(s.days, 4);
  assert.equal(s.spendUsd, 4.75);
  assert.equal(s.avgDailySpendUsd, 1.583333);
});

test("summarizeHistory avoids float noise", () => {
  const history = mergeHistory(null, {
    today: "2031-03-03",
    dailySpend: [
      { date: "2031-03-01", usd: 0.1 },
      { date: "2031-03-02", usd: 0.2 },
    ],
    dailyEvents: {},
  });
  assert.equal(summarizeHistory(history, { today: "2031-03-03", days: 7 }).spendUsd, 0.3);
});

test("summarizeHistory handles empty and invalid inputs", () => {
  const zero = {
    days: 0,
    windowDays: 30,
    spendUsd: 0,
    posts: 0,
    users: 0,
    totalEvents: 0,
    avgDailySpendUsd: 0,
    firstDate: null,
    lastDate: null,
  };
  const history = mergeHistory(null, sampleSnapshot());
  assert.deepEqual(summarizeHistory(emptyHistory(), { today: "2031-03-03", days: 30 }), zero);
  assert.deepEqual(summarizeHistory(null, { today: "2031-03-03" }), zero);
  assert.deepEqual(summarizeHistory(history), zero);
  assert.deepEqual(summarizeHistory(history, { today: "junk" }), zero);
  assert.deepEqual(summarizeHistory(history, { today: "2031-03-03", days: 0 }), { ...zero, windowDays: 0 });
  assert.deepEqual(summarizeHistory(history, { today: "2031-03-03", days: NaN }), { ...zero, windowDays: 0 });
});

// ─── toCsv ──────────────────────────────────────────────────────────────────

test("toCsv writes header, sorted event columns, CRLF and 3-decimal spend", () => {
  const csv = toCsv(historyRows(mergeHistory(null, sampleSnapshot())));
  assert.equal(
    csv,
    "date,spend_usd,posts,users,total_events,balance_usd,Like,Post,User\r\n" +
      "2031-03-01,1.250,10,0,12,,2,10,\r\n" +
      "2031-03-02,0.000,0,0,0,,,0,\r\n" +
      "2031-03-03,3.500,25,4,29,12.5,,25,4\r\n"
  );
  assert.equal(csv.replace(/\r\n/g, "").includes("\n"), false);
});

test("toCsv with no rows is just the header", () => {
  const header = "date,spend_usd,posts,users,total_events,balance_usd\r\n";
  assert.equal(toCsv([]), header);
  assert.equal(toCsv(null), header);
  assert.equal(toCsv(undefined), header);
  assert.equal(toCsv("rows"), header);
  assert.equal(toCsv([null, 5, "x"]), header);
});

test("toCsv leaves null cells empty and negative numbers unquoted", () => {
  const csv = toCsv([
    { date: "2031-03-01", spendUsd: null, posts: 0, users: 0, totalEvents: 0, balanceUsd: -0.42, byEvent: {} },
    { date: "2031-03-02", spendUsd: -1.5, posts: 1, users: 2, totalEvents: 3, balanceUsd: null, byEvent: {} },
    { date: "2031-03-03" },
  ]);
  assert.equal(
    csv,
    "date,spend_usd,posts,users,total_events,balance_usd\r\n" +
      "2031-03-01,,0,0,0,-0.42\r\n" +
      "2031-03-02,-1.500,1,2,3,\r\n" +
      "2031-03-03,,,,,\r\n"
  );
});

test("toCsv applies RFC 4180 quoting", () => {
  const csv = toCsv([
    {
      date: "2031-03-01",
      spendUsd: 1,
      posts: 1,
      users: 0,
      totalEvents: 4,
      balanceUsd: 2,
      byEvent: { 'Say "hi"': 1, "A,B": 2, "Line\nBreak": 3, Plain: 4 },
    },
  ]);
  const lines = csv.split("\r\n");
  assert.equal(
    lines[0],
    'date,spend_usd,posts,users,total_events,balance_usd,"A,B","Line\nBreak",Plain,"Say ""hi"""'
  );
  assert.equal(lines[1], "2031-03-01,1.000,1,0,4,2,2,3,4,1");
  assert.equal(lines[2], "");
});

test("toCsv guards against spreadsheet formula injection", () => {
  const csv = toCsv([
    {
      date: "=HYPERLINK(\"http://example.invalid\",\"x\")",
      spendUsd: 1,
      posts: 0,
      users: 0,
      totalEvents: 0,
      balanceUsd: null,
      byEvent: { "=1+1": 1, "+SUM(A1)": 2, "-cmd": 3, "@import": 4, "-5": 5, Safe: 6 },
    },
  ]);
  const [header, row] = csv.split("\r\n");
  // "-5" is a plain number, so it is left alone; the rest get a leading quote.
  assert.equal(
    header,
    "date,spend_usd,posts,users,total_events,balance_usd,'+SUM(A1),-5,'-cmd,'=1+1,'@import,Safe"
  );
  assert.equal(
    row,
    '"\'=HYPERLINK(""http://example.invalid"",""x"")",1.000,0,0,0,,2,5,3,1,4,6'
  );
});

// ─── Second-pass review: adversarial cases ──────────────────────────────────

const pointsSnapshot = (points, key = "Post") =>
  buildSnapshot({ eventUsage: { usage: { p: { groups: { [key]: { usageDataPoints: points } } } } } });

test("null options never throw", () => {
  const empty = { today: null, balanceUsd: null, dailySpend: [], dailyEvents: {} };
  assert.deepEqual(buildSnapshot(null), empty);
  assert.deepEqual(buildSnapshot("junk"), empty);
  const history = mergeHistory(null, sampleSnapshot(), null);
  assert.equal(Object.keys(history.days).length, 3);
  assert.equal(historyRows(history, null).length, 3);
  assert.equal(summarizeHistory(history, null).days, 0);
  assert.deepEqual(mergeHistory(history, sampleSnapshot(), "junk"), history);
});

test("buildSnapshot splits days exactly at the UTC midnight boundary", () => {
  const snap = pointsSnapshot([
    { timestamp: Date.parse("2031-03-01T23:59:59.999Z"), value: 1 },
    { timestamp: Date.parse("2031-03-02T00:00:00.000Z"), value: 2 },
    // An offset timestamp is still filed under its UTC day, not the local one.
    { timestamp: Date.parse("2031-03-03T23:30:00-08:00"), value: 4 },
  ]);
  assert.deepEqual(snap.dailyEvents.Post, [
    { date: "2031-03-01", count: 1 },
    { date: "2031-03-02", count: 2 },
    { date: "2031-03-04", count: 4 },
  ]);
});

test("buildSnapshot reads second-resolution timestamps and the live sample shape", () => {
  const snap = pointsSnapshot([
    { timestamp: "1791936000000", value: "12" },
    { timestamp: 1791936000 + 86400, value: "3" },
  ]);
  assert.deepEqual(snap.dailyEvents.Post, [
    { date: "2026-10-14", count: 12 },
    { date: "2026-10-15", count: 3 },
  ]);
});

test("buildSnapshot never emits a date outside YYYY-MM-DD", () => {
  const snap = pointsSnapshot([
    { timestamp: 8.64e15, value: 1 },
    { timestamp: 253402300800000, value: 1 },
    { timestamp: -5, value: 1 },
    { timestamp: Infinity, value: 1 },
    { timestamp: {}, value: 1 },
    { timestamp: 253402300799999, value: 7 },
  ]);
  assert.deepEqual(snap.dailyEvents, { Post: [{ date: "9999-12-31", count: 7 }] });
});

test("buildSnapshot does not pollute built-ins through hostile event keys", () => {
  const groups = {};
  for (const key of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
    groups[key] = { usageDataPoints: [{ timestamp: ts("2031-03-01"), value: "5" }] };
  }
  const snap = buildSnapshot({ eventUsage: { usage: { p: { groups } } }, today: "2031-03-01" });
  assert.equal(Object["2031-03-01"], undefined);
  assert.equal(Object.prototype.toString["2031-03-01"], undefined);
  assert.equal(Object.prototype.hasOwnProperty["2031-03-01"], undefined);
  // The keys are legitimate event names, so they are kept as own properties.
  assert.deepEqual(Object.keys(snap.dailyEvents), ["constructor", "hasOwnProperty", "toString", "valueOf"]);
  assert.deepEqual(snap.dailyEvents.constructor, [{ date: "2031-03-01", count: 5 }]);

  const history = mergeHistory(null, snap);
  assert.equal(history.days["2031-03-01"].byEvent.constructor, 5);
  const rows = historyRows(history);
  assert.equal(rows[0].totalEvents, 20);
  assert.equal(rows[0].posts, 0);
  assert.equal(toCsv(rows).split("\r\n")[1], "2031-03-01,,0,0,20,,5,5,5,5");
});

test("buildSnapshot rejects hex and other non-decimal number strings", () => {
  const snap = buildSnapshot({
    spend: {
      dailySpend: [
        { date: "2031-03-01", value: "0x1F" },
        { date: "2031-03-02", value: "0b11" },
        { date: "2031-03-03", value: "Infinity" },
        { date: "2031-03-04", value: true },
        { date: "2031-03-05", value: [5] },
        { date: "2031-03-06", value: " 1500 " },
        { date: "2031-03-07", value: "1e3" },
      ],
    },
  });
  assert.deepEqual(snap.dailySpend, [
    { date: "2031-03-06", usd: 1.5 },
    { date: "2031-03-07", usd: 1 },
  ]);
});

test("buildSnapshot converts milli-dollars without float noise", () => {
  const values = ["1", "3185", "4350", "30670", "1005", "999999", "100", "200"];
  const snap = buildSnapshot({
    spend: {
      dailySpend: values.map((value, i) => ({ date: `2031-03-0${i + 1}`, value })),
    },
  });
  assert.deepEqual(
    snap.dailySpend.map((d) => d.usd),
    [0.001, 3.185, 4.35, 30.67, 1.005, 999.999, 0.1, 0.2]
  );
});

test("buildSnapshot sorts unordered input and lets a duplicate spend date replace", () => {
  const snap = buildSnapshot({
    spend: {
      dailySpend: [
        { date: "2031-03-03", value: "3000" },
        { date: "2031-03-01", value: "1000" },
        { date: "2031-03-03", value: "3500" },
      ],
    },
    eventUsage: {
      usage: {
        p: {
          groups: {
            Zed: { usageDataPoints: [{ timestamp: ts("2031-03-02"), value: 1 }] },
            Alpha: {
              usageDataPoints: [
                { timestamp: ts("2031-03-03"), value: 1 },
                { timestamp: ts("2031-03-01"), value: 2 },
              ],
            },
          },
        },
      },
    },
  });
  assert.deepEqual(snap.dailySpend, [
    { date: "2031-03-01", usd: 1 },
    { date: "2031-03-03", usd: 3.5 },
  ]);
  assert.deepEqual(Object.keys(snap.dailyEvents), ["Alpha", "Zed"]);
  assert.deepEqual(snap.dailyEvents.Alpha.map((d) => d.date), ["2031-03-01", "2031-03-03"]);
});

test("buildSnapshot is deterministic and leaves its inputs alone", () => {
  const spendBefore = structuredClone(SPEND);
  const usageBefore = structuredClone(EVENT_USAGE);
  assert.equal(JSON.stringify(sampleSnapshot()), JSON.stringify(sampleSnapshot()));
  assert.deepEqual(SPEND, spendBefore);
  assert.deepEqual(EVENT_USAGE, usageBefore);
});

test("mergeHistory handles extreme maxDays without throwing", () => {
  const history = mergeHistory(null, sampleSnapshot());
  const snap = { today: "2031-03-03", balanceUsd: 1, dailySpend: [], dailyEvents: {} };
  for (const maxDays of [1e9, 1e15, Number.MAX_VALUE, Infinity]) {
    assert.equal(Object.keys(mergeHistory(history, snap, { maxDays }).days).length, 3);
  }
  // Invalid values fall back to the default rather than wiping the history.
  for (const maxDays of [-1, NaN, -Infinity, null, "abc", {}]) {
    assert.equal(Object.keys(mergeHistory(history, snap, { maxDays }).days).length, 3);
  }
  assert.deepEqual(Object.keys(mergeHistory(history, snap, { maxDays: "1" }).days), [
    "2031-03-02",
    "2031-03-03",
  ]);
  assert.deepEqual(Object.keys(mergeHistory(history, snap, { maxDays: 1.9 }).days), [
    "2031-03-02",
    "2031-03-03",
  ]);
});

test("mergeHistory Infinity keeps data the default would prune", () => {
  const old = { version: 1, days: { "2020-01-01": { spendUsd: 1, byEvent: {}, balanceUsd: null } } };
  const snap = { today: "2031-03-03", dailySpend: [], dailyEvents: {} };
  assert.deepEqual(Object.keys(mergeHistory(old, snap).days), []);
  assert.deepEqual(Object.keys(mergeHistory(old, snap, { maxDays: Infinity }).days), ["2020-01-01"]);
});

test("mergeHistory prunes correctly across a leap day and near year 0", () => {
  const day = { spendUsd: 1, byEvent: {}, balanceUsd: null };
  const leap = { version: 1, days: { "2032-02-28": day, "2032-02-29": day, "2032-03-01": day } };
  const snap = (today) => ({ today, dailySpend: [], dailyEvents: {} });
  assert.deepEqual(Object.keys(mergeHistory(leap, snap("2032-03-02"), { maxDays: 2 }).days), [
    "2032-02-29",
    "2032-03-01",
  ]);
  const ancient = { version: 1, days: { "0000-01-01": day, "0000-01-05": day } };
  assert.deepEqual(Object.keys(mergeHistory(ancient, snap("0000-01-06"), { maxDays: 30 }).days), [
    "0000-01-01",
    "0000-01-05",
  ]);
  assert.deepEqual(Object.keys(mergeHistory(ancient, snap("0000-01-06"), { maxDays: 1 }).days), [
    "0000-01-05",
  ]);
});

test("mergeHistory keeps a stored zero and lets zero replace a value", () => {
  const first = mergeHistory(null, {
    today: "2031-03-03",
    dailySpend: [{ date: "2031-03-02", usd: 0 }, { date: "2031-03-03", usd: 5 }],
    dailyEvents: { Post: [{ date: "2031-03-02", count: 0 }, { date: "2031-03-03", count: 9 }] },
    balanceUsd: 0,
  });
  assert.deepEqual(first.days["2031-03-02"], { spendUsd: 0, byEvent: { Post: 0 }, balanceUsd: null });
  assert.equal(first.days["2031-03-03"].balanceUsd, 0);
  const second = mergeHistory(first, {
    today: "2031-03-03",
    dailySpend: [{ date: "2031-03-03", usd: 0 }],
    dailyEvents: { Post: [{ date: "2031-03-03", count: 0 }] },
    balanceUsd: -0.25,
  });
  assert.deepEqual(second.days["2031-03-03"], { spendUsd: 0, byEvent: { Post: 0 }, balanceUsd: -0.25 });
  assert.equal(second.days["2031-03-02"].spendUsd, 0);
});

test("mergeHistory keeps an event key the newer snapshot no longer reports", () => {
  const first = mergeHistory(null, {
    today: "2031-03-03",
    dailySpend: [],
    dailyEvents: { Like: [{ date: "2031-03-03", count: 2 }], Post: [{ date: "2031-03-03", count: 1 }] },
  });
  const second = mergeHistory(first, {
    today: "2031-03-03",
    dailySpend: [],
    dailyEvents: { Post: [{ date: "2031-03-03", count: 6 }] },
  });
  assert.deepEqual(second.days["2031-03-03"].byEvent, { Like: 2, Post: 6 });
});

test("mergeHistory output does not depend on merge order", () => {
  const a = { today: "2031-03-03", dailySpend: [{ date: "2031-03-01", usd: 1 }], dailyEvents: { Zed: [{ date: "2031-03-01", count: 1 }] } };
  const b = { today: "2031-03-03", dailySpend: [{ date: "2031-03-02", usd: 2 }], dailyEvents: { Alpha: [{ date: "2031-03-01", count: 2 }] } };
  const ab = mergeHistory(mergeHistory(null, a), b);
  const ba = mergeHistory(mergeHistory(null, b), a);
  assert.equal(JSON.stringify(ab), JSON.stringify(ba));
  assert.deepEqual(Object.keys(ab.days["2031-03-01"].byEvent), ["Alpha", "Zed"]);
  // Merging the same snapshot twice changes nothing.
  assert.equal(JSON.stringify(mergeHistory(ab, b)), JSON.stringify(ab));
});

test("mergeHistory records the balance only on today, even with a future-dated entry", () => {
  const merged = mergeHistory(null, {
    today: "2031-03-03",
    balanceUsd: 4,
    dailySpend: [{ date: "2031-03-02", usd: 1 }, { date: "2031-03-09", usd: 2 }],
    dailyEvents: {},
  });
  assert.deepEqual(
    Object.entries(merged.days).map(([date, d]) => [date, d.balanceUsd]),
    [["2031-03-02", null], ["2031-03-03", 4], ["2031-03-09", null]]
  );
});

test("mergeHistory survives a JSON round trip and a string version", () => {
  const history = mergeHistory(null, sampleSnapshot());
  const revived = JSON.parse(JSON.stringify(history));
  assert.deepEqual(mergeHistory(revived, null), history);
  assert.deepEqual(mergeHistory({ ...revived, version: "1" }, null), history);
  assert.deepEqual(mergeHistory({ ...revived, version: "2" }, null), emptyHistory());
  assert.deepEqual(mergeHistory({ ...revived, version: 1.5 }, null), emptyHistory());
});

test("mergeHistory handles a thousand days of daily data", () => {
  const dailySpend = [];
  const posts = [];
  const start = Date.parse("2029-01-01T00:00:00Z");
  for (let i = 0; i < 1000; i++) {
    const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
    dailySpend.push({ date, usd: (i % 7) / 1000 });
    posts.push({ date, count: i });
  }
  const today = dailySpend[999].date;
  const merged = mergeHistory(null, { today, balanceUsd: 1, dailySpend, dailyEvents: { Post: posts } });
  const dates = Object.keys(merged.days);
  assert.equal(dates.length, 731);
  assert.equal(dates[730], today);
  assert.equal(dates[0], dailySpend[999 - 730].date);
  assert.deepEqual(dates, [...dates].sort());
  const rows = historyRows(merged);
  assert.equal(rows.length, 731);
  assert.equal(toCsv(rows).split("\r\n").length, 733);
  assert.equal(summarizeHistory(merged, { today, days: 7 }).days, 7);
});

test("historyRows does not alias or mutate a frozen history", () => {
  const history = mergeHistory(null, sampleSnapshot());
  const before = structuredClone(history);
  for (const day of Object.values(history.days)) {
    Object.freeze(day.byEvent);
    Object.freeze(day);
  }
  Object.freeze(history.days);
  Object.freeze(history);
  const rows = historyRows(history, { from: "2031-03-01", to: "2031-03-03" });
  summarizeHistory(history, { today: "2031-03-03", days: 30 });
  toCsv(rows);
  assert.deepEqual(history, before);
  assert.notEqual(rows[2].byEvent, history.days["2031-03-03"].byEvent);
});

test("historyRows reads lower-case or missing event keys as zero posts and users", () => {
  const rows = historyRows({
    version: 1,
    days: { "2031-03-01": { spendUsd: 1, byEvent: { post: 5, user: 6, Posts: 7 }, balanceUsd: 2 } },
  });
  assert.equal(rows[0].posts, 0);
  assert.equal(rows[0].users, 0);
  assert.equal(rows[0].totalEvents, 18);
});

test("summarizeHistory handles extreme windows without throwing", () => {
  const history = mergeHistory(null, sampleSnapshot());
  for (const days of [1e9, 1e15, Number.MAX_VALUE, Infinity]) {
    const s = summarizeHistory(history, { today: "2031-03-03", days });
    assert.equal(s.days, 3);
    assert.equal(s.spendUsd, 4.75);
    assert.equal(s.firstDate, "2031-03-01");
  }
  assert.equal(summarizeHistory(history, { today: "2031-03-03", days: -5 }).days, 0);
  assert.equal(summarizeHistory(history, { today: "2031-03-03", days: 0.5 }).windowDays, 0);
  assert.equal(summarizeHistory(history, { today: "2031-03-03", days: 2.9 }).windowDays, 2);
  assert.equal(summarizeHistory(history, { today: "2031-03-03", days: "2" }).days, 2);
  assert.equal(summarizeHistory(history, { today: "0000-01-02", days: 30 }).days, 0);
});

test("summarizeHistory excludes days after today and spans a month boundary", () => {
  const day = (spendUsd, Post) => ({ spendUsd, byEvent: { Post }, balanceUsd: null });
  const history = {
    version: 1,
    days: {
      "2031-02-27": day(1, 1),
      "2031-02-28": day(2, 2),
      "2031-03-01": day(4, 4),
      "2031-03-02": day(8, 8),
    },
  };
  const s = summarizeHistory(history, { today: "2031-03-01", days: 2 });
  assert.deepEqual([s.days, s.spendUsd, s.posts, s.firstDate, s.lastDate], [2, 6, 6, "2031-02-28", "2031-03-01"]);
});

test("summarizeHistory rounds summed money", () => {
  const days = {};
  for (let i = 1; i <= 28; i++) {
    days[`2031-02-${String(i).padStart(2, "0")}`] = { spendUsd: 0.001, byEvent: {}, balanceUsd: null };
  }
  const s = summarizeHistory({ version: 1, days }, { today: "2031-02-28", days: 28 });
  assert.equal(s.spendUsd, 0.028);
  assert.equal(s.avgDailySpendUsd, 0.001);
  const zeros = summarizeHistory(
    { version: 1, days: { "2031-02-01": { spendUsd: 0, byEvent: {}, balanceUsd: null } } },
    { today: "2031-02-01", days: 1 }
  );
  assert.equal(zeros.avgDailySpendUsd, 0);
  assert.equal(zeros.days, 1);
});

test("toCsv formats money edge cases", () => {
  const row = (spendUsd, balanceUsd) => ({ date: "2031-03-01", spendUsd, posts: 0, users: 0, totalEvents: 0, balanceUsd, byEvent: {} });
  const cells = (spendUsd, balanceUsd) => toCsv([row(spendUsd, balanceUsd)]).split("\r\n")[1].split(",");
  assert.equal(cells(-0.0001, 0)[1], "0.000");
  assert.equal(cells(3.185, 0)[1], "3.185");
  assert.equal(cells(0.0004, 0)[1], "0.000");
  assert.equal(cells(1234567.8915, 0)[1], "1234567.892");
  assert.equal(cells(1.0005, 0)[1], "1.001");
  assert.equal(cells(-1.0005, 0)[1], "-1.001");
  assert.equal(cells(0.0005, 0)[1], "0.001");
  assert.equal(cells(1e21, 0)[1], "1e+21");
  assert.equal(cells(1e-9, 0)[1], "0.000");
  assert.equal(cells(30.67, 0)[1], "30.670");
  assert.equal(cells(NaN, Infinity)[1], "");
  assert.equal(cells(NaN, Infinity)[5], "");
  assert.equal(cells("2.5", "abc")[1], "2.500");
  assert.equal(cells("2.5", "abc")[5], "");
  assert.equal(cells(0, 12.100000000000001)[5], "12.1");
  assert.equal(cells(0, -0.0000001)[5], "0");
  assert.equal(cells(0, -3)[5], "-3");
});

test("toCsv never lets a hostile value reach a numeric column", () => {
  const csv = toCsv([
    { date: "2031-03-01", spendUsd: "=1+1", posts: "@x", users: "+1+1", totalEvents: "-2-2", balanceUsd: "=A1", byEvent: { Post: "=cmd|' /C calc'!A0" } },
  ]);
  assert.equal(csv.split("\r\n")[1], "2031-03-01,,,,,,");
});

test("toCsv guards tab, carriage return and mixed hostile date cells", () => {
  const line = (date) => toCsv([{ date }]).slice("date,spend_usd,posts,users,total_events,balance_usd\r\n".length);
  assert.equal(line("\t=1+1"), "'\t=1+1,,,,,\r\n");
  assert.equal(line("\r=1+1"), "\"'\r=1+1\",,,,,\r\n");
  assert.equal(line("-1+2"), "'-1+2,,,,,\r\n");
  assert.equal(line("+1.5e3"), "+1.5e3,,,,,\r\n");
  assert.equal(line("-"), "'-,,,,,\r\n");
  assert.equal(line("@"), "'@,,,,,\r\n");
  assert.equal(line("=a,\"b\""), "\"'=a,\"\"b\"\"\",,,,,\r\n");
  assert.equal(line("a=b"), "a=b,,,,,\r\n");
  assert.equal(line(42), "42,,,,,\r\n");
  assert.equal(line(null), ",,,,,\r\n");
});

test("toCsv gives every line the same number of cells", () => {
  const rows = [
    { date: "2031-03-01", spendUsd: 1, posts: 1, users: 0, totalEvents: 1, balanceUsd: null, byEvent: { Post: 1 } },
    { date: "2031-03-02", spendUsd: 2, posts: 0, users: 2, totalEvents: 5, balanceUsd: 1, byEvent: { User: 2, Like: 3 } },
    { date: "2031-03-03", spendUsd: 3, posts: 0, users: 0, totalEvents: 0, balanceUsd: 1, byEvent: null },
  ];
  const lines = toCsv(rows).split("\r\n").slice(0, -1);
  assert.equal(lines[0], "date,spend_usd,posts,users,total_events,balance_usd,Like,Post,User");
  assert.deepEqual(lines.map((l) => l.split(",").length), [9, 9, 9, 9]);
  assert.equal(lines[2], "2031-03-02,2.000,0,2,5,1,3,,2");
  assert.equal(toCsv(rows), toCsv(structuredClone(rows)));
});

test("the module exports exactly the specified API", async () => {
  const mod = await import("../pro/history.js");
  assert.deepEqual(Object.keys(mod).sort(), [
    "HISTORY_VERSION",
    "buildSnapshot",
    "calendarRows",
    "emptyHistory",
    "historyRows",
    "mergeHistory",
    "summarizeHistory",
    "toCsv",
  ]);
});

test("the module never reads the clock or touches chrome, DOM or network", async () => {
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(new URL("../pro/history.js", import.meta.url), "utf8");
  // Comments mention chrome.* and toISOString(); only the code is checked.
  const source = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.equal(/Date\.now\s*\(|new Date\(\s*\)|chrome\.|document\.|window\.|fetch\(|Math\.random/.test(source), false);
});

test("calendarRows gives one row per calendar day and agrees with the summary", () => {
  const day = (usd) => ({ spendUsd: usd, byEvent: { Post: 1 }, balanceUsd: null });
  const history = {
    version: 1,
    days: { "2030-11-01": day(10), "2031-02-27": day(1), "2031-03-01": day(2), "2031-03-02": day(5) },
  };
  const rows = calendarRows(history, { today: "2031-03-01", days: 4 });
  assert.deepEqual(rows.map((r) => [r.date, r.spendUsd]), [
    ["2031-02-26", null],
    ["2031-02-27", 1],
    ["2031-02-28", null],
    ["2031-03-01", 2],
  ]);
  const total = rows.reduce((sum, r) => sum + (r.spendUsd ?? 0), 0);
  assert.equal(total, summarizeHistory(history, { today: "2031-03-01", days: 4 }).spendUsd);
  assert.equal(calendarRows(null, { today: "2031-03-01" }).length, 30);
  assert.equal(calendarRows(history, { today: "2031-03-01", days: 365 }).length, 365);
  for (const bad of [null, {}, { today: "x" }, { today: "2031-03-01", days: 0 }, { today: "2031-03-01", days: Infinity }]) {
    assert.deepEqual(calendarRows(history, bad), []);
  }
});

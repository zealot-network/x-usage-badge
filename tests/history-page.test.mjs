// Runs the full-page history script on a fake DOM.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeDocument, settle } from "./fake-dom.mjs";

let doc;
let store;
let answers;
let onChanged;
let loads = 0;

const HIDDEN_AT_FIRST = ["locked", "locked-kept", "content", "empty", "accounts-note"];
const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const entry = (usd) => ({ spendUsd: usd, byEvent: {}, balanceUsd: null });

beforeEach(() => {
  doc = fakeDocument();
  for (const id of HIDDEN_AT_FIRST) doc.getElementById(id).hidden = true;
  store = {};
  answers = {};
  onChanged = null;
  globalThis.document = doc;
  globalThis.chrome = {
    runtime: { sendMessage: (msg, cb) => queueMicrotask(() => cb(answers[msg.type] ?? null)) },
    storage: {
      local: { get: (key, cb) => queueMicrotask(() => cb(key in store ? { [key]: store[key] } : {})) },
      onChanged: { addListener: (fn) => (onChanged = fn) },
    },
  };
});

const $ = (id) => doc.getElementById(id);
async function openPage() {
  await import(`../pro/history-page.js?load=${++loads}`);
  await settle();
}

test("the hidden attribute wins over the page's display rules", () => {
  const html = readFileSync(new URL("../history.html", import.meta.url), "utf8");
  assert.match(html, /\[hidden\] \{ display: none !important; \}/);
  for (const id of HIDDEN_AT_FIRST) assert.match(html, new RegExp(`id="${id}"[^>]* hidden>`), id);
});

test("locked with nothing stored: no kept-history row", async () => {
  answers.PRO_GET = { active: false, historyDays: 0, historyAccounts: 0 };
  await openPage();
  assert.equal($("locked").hidden, false);
  assert.equal($("locked-kept").hidden, true);
});

test("locked with history of another account: the row says so and goes away once deleted", async () => {
  answers.PRO_GET = { active: false, historyDays: 0, historyAccounts: 1 };
  await openPage();
  assert.equal($("locked-kept").hidden, false);
  assert.match($("locked-kept-text").textContent, /1 X developer account that is not signed in now/);
  assert.equal($("locked-delete").textContent, "Delete history for all accounts");
  answers.PRO_DELETE_HISTORY = { active: false, historyDays: 0, historyAccounts: 0 };
  await $("locked-delete").click();
  assert.equal($("locked-kept").hidden, false);
  await $("locked-delete").click();
  assert.equal($("locked-kept").hidden, true);
});

test("the page follows the signed-in account, and its chart agrees with its totals", async () => {
  const old = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [day(140 + i), entry(10)]));
  const recent = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [day(i), entry(1)]));
  store.usageState = { account: { id: "A", name: "Sample Co" } };
  store["proHistory:A"] = { version: 1, days: { ...old, ...recent } };
  store["proHistory:B"] = { version: 1, days: { [day(0)]: entry(7) } };
  answers.PRO_GET = { active: true, historyDays: 30, historyAccounts: 2 };
  await openPage();
  assert.match($("chart").innerHTML, /last 90 days\. Total \$15\.00, peak \$1\.00/);
  assert.match($("stats").textContent, /Last 30 days\$15\.00/);
  assert.equal($("rows").children.length, 30);
  assert.equal($("accounts-note").hidden, false);
  assert.match($("accounts-note").textContent, /shows the X developer account Sample Co\. History is also kept for 1 other account\./);
  assert.equal($("delete").textContent, "Delete history for all accounts");

  // The Console is now signed in as B.
  store.usageState = { account: { id: "B", name: "Other Co" } };
  await onChanged({ usageState: { newValue: store.usageState } }, "local");
  assert.match($("chart").innerHTML, /Total \$7\.00/);
  assert.equal($("rows").children.length, 1);
});

test("with only older history the chart says the range is empty, not the history", async () => {
  store.usageState = { account: { id: "A", name: "Sample Co" } };
  store["proHistory:A"] = { version: 1, days: { [day(120)]: entry(22) } };
  answers.PRO_GET = { active: true, historyDays: 1, historyAccounts: 1 };
  await openPage();
  assert.match($("chart").innerHTML, /aria-label="No spend recorded in the last 90 days"/);
  assert.equal($("rows").children.length, 1);

  store["proHistory:A"] = { version: 1, days: {} };
  await onChanged({ "proHistory:A": {} }, "local");
  assert.match($("chart").innerHTML, /aria-label="No spend history yet"/);
});

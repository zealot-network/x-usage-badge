// Runs the popup's Pro section (and popup.js around it) on a fake DOM.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fakeDocument, settle } from "./fake-dom.mjs";
import { normalizeAlertSettings } from "../pro/alerts.js";

let doc;
let sent;
let answers;
let store;
let opened;
let loads = 0;

const status = (extra = {}) => ({
  configured: true,
  active: false,
  licenseState: "none",
  licenseDisplay: null,
  licenseExpiresAt: null,
  historyDays: 0,
  historyAccounts: 0,
  checkoutUrl: "https://buy.polar.test/x-pro",
  portalUrl: "https://polar.test/portal",
  price: "$19",
  settings: normalizeAlertSettings({}),
  notifications: false,
  webhookAllowed: false,
  ...extra,
});

beforeEach(() => {
  doc = fakeDocument();
  sent = [];
  opened = [];
  store = {};
  answers = {};
  globalThis.document = doc;
  globalThis.setInterval = () => 0;
  globalThis.chrome = {
    runtime: {
      getURL: (p) => p,
      sendMessage(msg, cb) {
        sent.push(msg);
        queueMicrotask(() => cb(answers[msg.type] ?? null));
      },
    },
    storage: {
      local: {
        get(key, cb) {
          assert.equal(typeof key, "string", "the popup must never read the whole storage");
          queueMicrotask(() => cb(key in store ? { [key]: store[key] } : {}));
        },
      },
      onChanged: { addListener() {} },
    },
    permissions: { request: async () => true },
    tabs: { create: ({ url }) => opened.push(url) },
  };
});

async function openPopup({ pro, usageState }) {
  answers.PRO_GET = pro;
  answers.GET_USAGE_STATE = usageState;
  await import(`../popup.js?load=${++loads}`);
  for (const fn of doc.listeners.DOMContentLoaded) fn();
  await settle();
  return doc.getElementById("pro-slot");
}

// popup.js imports one shared copy of popup-pro.js, so each test starts by
// opening the popup, which rebuilds the section.
const button = (slot, text) => slot.all().find((n) => n.tagName === "BUTTON" && n.textContent === text);
const text = (slot) => slot.all().filter((n) => !n.children.length).map((n) => n.textContent).join("\n");

const SIGNED_OUT = { errorCode: "no_session", lastError: "Not signed in to the X Developer Console." };
const NO_ACCOUNT = { errorCode: "unknown", lastError: "No developer account found." };

test("without Console data the sign-in prompt shows and a key can still be entered", async () => {
  for (const usageState of [SIGNED_OUT, NO_ACCOUNT]) {
    const slot = await openPopup({ pro: status(), usageState });
    assert.equal(doc.getElementById("error-prompt").style.display, "");
    assert.equal(slot.hidden, false);
    slot.all().find((n) => n.attributes["aria-label"] === "License key" || n["aria-label"] === "License key").value = "KEY";
    answers.PRO_ACTIVATE = { ok: false, message: "No.", status: status() };
    await button(slot, "Activate").click();
    assert.deepEqual(sent.at(-1), { type: "PRO_ACTIVATE", key: "KEY" });
  }
});

test("without Console data an active key can still be removed", async () => {
  const slot = await openPopup({ pro: status({ active: true, licenseState: "active" }), usageState: SIGNED_OUT });
  assert.match(text(slot), /Not enough spend history yet/);
  const remove = button(slot, "Remove key");
  answers.PRO_REMOVE_LICENSE = { ...status(), seatNotFreed: false };
  await remove.click();
  await remove.click();
  assert.equal(sent.at(-1).type, "PRO_REMOVE_LICENSE");
  assert.match(text(slot), /^Key removed from this browser\.$/m);
});

test("removing a key says when its seat was not freed", async () => {
  const slot = await openPopup({ pro: status({ licenseState: "paused", licenseDisplay: "••••1234" }), usageState: {} });
  const remove = button(slot, "Remove key");
  answers.PRO_REMOVE_LICENSE = { ...status(), seatNotFreed: true };
  await remove.click();
  await remove.click();
  assert.match(text(slot), /its seat at Polar was not freed\. You can free it on your Polar purchases page\./);
});

test("the upgrade card names what is stored and links the terms and refund policy", async () => {
  const slot = await openPopup({ pro: status(), usageState: {} });
  const consent = slot.querySelector("#pro-consent").textContent;
  for (const part of [/spend, usage counts and credit balance/, /up to two years/, /only on this device/, /earlier days filled in where the Console provides them/]) {
    assert.match(consent, part);
  }
  assert.match(text(slot), /one person, up to 5 Chrome profiles/);
  await button(slot, "Terms of sale").click();
  await button(slot, "Refund policy").click();
  assert.deepEqual(opened, ["https://badges.zealot.company/terms/", "https://badges.zealot.company/refunds/"]);
});

test("the kept-history row says when deleting clears more than one account", async () => {
  const slot = await openPopup({ pro: status({ historyDays: 3, historyAccounts: 2 }), usageState: {} });
  const del = button(slot, "Delete history for all accounts");
  await del.click();
  assert.equal(del.textContent, "Click again to delete the history of all accounts");
  answers.PRO_DELETE_HISTORY = status();
  await del.click();
  assert.match(text(slot), /The spend history of all accounts was deleted/);
  assert.equal(button(slot, "Delete history for all accounts"), undefined);
});

test("alert settings: the webhook note comes before Save, and too many thresholds are refused", async () => {
  const slot = await openPopup({ pro: status({ active: true, licenseState: "active" }), usageState: {} });
  const nodes = slot.all();
  const note = slot.querySelector("#pro-webhook-note");
  assert.match(note.textContent, /developer account name and the spend, cap or balance figures/);
  assert.ok(nodes.indexOf(note) < nodes.indexOf(button(slot, "Save")));

  const field = nodes.find((n) => n.value === "50, 80, 100");
  field.value = "10, 20, 30, 40, 50, 60, 80, 100";
  await button(slot, "Save").click();
  assert.equal(sent.some((m) => m.type === "PRO_SAVE_SETTINGS"), false);
  assert.match(text(slot), /up to 6 different thresholds, and you entered 8/);

  field.value = "10, 20, 30, 40, 50, 50, 60";
  answers.PRO_SAVE_SETTINGS = { ok: true };
  await button(slot, "Save").click();
  assert.deepEqual(sent.find((m) => m.type === "PRO_SAVE_SETTINGS").settings.spendThresholds, [10, 20, 30, 40, 50, 60]);
});

test("the popup chart covers 30 calendar days of the signed-in account only", async () => {
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const entry = (usd) => ({ spendUsd: usd, byEvent: {}, balanceUsd: null });
  store["proHistory:A"] = { version: 1, days: { [day(60)]: entry(100), [day(2)]: entry(1), [day(1)]: entry(2) } };
  store["proHistory:B"] = { version: 1, days: { [day(1)]: entry(500) } };
  const slot = await openPopup({
    pro: status({ active: true, licenseState: "active" }),
    usageState: { account: { id: "A" }, credits: { balanceUsd: 5 } },
  });
  const svg = slot.querySelector("#pro-chart").innerHTML;
  assert.match(svg, /last 30 days\. Total \$3\.00/);
  assert.equal(svg.match(/no data/g).length, 28);
  assert.match(slot.querySelector("#pro-history-meta").textContent, /\$103\.00 recorded/);
});

test("an Activate request that never got a reply says a seat may have been used", async () => {
  const slot = await openPopup({ pro: status(), usageState: {} });
  slot.all().find((n) => n.attributes["aria-label"] === "License key" || n["aria-label"] === "License key").value = "KEY";
  answers.PRO_ACTIVATE = null;
  await button(slot, "Activate").click();
  assert.match(text(slot), /may have used one of your key's seats\. You can free an unused seat on your Polar purchases page\./);
});

test("with only older history the popup chart does not say there is none", async () => {
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const entry = (usd) => ({ spendUsd: usd, byEvent: {}, balanceUsd: null });
  store["proHistory:A"] = { version: 1, days: { [day(41)]: entry(10), [day(40)]: entry(12) } };
  const open = (id) => openPopup({ pro: status({ active: true, licenseState: "active" }), usageState: { ...SIGNED_OUT, account: { id } } });
  let slot = await open("A");
  assert.match(slot.querySelector("#pro-chart").innerHTML, /aria-label="No spend recorded in the last 30 days"/);
  assert.match(slot.querySelector("#pro-history-meta").textContent, /\$22\.00 recorded/);
  slot = await open("B");
  assert.match(slot.querySelector("#pro-chart").innerHTML, /aria-label="No spend history yet"/);
});

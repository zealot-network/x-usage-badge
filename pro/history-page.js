// Full-page spend history (Pro): larger chart, per-day table and CSV download.
// A normal tab is used because file downloads are not dependable from the
// toolbar popup, which closes as soon as it loses focus.

import { renderSpendChart } from "./chart.js";
import { STORAGE_KEYS as K } from "./config.js";
import { utcDay } from "./derive.js";
import { historyRows, summarizeHistory, toCsv } from "./history.js";
import { formatShortDate, formatUsd } from "./format.js";

const TABLE_LIMIT = 400;
const $ = (id) => document.getElementById(id);

let history = null;
let usageState = null;
let chartDays = 90;

function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => resolve(chrome.runtime.lastError ? null : resp ?? null));
    } catch {
      resolve(null);
    }
  });
}

function cell(text, tag = "td") {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function count(n) {
  return typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") : "—";
}

function renderStats(today) {
  const last30 = summarizeHistory(history, { today, days: 30 });
  const firstSpend = historyRows(history, { to: today }).find((r) => r.spendUsd != null);
  const stats = [
    ["Last 30 days", formatUsd(last30.spendUsd)],
    ["Average per day", formatUsd(last30.avgDailySpendUsd)],
    ["Posts, last 30 days", count(last30.posts)],
    ["Spend tracked since", firstSpend ? formatShortDate(firstSpend.date) : "—"],
  ];
  $("stats").replaceChildren(
    ...stats.map(([label, value]) => {
      const box = document.createElement("div");
      box.className = "stat";
      const l = document.createElement("div");
      l.className = "stat-label";
      l.textContent = label;
      const v = document.createElement("div");
      v.className = "stat-value";
      v.textContent = value;
      box.append(l, v);
      return box;
    })
  );
}

function renderChart(today) {
  const rows = historyRows(history, { to: today }).slice(-chartDays);
  // Module output: an SVG string built from numbers and dates it has escaped.
  $("chart").innerHTML = renderSpendChart(rows, {
    width: 812,
    height: 220,
    today,
    cycleStart: usageState?.billingCycleStart ?? null,
    maxBars: chartDays,
  });
  for (const btn of document.querySelectorAll(".range button")) {
    btn.setAttribute("aria-pressed", String(Number(btn.dataset.days) === chartDays));
  }
}

function renderTable(today) {
  const rows = historyRows(history, { to: today }).reverse();
  $("empty").hidden = rows.length > 0;
  $("download").disabled = rows.length === 0;
  $("rows").replaceChildren(
    ...rows.slice(0, TABLE_LIMIT).map((r) => {
      const tr = document.createElement("tr");
      const date = cell(r.date, "th");
      date.scope = "row";
      tr.append(
        date,
        cell(r.spendUsd == null ? "—" : formatUsd(r.spendUsd)),
        cell(count(r.posts)),
        cell(count(r.users)),
        cell(count(r.totalEvents)),
        cell(r.balanceUsd == null ? "—" : formatUsd(r.balanceUsd))
      );
      return tr;
    })
  );
}

function render() {
  const today = utcDay(Date.now());
  renderStats(today);
  renderChart(today);
  renderTable(today);
}

function download() {
  const today = utcDay(Date.now());
  const csv = toCsv(historyRows(history, { to: today }));
  // The BOM makes Excel read the file as UTF-8.
  const url = URL.createObjectURL(new Blob(["﻿", csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `x-api-spend-history-${today}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function load() {
  const stored = await new Promise((resolve) => chrome.storage.local.get([K.history, "usageState"], resolve));
  history = stored?.[K.history] ?? null;
  usageState = stored?.usageState ?? null;
}

// Two clicks: the first arms the button, the second deletes.
function armDelete(button, after) {
  let armed = false;
  button.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      button.textContent = "Click again to delete";
      return;
    }
    button.disabled = true;
    const resp = await send({ type: "PRO_DELETE_HISTORY" });
    button.disabled = false;
    armed = false;
    button.textContent = resp ? "Deleted" : "Delete history";
    if (resp) after(resp);
  });
}

async function init() {
  const status = await send({ type: "PRO_GET" });
  if (!status?.active) {
    $("locked").hidden = false;
    // History recorded while Pro was on is kept after it lapses; it can be
    // deleted here even without Pro.
    if (status?.historyDays > 0) {
      $("locked-kept").hidden = false;
      $("locked-kept-text").textContent = `${status.historyDays} day${status.historyDays === 1 ? "" : "s"} of spend history from earlier Pro use are kept in this browser.`;
      armDelete($("locked-delete"), () => {
        $("locked-kept").hidden = true;
      });
    }
    return;
  }
  await load();
  $("content").hidden = false;
  render();

  armDelete($("delete"), async () => {
    await load();
    render();
  });
  $("download").addEventListener("click", download);
  for (const btn of document.querySelectorAll(".range button")) {
    btn.addEventListener("click", () => {
      chartDays = Number(btn.dataset.days);
      renderChart(utcDay(Date.now()));
    });
  }
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local" || !(K.history in changes)) return;
    await load();
    render();
  });
}

init();

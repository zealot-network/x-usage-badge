// Pro section of the popup: the upgrade card for free users, and the forecast,
// history chart and alert settings once a license is active.
//
// The section's skeleton (including the settings form) is built once per Pro
// status, and only the data parts are refreshed afterwards, so the popup's
// periodic re-render never wipes out something the user is typing.

import { renderSpendChart } from "./chart.js";
import { REFUNDS_URL, TERMS_URL, historyKey } from "./config.js";
import {
  deleteHistoryText,
  deriveForecast,
  emptyChartText,
  keptHistoryText,
  parseThresholds,
  totalBalance,
  utcDay,
  webhookTarget,
} from "./derive.js";
import { describeForecast } from "./forecast.js";
import { calendarRows, historyRows, summarizeHistory } from "./history.js";
import { formatShortDate, formatUsd } from "./format.js";

const CHART_DAYS = 30;

let slot = null;
let status = null;
let lastState = null;

function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(resp ?? null);
      });
    } catch {
      resolve(null);
    }
  });
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) if (c) node.append(c);
  return node;
}

function card(children) {
  const pips = ["tl", "tr", "bl", "br"].map((p) => el("span", { class: `pip pip-${p}`, "aria-hidden": "true" }));
  return el("div", { class: "extra-section" }, [...pips, ...[].concat(children)]);
}

function setStatus(node, text, kind) {
  node.textContent = text || "";
  node.classList.toggle("is-error", kind === "error");
  node.classList.toggle("is-ok", kind === "ok");
}

// ─── Shared controls ────────────────────────────────────────────────────────

// Shows a result after a rebuild. announce is a string (success) or
// { text, kind } where kind is "ok" or "error".
function announceIn(msg, announce) {
  if (!announce) return;
  if (typeof announce === "string") setStatus(msg, announce, "ok");
  else setStatus(msg, announce.text, announce.kind);
}

// Two clicks: removing the key locks Pro on this browser.
function removeKeyLink() {
  const remove = el("button", { class: "pro-link", type: "button", text: "Remove key" });
  let armed = false;
  remove.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      remove.textContent = "Click again to remove";
      return;
    }
    remove.disabled = true;
    const resp = await send({ type: "PRO_REMOVE_LICENSE" });
    if (resp) {
      status = resp;
      build({
        announce: resp.seatNotFreed
          ? {
              text: "Key removed from this browser, but its seat at Polar was not freed. You can free it on your Polar purchases page.",
              kind: "error",
            }
          : "Key removed from this browser.",
      });
    } else {
      remove.disabled = false;
    }
  });
  return remove;
}

// Two clicks: deletes the spend history kept on this device, for every account.
function deleteHistoryLink() {
  const wording = deleteHistoryText(status);
  const del = el("button", { class: "pro-link", type: "button", text: wording.label });
  let armed = false;
  del.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      del.textContent = wording.confirm;
      return;
    }
    del.disabled = true;
    const resp = await send({ type: "PRO_DELETE_HISTORY" });
    if (resp) {
      status = resp;
      build({ announce: wording.done });
    } else {
      del.disabled = false;
    }
  });
  return del;
}

function tabLink(text, url) {
  const link = el("button", { class: "pro-link", type: "button", text });
  link.addEventListener("click", () => chrome.tabs.create({ url }));
  return link;
}

const managePurchase = () => tabLink("Manage purchase", status.portalUrl);

// ─── Free: upgrade card ─────────────────────────────────────────────────────

function buildUpgrade(announce) {
  const msg = el("div", { class: "pro-status", role: "status" });
  announceIn(msg, announce);
  const input = el("input", {
    class: "pro-input",
    type: "text",
    placeholder: "License key",
    autocomplete: "off",
    spellcheck: false,
    "aria-label": "License key",
    "aria-describedby": "pro-consent",
  });
  const activateBtn = el("button", { class: "pro-btn", type: "button", text: "Activate" });

  let busy = false;
  const activate = async () => {
    // One check at a time: a second request could claim a second seat.
    if (busy) return;
    const key = input.value.trim();
    if (!key) {
      setStatus(msg, "Paste your license key. It is shown after checkout and on your Polar purchases page.", "error");
      return;
    }
    busy = true;
    activateBtn.disabled = true;
    input.readOnly = true;
    setStatus(msg, "Checking key…");
    const resp = await send({ type: "PRO_ACTIVATE", key });
    busy = false;
    activateBtn.disabled = false;
    input.readOnly = false;
    if (!resp) {
      // Chrome stopped the service worker mid-request, perhaps while Polar was
      // already activating the key.
      setStatus(
        msg,
        "Couldn't check the key. This attempt may have used one of your key's seats. You can free an unused seat on your Polar purchases page. Try again in a minute.",
        "error"
      );
      return;
    }
    if (resp.ok) {
      status = resp.status;
      build({ announce: resp.message });
      return;
    }
    // A verdict on the stored key changes what the card says, so rebuild; an
    // unknown or mistyped key leaves the card as it was, with the key still
    // in the field to correct.
    const changed = resp.status && resp.status.licenseState !== status.licenseState;
    if (changed) {
      status = resp.status;
      build({ announce: { text: resp.message, kind: "error" } });
      return;
    }
    setStatus(msg, resp.message, "error");
  };
  activateBtn.addEventListener("click", activate);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.repeat) activate();
  });

  const buy = el("button", {
    class: "pro-btn pro-btn-primary",
    type: "button",
    text: `Get Pro · ${status.price} once`,
  });
  buy.addEventListener("click", () => chrome.tabs.create({ url: status.checkoutUrl }));

  // A key is stored but Pro is locked: say which case it is, instead of
  // showing a bare sales card.
  const state = status.licenseState || "none";
  const paused = state === "paused";
  const recheck = el("button", { class: "pro-btn", type: "button", text: "Check again" });
  recheck.addEventListener("click", async () => {
    recheck.disabled = true;
    setStatus(msg, "Checking key…");
    const resp = await send({ type: "PRO_RECHECK" });
    recheck.disabled = false;
    if (!resp) {
      setStatus(msg, "Couldn't check the key. Try again.", "error");
      return;
    }
    status = resp.status;
    // Rebuild whatever the outcome: a verdict changes the card's wording.
    build({ announce: status.active ? "Pro is unlocked again." : { text: resp.message, kind: "error" } });
  });
  const key = status.licenseDisplay || "";
  const expiredOn = status.licenseExpiresAt ? formatShortDate(status.licenseExpiresAt) : "";
  const stateLine = {
    invalid: `Key ${key} is not accepted by Polar (for example after a refund, or a key for another product). Enter it again if that was a mistake, or enter a new key.`,
    expired: `Key ${key} expired${expiredOn ? ` on ${expiredOn}` : ""}. Enter a new key to restore Pro.`,
    paused: `Key ${key} is saved but could not be checked for two weeks, so Pro is paused. It retries every 30 minutes while you are online, or check now.`,
  }[state];
  const keyBlock = stateLine
    ? el("div", {}, [
        el("div", { class: "pro-status is-error", text: stateLine }),
        paused ? el("div", { class: "pro-actions" }, [recheck]) : null,
        el("div", { class: "pro-license" }, [el("span", { text: `Saved key ${key}` }), removeKeyLink()]),
      ])
    : null;

  // History recorded while Pro was on stays on this device; say so, and let
  // the user delete it.
  const keptText = keptHistoryText(status);
  const kept = keptText ? el("div", { class: "pro-license" }, [el("span", { text: keptText }), deleteHistoryLink()]) : null;

  return [
    el("div", { class: "horizon" }),
    el("div", { class: "mono-tag", text: "[ Pro ]" }),
    card([
      el("div", { class: "extra-header" }, [
        el("span", { class: "extra-label", text: "Unlock Pro" }),
        el("span", { class: "pro-price", text: "One-time payment" }),
      ]),
      el("ul", { class: "pro-features" }, [
        el("li", { text: "Alerts before you hit your cap or run out of credits" }),
        el("li", { text: "Forecast: when credits run out at your current pace" }),
        el("li", { text: "Spend history kept beyond 30 days, with CSV export" }),
        el("li", { text: "Alerts to Slack or Discord through your own webhook" }),
      ]),
      status.checkoutUrl && !paused ? buy : null,
      status.checkoutUrl && !paused
        ? el("div", { class: "pro-muted pro-tax", text: "Tax may be added at checkout. 14-day refund, no questions asked." })
        : null,
      status.checkoutUrl && !paused
        ? el("div", { class: "pro-muted pro-tax" }, [
            el("div", { text: "Each license is for one person, up to 5 Chrome profiles." }),
            el("div", { class: "pro-terms" }, [tabLink("Terms of sale", TERMS_URL), tabLink("Refund policy", REFUNDS_URL)]),
          ])
        : null,
      keyBlock,
      el("label", { class: "pro-field" }, [
        el("span", { text: "Already bought? Enter your key" }),
        el("div", { class: "pro-inline" }, [input, activateBtn]),
      ]),
      // Shown before the click, because activating changes what the extension
      // does with data: this is the disclosure the user agrees to by clicking.
      el("div", {
        class: "pro-consent",
        id: "pro-consent",
        text: "When you click Activate, your key is sent to Polar to check it, and again about once a day. The extension then keeps a daily history of your X API spend, usage counts and credit balance for up to two years, only on this device, with earlier days filled in where the Console provides them. Alerts go only where you turn them on.",
      }),
      msg,
      el("div", {
        class: "pro-muted",
        text: "Sold by Polar, not Google. Your key is shown after checkout and on your Polar purchases page.",
      }),
      status.portalUrl ? el("div", { class: "pro-license" }, [el("span", { text: "Bought already?" }), managePurchase()]) : null,
      kept,
    ]),
  ];
}

// ─── Pro: forecast, history, alerts ─────────────────────────────────────────

function buildActive(announce) {
  const forecastLines = el("ul", { class: "pro-lines", id: "pro-forecast-lines" });
  const chart = el("div", { class: "pro-chart", id: "pro-chart" });
  const historyMeta = el("div", { class: "extra-sub", id: "pro-history-meta" });
  const openHistory = el("button", { class: "pro-btn", type: "button", text: "History & CSV" });
  openHistory.addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("history.html") }));

  return [
    el("div", { class: "horizon" }),
    el("div", { class: "mono-tag", text: "[ Forecast ]" }),
    card([forecastLines]),
    el("div", { class: "horizon" }),
    el("div", { class: "mono-tag", text: "[ History ]" }),
    card([chart, el("div", { class: "pro-row" }, [historyMeta, openHistory])]),
    el("div", { class: "horizon" }),
    el("div", { class: "mono-tag", text: "[ Alerts ]" }),
    buildAlerts(announce),
  ];
}

function buildAlerts(announce) {
  const s = status.settings;
  const msg = el("div", { class: "pro-status", role: "status" });

  const pill = el("span", { class: "pill" });
  const notifyBtn = el("button", { class: "pro-btn", type: "button", text: "Turn on notifications" });
  const notifyRow = el("div", { class: "pro-actions" }, [notifyBtn]);
  const summary = el("div", { class: "extra-detail" });

  const paintHeader = () => {
    const on = status.settings.enabled && (status.notifications || status.webhookAllowed);
    pill.textContent = on ? "ON" : "OFF";
    pill.className = `pill ${on ? "pill-on" : "pill-off"}`;
    notifyRow.hidden = status.notifications;
    const where = [status.notifications ? "desktop" : null, status.webhookAllowed ? "webhook" : null].filter(Boolean);
    summary.textContent = !status.settings.enabled
      ? "Alerts are switched off."
      : where.length
        ? `Sending to ${where.join(" and ")}. The toolbar badge still turns red either way.`
        : "Turn on notifications or add a webhook to receive alerts.";
    if (status.settings.enabled && status.settings.webhookUrl && !status.webhookAllowed) {
      summary.textContent += " A webhook is saved, but Chrome has not been allowed to reach it: press Save in Alert settings to allow it.";
    }
  };

  notifyBtn.addEventListener("click", async () => {
    // Must run directly in the click: Chrome only shows the prompt from a user
    // gesture. The popup may close while the prompt is open; the grant still
    // applies and shows the next time the popup opens.
    let granted = false;
    try {
      granted = await chrome.permissions.request({ permissions: ["notifications"] });
    } catch {
      granted = false;
    }
    status.notifications = granted;
    paintHeader();
    setStatus(msg, granted ? "Notifications are on." : "Notifications were not allowed.", granted ? "ok" : "error");
  });

  const enabled = el("input", { type: "checkbox", checked: s.enabled });
  const thresholds = el("input", { class: "pro-input", type: "text", value: s.spendThresholds.join(", "), inputMode: "numeric" });
  const lowBalance = el("input", { class: "pro-input", type: "number", min: "0", step: "1", value: String(s.lowBalanceUsd) });
  const outOfCredits = el("input", { type: "checkbox", checked: s.outOfCredits });
  const overCap = el("input", { type: "checkbox", checked: s.overCap });
  const forecast = el("input", { type: "checkbox", checked: s.forecastCapWarning });
  const spikes = el("input", { type: "checkbox", checked: s.spikeMultiplier > 0 });
  const expiry = el("input", { type: "checkbox", checked: s.freeCreditExpiryDays > 0 });
  const webhook = el("input", {
    class: "pro-input",
    type: "url",
    value: s.webhookUrl,
    placeholder: "https://hooks.slack.com/services/…",
    autocomplete: "off",
    spellcheck: false,
    "aria-describedby": "pro-webhook-note",
  });

  const check = (input, label) => el("label", { class: "pro-check" }, [input, el("span", { text: label })]);

  const save = el("button", { class: "pro-btn", type: "button", text: "Save" });
  const test = el("button", { class: "pro-btn", type: "button", text: "Send test" });

  save.addEventListener("click", async () => {
    const url = webhook.value.trim();
    const target = url ? webhookTarget(url) : null;
    if (url && !target) {
      setStatus(msg, "Webhook must be a Slack or Discord webhook URL.", "error");
      return;
    }
    const parsed = parseThresholds(thresholds.value);
    if (parsed.error) {
      setStatus(msg, parsed.error, "error");
      return;
    }
    const prev = status.settings;
    const settings = {
      enabled: enabled.checked,
      spendThresholds: parsed.values,
      lowBalanceUsd: Number(lowBalance.value),
      outOfCredits: outOfCredits.checked,
      overCap: overCap.checked,
      forecastCapWarning: forecast.checked,
      // Keep the stored multiplier and notice period when re-enabling.
      spikeMultiplier: spikes.checked ? prev.spikeMultiplier || 3 : 0,
      freeCreditExpiryDays: expiry.checked ? prev.freeCreditExpiryDays || 7 : 0,
      webhookUrl: url,
    };
    save.disabled = true;
    // Save first, then ask for host access: if the permission prompt closes
    // the popup, the settings are already stored.
    const pending = send({ type: "PRO_SAVE_SETTINGS", settings });
    let hostGranted = true;
    if (target) {
      try {
        hostGranted = await chrome.permissions.request({ origins: [target.pattern] });
      } catch {
        hostGranted = false;
      }
    }
    await pending;
    const fresh = await send({ type: "PRO_GET" });
    save.disabled = false;
    if (!fresh) {
      setStatus(msg, "Couldn't save. Try again.", "error");
      return;
    }
    status = fresh;
    thresholds.value = status.settings.spendThresholds.join(", ");
    lowBalance.value = String(status.settings.lowBalanceUsd);
    paintHeader();
    if (target && !hostGranted) {
      setStatus(msg, `Saved, but ${target.name} access was not allowed, so webhook alerts are off.`, "error");
    } else if (!status.settings.spendThresholds.length) {
      setStatus(msg, "Saved. Spend cap threshold alerts are off.", "ok");
    } else {
      setStatus(msg, "Saved.", "ok");
    }
  });

  test.addEventListener("click", async () => {
    test.disabled = true;
    setStatus(msg, "Sending…");
    const resp = await send({ type: "PRO_TEST_ALERT" });
    test.disabled = false;
    if (!resp?.ok) {
      setStatus(msg, resp?.message || "Couldn't send a test alert.", "error");
      return;
    }
    const webhookFailed = resp.webhookConfigured && !resp.webhooked;
    if (webhookFailed) {
      const also = resp.notified ? "Desktop notification sent. " : "";
      setStatus(msg, `${also}The webhook did not accept the test message. Check the URL.`, "error");
    } else if (resp.notified || resp.webhooked) {
      const parts = [resp.notified ? "desktop notification" : null, resp.webhooked ? "webhook" : null].filter(Boolean);
      setStatus(msg, `Test sent: ${parts.join(" and ")}.`, "ok");
    } else {
      setStatus(msg, "Nothing to send to yet. Turn on notifications or save a webhook first.", "error");
    }
  });

  const remove = removeKeyLink();

  paintHeader();

  announceIn(msg, announce);

  return card([
    el("div", { class: "extra-header" }, [el("span", { class: "extra-label", text: "Alerts" }), pill]),
    summary,
    notifyRow,
    el("details", { class: "pro-details" }, [
      el("summary", { text: "Alert settings" }),
      check(enabled, "Alerts on"),
      el("label", { class: "pro-field" }, [el("span", { text: "Spend cap thresholds (%)" }), thresholds]),
      el("label", { class: "pro-field" }, [el("span", { text: "Low balance warning ($, 0 = off)" }), lowBalance]),
      check(outOfCredits, "Out of credits"),
      check(overCap, "Over spend cap"),
      check(forecast, "On pace to hit the cap"),
      check(spikes, "Unusual spend spike"),
      check(expiry, "Free credits about to expire"),
      el("label", { class: "pro-field" }, [el("span", { text: "Slack or Discord webhook (optional)" }), webhook]),
      // Shown before Save: this is where the figures start leaving the device.
      el("div", {
        class: "pro-consent",
        id: "pro-webhook-note",
        text: "Each alert sent to this webhook includes your X developer account name and the spend, cap or balance figures.",
      }),
      el("div", { class: "pro-actions" }, [save, test]),
    ]),
    msg,
    el("div", { class: "pro-license" }, [el("span", { text: `Pro · key ${status.licenseDisplay || ""}` }), remove]),
    status.portalUrl ? el("div", { class: "pro-license" }, [el("span", { text: "Receipts, key and seats" }), managePurchase()]) : null,
  ]);
}

async function refreshData() {
  if (!slot || !status?.active || !lastState) return;
  const linesEl = slot.querySelector("#pro-forecast-lines");
  if (!linesEl) return;

  const state = lastState;
  // No account (never signed in): nothing to look up.
  const key = historyKey(state.account?.id);
  const stored = key ? await new Promise((resolve) => chrome.storage.local.get(key, resolve)) : null;
  // A newer state arrived meanwhile, perhaps for another account; it draws itself.
  if (state !== lastState || !linesEl.isConnected) return;
  const history = stored?.[key];
  const now = Date.now();
  const today = utcDay(now);

  const forecast = deriveForecast(state, history, now);
  const lines = describeForecast(forecast, { capUsd: state.spend?.limitUsd ?? null, balanceUsd: totalBalance(state) });
  linesEl.replaceChildren(
    ...(lines.length
      ? lines.map((text) => el("li", { text }))
      : [el("li", { text: "Not enough spend history yet. A forecast appears after a day or two of usage." })])
  );

  const rows = calendarRows(history, { today, days: CHART_DAYS });
  // Module output: an SVG string built from numbers and dates it has escaped.
  slot.querySelector("#pro-chart").innerHTML = renderSpendChart(rows, {
    today,
    cycleStart: state.billingCycleStart ?? null,
    maxBars: CHART_DAYS,
    emptyText: emptyChartText(history, { today, days: CHART_DAYS }),
  });

  // Usage counts are backfilled 30 days but spend only for the current cycle,
  // so date the total from the first day that actually has a spend figure.
  const all = summarizeHistory(history, { today, days: Infinity });
  const firstSpend = historyRows(history, { to: today }).find((r) => r.spendUsd != null);
  slot.querySelector("#pro-history-meta").replaceChildren(
    ...(firstSpend
      ? [el("span", { text: `Spend since ${formatShortDate(firstSpend.date)}` }), el("span", { text: `${formatUsd(all.spendUsd)} recorded` })]
      : [el("span", { text: "No spend history yet" })])
  );
}

/**
 * @param {{ announce?: string | { text: string, kind: string } }} [opts] announce: a result message to show
 *   after a rebuild triggered by the user (activation, key removal). Focus is
 *   moved into the rebuilt section, because the control they used is gone.
 */
function build({ announce } = {}) {
  if (!slot) return;
  slot.replaceChildren();
  // Nothing to sell or unlock until the Polar details are filled in.
  if (!status || (!status.configured && !status.active)) return;
  slot.append(...(status.active ? buildActive(announce) : buildUpgrade(announce)));
  if (announce) slot.querySelector("button, input")?.focus();
  refreshData();
}

/** Builds the Pro section inside the given element. Call once on load. */
export async function initPro(container) {
  slot = container;
  status = await send({ type: "PRO_GET" });
  build();
}

/** Refreshes the forecast and chart for a new usage state. */
export function updatePro(state) {
  lastState = state;
  refreshData();
}

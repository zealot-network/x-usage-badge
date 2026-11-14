// Service-worker side of the Pro tier: records history, raises alerts, keeps
// the license fresh and answers the popup's Pro messages. This is the only Pro
// file that touches chrome.*; the logic it calls lives in the pure modules.

import { buildWebhookRequest, evaluateAlerts, normalizeAlertSettings } from "./alerts.js";
import { STORAGE_KEYS as K, isProConfigured, proConfig } from "./config.js";
import { deriveForecast, spendSeries, totalBalance, utcDay, webhookTarget } from "./derive.js";
import { buildSnapshot, mergeHistory } from "./history.js";
import {
  applyRecheck,
  checkLicense,
  isProActive,
  licenseState,
  needsRecheck,
  normalizeLicense,
  releaseActivation,
} from "./license.js";

const NOTIFICATION_PREFIX = "xut:";
const WEBHOOK_TIMEOUT_MS = 6_000;

// Activation, removal and the daily re-check each read the stored license,
// talk to Polar and write it back. Running them one at a time means none can
// act on a license another has just changed.
let licenseQueue = Promise.resolve();
function serializeLicenseOp(op) {
  const run = licenseQueue.then(op, op);
  licenseQueue = run.catch(() => {});
  return run;
}

// Read on every use, so a test (or a config change) is picked up immediately.
const polar = () => {
  const c = proConfig();
  return { fetchImpl: fetch, apiBase: c.apiBase, organizationId: c.organizationId, benefitIds: c.benefitIds };
};

async function readLicense() {
  const stored = await chrome.storage.local.get(K.license);
  return normalizeLicense(stored[K.license]);
}

async function hasNotificationPermission() {
  try {
    return await chrome.permissions.contains({ permissions: ["notifications"] });
  } catch {
    return false;
  }
}

async function hasWebhookPermission(url) {
  const target = webhookTarget(url);
  if (!target) return false;
  try {
    return await chrome.permissions.contains({ origins: [target.pattern] });
  } catch {
    return false;
  }
}

// ─── Delivery ───────────────────────────────────────────────────────────────

async function notify(alert) {
  // chrome.notifications is undefined until the optional permission is granted.
  if (!chrome.notifications || !(await hasNotificationPermission())) return false;
  try {
    await chrome.notifications.create(`${NOTIFICATION_PREFIX}${alert.key}`, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: alert.title,
      message: alert.message,
      priority: alert.severity === "critical" ? 2 : 0,
    });
    return true;
  } catch {
    return false;
  }
}

async function sendWebhook(url, alert, accountName) {
  if (!url || !(await hasWebhookPermission(url))) return false;
  const req = buildWebhookRequest(url, alert, { accountName });
  if (!req) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const resp = await fetch(req.url, { ...req.init, signal: ctrl.signal });
    return resp.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends each alert to every available channel.
 * @returns {Promise<{ notified: number, webhooked: number, undelivered: string[] }>}
 *   undelivered lists the keys of alerts that no channel accepted.
 */
async function deliver(alerts, settings, accountName) {
  const results = await Promise.all(
    alerts.map(async (alert) => {
      const [notified, webhooked] = await Promise.all([
        notify(alert),
        sendWebhook(settings.webhookUrl, alert, accountName),
      ]);
      return { key: alert.key, notified, webhooked };
    })
  );
  return {
    notified: results.filter((r) => r.notified).length,
    webhooked: results.filter((r) => r.webhooked).length,
    undelivered: results.filter((r) => !r.notified && !r.webhooked).map((r) => r.key),
  };
}

// ─── Per-refresh work ───────────────────────────────────────────────────────

/**
 * Called after every successful usage refresh.
 * Does nothing at all unless Pro is active: the daily spend history is
 * recorded only from the moment a key is activated (the Activate step tells
 * the user so), and alerts run only for Pro. A free user's data handling is
 * exactly that of the free version. If Pro lapses or the key is removed,
 * recording stops; what was recorded stays on the device until the user
 * deletes it or removes the extension.
 */
export async function runProCycle({ state, spend, eventUsage, now }) {
  const today = utcDay(now);
  const stored = await chrome.storage.local.get([
    K.history,
    K.historyAccount,
    K.license,
    K.alertSettings,
    K.alertsFired,
  ]);
  if (!isProActive(stored[K.license], now, { graceMs: proConfig().graceMs })) return;

  // History and alert bookkeeping belong to one developer account. If the
  // user signs in to the Console as a different one, start both afresh rather
  // than blend two accounts' spend into one chart.
  const accountId = state?.account?.id || null;
  const switched = accountId != null && stored[K.historyAccount] != null && stored[K.historyAccount] !== accountId;
  const priorHistory = switched ? null : stored[K.history];
  const priorFired = switched ? null : stored[K.alertsFired];

  const snapshot = buildSnapshot({ spend, eventUsage, balanceUsd: totalBalance(state), today });
  const history = mergeHistory(priorHistory, snapshot);
  const writes = { [K.history]: history };
  if (accountId != null) writes[K.historyAccount] = accountId;
  if (switched) writes[K.alertsFired] = {};
  await chrome.storage.local.set(writes);

  const settings = normalizeAlertSettings(stored[K.alertSettings]);
  // With nowhere to send them, alerts are not evaluated at all: otherwise they
  // would be marked as raised and never arrive once the user turns a channel on.
  const hasChannel = (await hasNotificationPermission()) || (await hasWebhookPermission(settings.webhookUrl));
  if (settings.enabled && !hasChannel) return;

  const { alerts, fired } = evaluateAlerts({
    prev: null,
    next: { ...state, dailySpend: spendSeries(history, today) },
    forecast: deriveForecast(state, history, now),
    settings,
    fired: priorFired,
    now,
  });
  // Persist before delivering: a worker killed mid-delivery must not repeat
  // the same alerts on the next refresh.
  await chrome.storage.local.set({ [K.alertsFired]: fired });
  if (!alerts.length) return;

  const { undelivered } = await deliver(alerts, settings, state?.account?.name || null);
  if (undelivered.length) {
    // Nothing accepted these (for example the webhook was down), so let the
    // next refresh raise them again.
    const retry = { ...fired };
    for (const key of undelivered) delete retry[key];
    await chrome.storage.local.set({ [K.alertsFired]: retry });
  }
}

const cadence = () => {
  const c = proConfig();
  return { recheckMs: c.recheckMs, pausedRecheckMs: c.pausedRecheckMs, graceMs: c.graceMs, invalidGiveUpMs: c.invalidGiveUpMs };
};

/**
 * Re-validates a stored key when it is due (about daily; every 30 minutes
 * while Pro is paused; daily for 30 days after a rejection, then never).
 * Safe to call on every alarm.
 */
export function maybeRecheckLicense(now) {
  if (!isProConfigured()) return Promise.resolve();
  return serializeLicenseOp(async () => {
    const license = await readLicense();
    if (!needsRecheck(license, now, cadence())) return;
    await recheck(license, now);
  });
}

async function recheck(license, now) {
  const result = await checkLicense(license.key, { ...polar(), now, previous: license, allowActivate: false });
  await chrome.storage.local.set({ [K.license]: applyRecheck(license, result, now) });
  return result;
}

// The popup's "Check again": at most one request a minute however often it is
// pressed (the limit is the stored checkedAt, so it survives the service
// worker restarting), never while Polar's Retry-After runs, and never a second
// request while a check is already in progress.
function recheckNow(now) {
  return serializeLicenseOp(async () => {
    const license = await readLicense();
    if (!license.key || !isProConfigured()) return { ok: false, message: "No key to check.", status: await proStatus(now) };
    if (license.retryAfterUntil != null && now < license.retryAfterUntil) {
      return { ok: false, message: "Polar asked for a short wait. Try again in a few minutes.", status: await proStatus(now) };
    }
    const last = license.checkedAt;
    if (last != null && now >= last && now - last < proConfig().manualRecheckMs) {
      return { ok: false, message: "Checked a moment ago. Try again in a minute.", status: await proStatus(now) };
    }
    const result = await recheck(license, now);
    const status = await proStatus(now);
    return { ok: result.ok && status.active, message: result.message, status };
  });
}

// ─── Popup messages ─────────────────────────────────────────────────────────

async function proStatus(now) {
  const stored = await chrome.storage.local.get([K.license, K.alertSettings, K.history]);
  const license = normalizeLicense(stored[K.license]);
  const settings = normalizeAlertSettings(stored[K.alertSettings]);
  const days = stored[K.history]?.days;
  return {
    configured: isProConfigured(),
    active: isProActive(license, now, { graceMs: proConfig().graceMs }),
    licenseStatus: license.status,
    licenseState: licenseState(license, now, { graceMs: proConfig().graceMs }),
    licenseExpiresAt: license.expiresAt,
    licenseDisplay: license.displayKey,
    historyDays: days && typeof days === "object" ? Object.keys(days).length : 0,
    checkoutUrl: proConfig().checkoutUrl,
    portalUrl: proConfig().portalUrl,
    price: proConfig().priceLabel,
    settings,
    notifications: await hasNotificationPermission(),
    webhookAllowed: settings.webhookUrl ? await hasWebhookPermission(settings.webhookUrl) : false,
  };
}

const VERDICTS = new Set(["invalid", "wrong_product", "expired"]);

function activate(key, now) {
  return serializeLicenseOp(async () => {
    const current = await readLicense();
    const result = await checkLicense(key, { ...polar(), now, previous: current });
    if (result.ok) {
      // Store the new license first: if releasing the old seat hangs or the
      // worker is stopped, the new key's seat is still recorded here.
      await chrome.storage.local.set({ [K.license]: result.license });
      // Start alerts from a clean slate for a newly unlocked install.
      if (current.status !== "active") await chrome.storage.local.remove(K.alertsFired);
      // Switching to a different key: give the old key's seat back.
      if (current.key && current.key !== result.license.key) await releaseActivation(current, polar());
    } else if (result.license && VERDICTS.has(result.reason) && result.license.key === current.key) {
      // Only a rejection of the key already stored is recorded (a real lapse).
      // A mistyped or over-limit key leaves storage exactly as it was.
      await chrome.storage.local.set({ [K.license]: applyRecheck(current, result, now) });
    }
    const status = await proStatus(now);
    // "Unlocked" only if Pro really is on now.
    const ok = result.ok && status.active;
    const message = ok || !result.ok ? result.message : "That key is not active right now.";
    return { ok, reason: ok ? result.reason : result.ok ? "inactive" : result.reason, message, status };
  });
}

function removeLicense(now) {
  return serializeLicenseOp(async () => {
    await releaseActivation(await readLicense(), polar());
    await chrome.storage.local.remove([K.license, K.alertsFired]);
    return proStatus(now);
  });
}

// Deletes the recorded spend history. Allowed whatever the Pro state, so a
// user whose Pro lapsed can still clear what was kept.
async function deleteHistory(now) {
  await chrome.storage.local.remove([K.history, K.historyAccount]);
  return proStatus(now);
}

async function saveSettings(raw, now) {
  const settings = normalizeAlertSettings(raw);
  // Only Slack and Discord webhooks are supported; drop anything else here so
  // a stored URL can never point somewhere the manifest does not cover.
  if (settings.webhookUrl && !webhookTarget(settings.webhookUrl)) settings.webhookUrl = "";
  await chrome.storage.local.set({ [K.alertSettings]: settings });
  return { ok: true, status: await proStatus(now) };
}

async function testAlert(now) {
  const status = await proStatus(now);
  if (!status.active) return { ok: false, message: "Pro is not active." };
  const { usageState } = await chrome.storage.local.get("usageState");
  const alert = {
    key: `test:${now}`,
    kind: "test",
    severity: "info",
    title: "X API Usage Tracker: test alert",
    message: "Alerts are working. Real ones look like this.",
  };
  const sent = await deliver([alert], status.settings, usageState?.account?.name || null);
  return {
    ok: true,
    notified: sent.notified,
    webhooked: sent.webhooked,
    webhookConfigured: Boolean(status.settings.webhookUrl) && status.webhookAllowed,
    status,
  };
}

/**
 * Handles a Pro message from the popup or history page.
 * @returns {Promise<object>|null} null when the message is not a Pro message.
 */
export function handleProMessage(msg, now) {
  switch (msg?.type) {
    case "PRO_GET":
      return proStatus(now);
    case "PRO_ACTIVATE":
      return activate(msg.key, now);
    case "PRO_RECHECK":
      return recheckNow(now);
    case "PRO_REMOVE_LICENSE":
      return removeLicense(now);
    case "PRO_DELETE_HISTORY":
      return deleteHistory(now);
    case "PRO_SAVE_SETTINGS":
      return saveSettings(msg.settings, now);
    case "PRO_TEST_ALERT":
      return testAlert(now);
    default:
      return null;
  }
}

// ─── Notification clicks ────────────────────────────────────────────────────

let clickHandlerBound = false;

function bindNotificationClicks() {
  if (clickHandlerBound || !chrome.notifications?.onClicked) return;
  clickHandlerBound = true;
  chrome.notifications.onClicked.addListener(async (id) => {
    if (!id.startsWith(NOTIFICATION_PREFIX)) return;
    chrome.notifications.clear(id);
    const { usageState } = await chrome.storage.local.get("usageState");
    const accountId = usageState?.account?.id;
    const url = accountId
      ? `https://console.x.com/accounts/${encodeURIComponent(accountId)}/billing/credits`
      : "https://console.x.com";
    chrome.tabs.create({ url });
  });
}

/** Call once at service-worker start-up. */
export function initProRuntime() {
  bindNotificationClicks();
  // The notifications API only appears once the user grants the permission,
  // which can happen while this worker is already running.
  chrome.permissions.onAdded.addListener(bindNotificationClicks);
}

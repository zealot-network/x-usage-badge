// Service-worker side of the Pro tier: records history, raises alerts, keeps
// the license fresh and answers the popup's Pro messages. This is the only Pro
// file that touches chrome.*; the logic it calls lives in the pure modules.

import { buildWebhookRequest, evaluateAlerts, normalizeAlertSettings } from "./alerts.js";
import {
  STORAGE_KEYS as K,
  alertsFiredKey,
  historyKey,
  isAlertsFiredKey,
  isHistoryKey,
  isProConfigured,
  proConfig,
} from "./config.js";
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
// How long to wait before each retry of a webhook message that failed: the
// first goes out on the next refresh, the rest are spread out so an outage of a
// few hours does not lose the alert. None is sent once the alert is a day old.
const WEBHOOK_RETRY_WAITS_MS = [0, 15, 60, 4 * 60, 12 * 60].map((minutes) => minutes * 60 * 1000);
const WEBHOOK_MAX_RETRIES = WEBHOOK_RETRY_WAITS_MS.length;
const WEBHOOK_RETRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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

/** @returns {Promise<"sent"|"failed"|"off">} "off": there is no webhook to send to. */
async function sendWebhook(url, alert, accountName) {
  if (!url || !(await hasWebhookPermission(url))) return "off";
  const req = buildWebhookRequest(url, alert, { accountName });
  if (!req) return "off";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const resp = await fetch(req.url, { ...req.init, signal: ctrl.signal });
    return resp.ok ? "sent" : "failed";
  } catch {
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends each alert to every available channel.
 * @returns {Promise<{ notified: number, webhooked: number, undelivered: string[], webhookFailed: object[] }>}
 *   webhookFailed lists the alerts the webhook did not accept, whether or not
 *   they were shown on the desktop; undelivered the keys of alerts that were
 *   not shown and had no webhook to go to.
 */
async function deliver(alerts, settings, accountName) {
  const results = await Promise.all(
    alerts.map(async (alert) => {
      const [notified, webhook] = await Promise.all([
        notify(alert),
        sendWebhook(settings.webhookUrl, alert, accountName),
      ]);
      return { alert, notified, webhook };
    })
  );
  return {
    notified: results.filter((r) => r.notified).length,
    webhooked: results.filter((r) => r.webhook === "sent").length,
    undelivered: results.filter((r) => !r.notified && r.webhook === "off").map((r) => r.alert.key),
    webhookFailed: results.filter((r) => r.webhook === "failed").map((r) => r.alert),
  };
}

// Webhook messages still owed, kept in storage so they outlive the service
// worker: { url, accountId, accountName, alert, at, retries, nextAt }.

async function saveRetries(list) {
  if (list.length) await chrome.storage.local.set({ [K.webhookRetries]: list });
  else await chrome.storage.local.remove(K.webhookRetries);
}

/** The owed messages that are still worth sending, now or later. */
function liveRetries(raw, { settings, accountId, fired, now }) {
  return (Array.isArray(raw) ? raw : []).filter(
    (r) =>
      r?.alert &&
      settings.enabled &&
      r.url === settings.webhookUrl &&
      r.retries < WEBHOOK_MAX_RETRIES &&
      now - r.at < WEBHOOK_RETRY_MAX_AGE_MS &&
      // Re-armed since: the balance recovered, the cap was raised or the cycle
      // ended, so the message is no longer true. The time is compared too, as
      // the same key may have been marked again.
      (r.accountId !== accountId || fired[r.alert.key] === r.at)
  );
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
  // History and alert bookkeeping belong to one developer account, so each
  // account has its own entries and signing in as another leaves them alone.
  const accountId = state?.account?.id ?? null;
  const historyEntry = historyKey(accountId);
  const firedEntry = alertsFiredKey(accountId);
  const stored = await chrome.storage.local.get(
    [historyEntry, firedEntry, K.license, K.alertSettings, K.webhookRetries].filter(Boolean)
  );
  const graceMs = proConfig().graceMs;
  if (!isProActive(stored[K.license], now, { graceMs })) {
    // Pro ended: a webhook message still owed is not sent later either.
    if (K.webhookRetries in stored) await saveRetries([]);
    return;
  }
  // Without an account ID there is no telling whose figures these are.
  if (!historyEntry) return;

  const snapshot = buildSnapshot({ spend, eventUsage, balanceUsd: totalBalance(state), today });
  const history = mergeHistory(stored[historyEntry], snapshot);
  await chrome.storage.local.set({ [historyEntry]: history });

  const settings = normalizeAlertSettings(stored[K.alertSettings]);
  // With nowhere to send them, alerts are not evaluated at all: otherwise they
  // would be marked as raised and never arrive once the user turns a channel on.
  const webhookOn = await hasWebhookPermission(settings.webhookUrl);
  const hasChannel = (await hasNotificationPermission()) || webhookOn;
  if (settings.enabled && !hasChannel) {
    if (K.webhookRetries in stored) await saveRetries([]);
    return;
  }

  const { alerts, fired } = evaluateAlerts({
    prev: null,
    next: { ...state, dailySpend: spendSeries(history, today) },
    forecast: deriveForecast(state, history, now),
    settings,
    fired: stored[firedEntry],
    now,
  });
  const raised = new Set(alerts.map((a) => a.key));
  const live = webhookOn
    ? liveRetries(stored[K.webhookRetries], { settings, accountId, fired, now })
        // An alert raised afresh replaces its older copy.
        .filter((r) => r.accountId !== accountId || !raised.has(r.alert.key))
    : [];
  const waiting = live.filter((r) => now < r.nextAt);
  const owed = live
    .filter((r) => !(now < r.nextAt))
    .map((r) => ({ ...r, retries: r.retries + 1, nextAt: now + (WEBHOOK_RETRY_WAITS_MS[r.retries + 1] ?? 0) }));
  // Persist before delivering: a worker killed mid-delivery must not repeat
  // the same alerts on the next refresh, nor retry without limit.
  await chrome.storage.local.set({ [firedEntry]: fired });
  if (live.length || K.webhookRetries in stored) await saveRetries([...waiting, ...owed]);
  if (!alerts.length && !owed.length) return;

  const accountName = state?.account?.name || null;
  const [{ undelivered, webhookFailed }, resent] = await Promise.all([
    deliver(alerts, settings, accountName),
    Promise.all(owed.map((r) => sendWebhook(r.url, r.alert, r.accountName))),
  ]);

  // Sending takes seconds. If the key was removed meanwhile, its cleanup must
  // not be undone here.
  const after = await chrome.storage.local.get([K.license, K.alertSettings]);
  if (!isProActive(after[K.license], now, { graceMs })) return;

  if (undelivered.length) {
    // These reached nobody and no webhook message is owed for them (for example
    // Chrome could not show the notification), so the next refresh raises them again.
    const retry = { ...fired };
    for (const key of undelivered) delete retry[key];
    await chrome.storage.local.set({ [firedEntry]: retry });
  }

  // Not accepted by the webhook: only that message is owed, within the retry
  // limits, so a webhook that no longer exists is not called for ever. Dropped
  // if the user changed or removed the webhook meanwhile.
  const current = normalizeAlertSettings(after[K.alertSettings]);
  const stillOwed = [
    ...waiting,
    ...owed.filter((r, i) => resent[i] === "failed" && r.retries < WEBHOOK_MAX_RETRIES),
    ...webhookFailed.map((alert) => ({ url: settings.webhookUrl, accountId, accountName, alert, at: now, retries: 0, nextAt: now })),
  ].filter((r) => current.enabled && r.url === current.webhookUrl);
  if (live.length || stillOwed.length) await saveRetries(stillOwed);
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

const POLAR_WAIT_MESSAGE = "Polar asked for a short wait. Try again in a few minutes.";

// The popup's "Check again": at most one request a minute however often it is
// pressed (the limit is the stored checkedAt, so it survives the service
// worker restarting), never while Polar's Retry-After runs, and never a second
// request while a check is already in progress.
function recheckNow(now) {
  return serializeLicenseOp(async () => {
    const license = await readLicense();
    if (!license.key || !isProConfigured()) return { ok: false, message: "No key to check.", status: await proStatus(now) };
    if (license.retryAfterUntil != null && now < license.retryAfterUntil) {
      return { ok: false, message: POLAR_WAIT_MESSAGE, status: await proStatus(now) };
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
  // Everything, because each account's history has a key of its own.
  const stored = await chrome.storage.local.get(null);
  const license = normalizeLicense(stored[K.license]);
  const settings = normalizeAlertSettings(stored[K.alertSettings]);
  const dayCount = (key) => {
    const days = stored[key]?.days;
    return days && typeof days === "object" ? Object.keys(days).length : 0;
  };
  const currentHistory = historyKey(stored.usageState?.account?.id);
  return {
    configured: isProConfigured(),
    active: isProActive(license, now, { graceMs: proConfig().graceMs }),
    licenseStatus: license.status,
    licenseState: licenseState(license, now, { graceMs: proConfig().graceMs }),
    licenseExpiresAt: license.expiresAt,
    licenseDisplay: license.displayKey,
    // Days kept for the account the Console is signed in to, and how many
    // accounts have any history kept.
    historyDays: currentHistory ? dayCount(currentHistory) : 0,
    historyAccounts: Object.keys(stored).filter((key) => isHistoryKey(key) && dayCount(key) > 0).length,
    checkoutUrl: proConfig().checkoutUrl,
    portalUrl: proConfig().portalUrl,
    price: proConfig().priceLabel,
    settings,
    notifications: await hasNotificationPermission(),
    webhookAllowed: settings.webhookUrl ? await hasWebhookPermission(settings.webhookUrl) : false,
  };
}

// Removes the stored keys that match, whichever accounts they belong to.
async function removeMatching(matches, extra = []) {
  const keys = Object.keys(await chrome.storage.local.get(null)).filter(matches);
  await chrome.storage.local.remove([...keys, ...extra]);
}

const VERDICTS = new Set(["invalid", "wrong_product", "expired"]);

function activate(key, now) {
  return serializeLicenseOp(async () => {
    const current = await readLicense();
    const waitUntil = current.retryAfterUntil ?? (await chrome.storage.local.get(K.polarWaitUntil))[K.polarWaitUntil];
    if (isProConfigured() && waitUntil != null && now < waitUntil) {
      return { ok: false, reason: "wait", message: POLAR_WAIT_MESSAGE, status: await proStatus(now) };
    }
    const result = await checkLicense(key, { ...polar(), now, previous: current });
    let seatNotFreed = false;
    if (result.ok) {
      // Store the new license first: if releasing the old seat hangs or the
      // worker is stopped, the new key's seat is still recorded here.
      await chrome.storage.local.set({ [K.license]: result.license });
      await chrome.storage.local.remove(K.polarWaitUntil);
      // Start alerts from a clean slate for a newly unlocked install.
      if (current.status !== "active") await removeMatching(isAlertsFiredKey, [K.webhookRetries]);
      // Switching to a different key: give the old key's seat back.
      if (current.activationId && current.key !== result.license.key) {
        const { released, retryAfterUntil } = await releaseActivation(current, { ...polar(), now });
        seatNotFreed = !released;
        if (retryAfterUntil != null) {
          await chrome.storage.local.set({ [K.license]: { ...result.license, retryAfterUntil } });
        }
      }
    } else if (result.license && VERDICTS.has(result.reason) && result.license.key === current.key) {
      // Only a rejection of the key already stored is recorded (a real lapse).
      // A mistyped or over-limit key leaves storage exactly as it was.
      await chrome.storage.local.set({ [K.license]: applyRecheck(current, result, now) });
    } else if (result.retryAfterUntil != null) {
      // Kept with the stored key, where the background checks see it too.
      await chrome.storage.local.set(
        current.key
          ? { [K.license]: { ...current, retryAfterUntil: result.retryAfterUntil } }
          : { [K.polarWaitUntil]: result.retryAfterUntil }
      );
    }
    const status = await proStatus(now);
    // "Unlocked" only if Pro really is on now.
    const ok = result.ok && status.active;
    let message = ok || !result.ok ? result.message : "That key is not active right now.";
    if (seatNotFreed) message += " The seat of your previous key was not freed. You can free it on your Polar purchases page.";
    return { ok, reason: ok ? result.reason : result.ok ? "inactive" : result.reason, message, status };
  });
}

// Removes the key and what only Pro uses: alert state and the webhook URL,
// which would let anyone who has it post to the user's channel. The other alert
// settings and the spend history stay.
function removeLicense(now) {
  return serializeLicenseOp(async () => {
    const license = await readLicense();
    const { released, retryAfterUntil } = await releaseActivation(license, { ...polar(), now });
    await removeMatching(isAlertsFiredKey, [K.license, K.webhookRetries]);
    const { [K.alertSettings]: settings } = await chrome.storage.local.get(K.alertSettings);
    if (settings?.webhookUrl) await chrome.storage.local.set({ [K.alertSettings]: { ...settings, webhookUrl: "" } });
    // A wait Polar asked for, earlier or just now, outlives the key.
    const waitUntil = Math.max(license.retryAfterUntil ?? 0, retryAfterUntil ?? 0);
    if (now < waitUntil) await chrome.storage.local.set({ [K.polarWaitUntil]: waitUntil });
    return { ...(await proStatus(now)), seatNotFreed: Boolean(license.activationId) && !released };
  });
}

// Deletes the recorded spend history of every account. Allowed whatever the Pro
// state, so a user whose Pro lapsed can still clear what was kept.
async function deleteHistory(now) {
  await removeMatching(isHistoryKey);
  return proStatus(now);
}

async function saveSettings(raw, now) {
  const settings = normalizeAlertSettings(raw);
  // Only Slack and Discord webhooks are supported; drop anything else here so
  // a stored URL can never point somewhere the manifest does not cover.
  if (settings.webhookUrl && !webhookTarget(settings.webhookUrl)) settings.webhookUrl = "";
  const { [K.alertSettings]: before } = await chrome.storage.local.get(K.alertSettings);
  await chrome.storage.local.set({ [K.alertSettings]: settings });
  // Copies owed to the old webhook must not go out later.
  if (!settings.enabled || settings.webhookUrl !== normalizeAlertSettings(before).webhookUrl) await saveRetries([]);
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

# Privacy Policy — X API Usage Tracker

**Last updated:** November 14, 2026

X API Usage Tracker (“the extension”, formerly X Usage Badge) is an unofficial, open-source Chrome extension. It is not affiliated with, endorsed by, or sponsored by X Corp, Twitter, or xAI.

## What the extension does

The extension shows your X Developer Console usage in the Chrome toolbar and popup: prepaid credit balance, billing-cycle spend vs spend cap, auto-recharge status, post-read meter, package tier, and billing-cycle reset timing.

An optional paid upgrade, **Pro**, adds alerts, a spend forecast, and a longer spend history with CSV export. Everything described under “Pro” below applies only if you buy and activate Pro. Without Pro, the extension does only what items 1 to 3 below describe.

## Data the extension accesses

To fulfill that single purpose, the extension:

1. **Reads your X session cookies** on `console.x.com` (`auth_token` and `twid` to detect that you are signed in, and `ct0` as the CSRF token the console APIs require) so it can call the Developer Console APIs while you are signed in. The extension does not ask you to paste a token and does not modify or store the cookie values separately.
2. **Requests usage and billing summary data from `console.x.com`** (the same unofficial console APIs used by the Credits and Usage pages).
3. **Stores a local cache** of what it read (your developer account name and ID, package name, prepaid and free credit balances and the free-credit expiry date, billing-cycle spend and spend cap, auto-recharge threshold and status, post-read usage against its cap, 30-day usage counts and estimated cost by event type, request totals, billing-cycle start and end dates, and the time and result of the last refresh) in Chrome’s `chrome.storage` on your device so the badge and popup can update without re-fetching every click.
## Pro: what changes

The popup tells you, next to the key field and before you click Activate, what activating changes: your key goes to Polar to be checked, and the extension starts keeping a daily spend history on your device. Activating is your agreement to that.

### Spend history

From the moment you activate Pro, the extension keeps a **daily history** of your X API spend, usage counts by event type, and end-of-day credit balance, for up to two years, in `chrome.storage` on your device. On the first day it also fills in up to 30 earlier days from the Console. It is never sent anywhere.

Nothing is recorded without Pro. If Pro stops (the key is removed, refunded, or cannot be checked for two weeks), recording stops and what was recorded stays on your device. You can delete it at any time with “Delete history” on the history page or in the popup; removing the extension also deletes it.

### Buying Pro

Pro is a one-time purchase sold by **Polar** (polar.sh), which acts as merchant of record and seller. Checkout happens on Polar’s website, not inside the extension and not through Google. Refunds are available for 14 days, no questions asked. Polar collects your email address, payment details and billing information under its own privacy policy. The extension never sees your payment details.

### Checking your license

The extension sends the details below to Polar’s license API (`api.polar.sh`):

- when you enter a key, and when you press “Check again” (at most once a minute);
- about once a day while Pro is active;
- about every 30 minutes while Pro is paused because the key could not be checked for two weeks (for example while you were offline), so Pro returns soon after you are back online;
- about once a day for 30 days after Polar rejects a key (for example after a refund), in case it is re-enabled, and then never again unless you enter it;
- never sooner than Polar asks, when it asks the extension to wait;
- once when you remove the key, to free its seat.

What is sent:

- your license key
- the seller’s public Polar organization identifier
- if your key has an activation limit, the fixed label “X API Usage Tracker (Chrome)” and afterwards the activation identifier Polar issued for this browser (also sent when you remove the key, to free the seat)

No usage data, cookies or X account information is sent to Polar. Polar’s reply includes your customer record from checkout (name, email address, billing address and tax ID if you gave one); the extension reads only what it needs to check the key and discards the rest without storing or logging it. It stores only: the key, a masked form of it for display (the last four characters), its activation identifier, whether it is valid, the key’s expiry date if it has one, when it was last checked, when it was first rejected (if it was), and how long Polar asked the extension to wait (if it did). These are kept in `chrome.storage` on your device.

A key bought for a different product from the same seller is refused. Removing the key in the popup (available whenever a key is saved, valid or not) deletes it from your device.

### Alerts

- **Desktop notifications** are created locally by Chrome. Nothing is sent anywhere.
- **Slack or Discord webhook (optional).** If you enter a webhook URL, each alert is sent to that URL: a short message containing the alert text (for example your spend, cap and balance figures) and your developer account name. It goes only to the Slack or Discord webhook you supplied. Only `hooks.slack.com` and Discord webhook URLs are accepted.

## What we do not do

- We do not operate a backend server for this extension.
- We do not send your usage data, cookies, or browsing activity to the extension author. The only third parties that ever receive anything are Polar (your license key, as described above) and, if you set one up, your own Slack or Discord webhook.
- We do not include analytics, advertising, or tracking SDKs.
- We do not sell user data, and we do not transfer it except for the two Pro transfers described above, each of which happens only because you chose to use that feature.
- We do not use remote code; all JavaScript ships inside the extension package.

Network requests go to `https://console.x.com/*` to read your usage, to `https://api.polar.sh` to check a Pro license key, and to a Slack or Discord webhook only if you add one. Each of those services applies its own privacy practices to data it processes.

## Limited use

The extension’s use of the data it reads from the X Developer Console complies with the Chrome Web Store User Data Policy, including the Limited Use requirements:

- **Allowed use.** The data is used only to provide the extension’s single purpose: showing your X API usage and credit spend.
- **Allowed transfer.** Your usage data is not transferred to the extension author. The only transfers are the ones described above, each needed for a feature you chose to use: your license key to Polar, and alert messages to a Slack or Discord webhook you supplied.
- **No advertising.** The data is never used for advertising, including personalized or interest-based ads, and is never sold.
- **No human reading.** Nobody, including the extension’s author, reads your data. It is not used to determine creditworthiness or for lending.

## Permissions

| Permission | Why |
|---|---|
| `storage` | Cache usage state locally; for Pro users also the daily history, alert settings and the license |
| `cookies` | Detect a signed-in X session (`auth_token`, `twid`) and read `ct0` for CSRF on console API calls |
| `alarms` | Refresh usage on a timer (~every 3 minutes) |
| Host: `https://console.x.com/*` | Call Developer Console usage/billing APIs |
| Optional: `notifications` | Pro desktop alerts. Requested only when you turn them on |
| Optional host: `https://hooks.slack.com/*`, `https://discord.com/api/webhooks/*` | Pro webhook alerts. Requested only when you save a webhook URL |

Optional permissions can be withdrawn at any time from the extension’s details page in Chrome.

## Contact

Questions or privacy requests: open an issue at  
https://github.com/zealot-network/x-usage-badge/issues

Source code:  
https://github.com/zealot-network/x-usage-badge

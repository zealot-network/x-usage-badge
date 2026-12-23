# X API Usage Tracker

Formerly **X Usage Badge**. A Chrome extension that puts your X Developer Console usage in your browser toolbar.

> **Unofficial.** This is an independent open-source project. It is not affiliated with, endorsed by, or sponsored by X Corp, Twitter, or xAI. "X" is a trademark of X Corp., used here only to describe what the extension does.

The badge shows how close you are to trouble — typically billing-cycle spend vs your spend cap, worst-cased with post-read meters. Click it for credit balance, spend vs limit, auto-recharge status, usage meters, and cycle countdown.

## Features

**Credits**
- Prepaid credit balance
- Free credit pool (when present), with expiry when available

**Billing-cycle spend**
- Current spend vs spend cap with progress bar
- Auto-recharge ON / OFF
- Over-limit state flagged loudly
- Badge switches to a red `$0` when credits run out, since that blocks the API

**Usage analytics**
- Summary: cycle cost, plus 30-day posts, users, requests
- Post reads vs the billing-cycle cap (badge meter)
- Event-type breakdown (Posts, Users, DMs, Likes, Follows, …) with estimated cost

**Package / cycle**
- Plan pill (e.g. Pay Per Use)
- Billing-cycle end date with a live countdown

**Pro (optional one-time purchase)**
- Alerts: desktop notifications and Slack/Discord webhooks for spend-cap thresholds, going over the cap, being on pace to reach it, low or empty balance, expiring free credits and spend spikes. Raising the cap mid-cycle re-arms the alerts that no longer apply. A webhook message that fails is retried at most five times, spread over no more than a day
- Forecast: daily burn rate, projected cycle spend, and when credits run out
- History: from activation on, daily spend kept beyond the Console's 30 days, with a chart and CSV export. Each X developer account has its own history, so switching accounts keeps both. Nothing is recorded without Pro; recorded history stays on the device if Pro stops. It can be deleted, for all accounts at once, from the history page or, while Pro is off, from the popup
- Unlocked with a Polar license key ($19 one-time; product "Pro license for X API Usage Tracker (unofficial)"). Each license is for one person, up to 5 Chrome profiles: see the [terms of sale](https://badges.zealot.company/terms/) and [refund policy](https://badges.zealot.company/refunds/). Removing the key also deletes the saved webhook URL and keeps the history. Pro stays hidden until `pro/config.js` holds the seller's Polar organization ID and at least one benefit ID

**Releasing a Pro build**
1. `npm test` (all tests) and `node tools/check-release.mjs`. The check refuses a sandbox build, sandbox identifiers anywhere in the shipped code or the production block (it compares against `tools/polar-sandbox.local.json`, kept locally and git-ignored), a missing X Pro benefit, Polar links on the wrong hosts, and any manifest change in permissions.
2. `POLAR_VERIFY_KEY=… node tools/verify-production.mjs` confirms online that Polar's production API accepts a real X Pro key with this configuration. It only validates (no seat is used) and never prints the key.
3. Zip with the command under Development.

**Error handling**
- If your X session has expired or you aren't signed in, the popup guides you to console.x.com and back with a one-click Refresh

## Install

### From source (developer mode)

1. Clone this repo
2. Visit `chrome://extensions`
3. Toggle **Developer mode** on (top right)
4. Click **Load unpacked** → select this folder
5. Sign in at [console.x.com](https://console.x.com). The badge populates within a few seconds.

## How it works

The extension reads the same cookie-authenticated console APIs that power the Developer Console billing and usage pages:

- `GET /api/me` — account + billing cycle
- `GET /api/accounts/{id}/credits` — balance + spend cap + auto-recharge threshold
- `GET /api/accounts/{id}/spend` — cycle spend totals
- `GET /api/accounts/{id}/usage?interval=30days&groupBy=eventType` — event-type analytics
- `GET /api/accounts/{id}/usage?interval=30days&groupBy=requestType` — request totals
- `GET /api/credits/pricing` — per-event unit prices for cost estimates

- `background.js` — service worker, single source of truth. Polls every 3 minutes plus on-demand.
- `pro/` — the Pro tier. Pure, tested modules (`config`, `derive`, `history`, `forecast`, `alerts`, `chart`, `license`, `format`) plus `runtime.js` (service-worker side), `popup-pro.js` (popup section) and `history-page.js` (history page). Run the tests with `node --test tests/*.test.mjs`.
- `history.html` — full-page spend history and CSV download (Pro).
- `popup.html` / `popup.js` — the UI. Light xAI-inspired chrome (off-white, not the black Claude/Cursor popups).

Auth uses your existing X session cookies on `console.x.com` (`auth_token` or `twid` to detect sign-in, `ct0` for CSRF). No token pasting required — just stay signed in to the console in Chrome.

## Permissions

- `storage` — persists usage state between browser restarts
- `cookies` — detects whether an X session cookie (`auth_token` or `twid`) is present / reads `ct0` for CSRF
- `alarms` — periodic background refresh every 3 minutes
- `host_permissions: ["https://console.x.com/*"]` — required to call the console APIs on your behalf

**Your usage data stays in your browser.** There is no server of ours, no analytics and no tracking. Two things can leave it, both Pro-only and both described in [PRIVACY.md](PRIVACY.md): a Pro license key is sent to Polar to check it, and alerts, with your developer account name and the spend, cap or balance figures, go to a Slack or Discord webhook if you add one. Reaching Polar needs no extra permission; notifications and webhook access are optional permissions requested when you turn those features on.

## Design

Popup UI follows [xAI](https://x.ai) brand standards (All Brand Standards DB) inverted onto a light ground so it is visually distinct from the near-black Claude / Cursor siblings:

| Token | Hex | Use |
|---|---|---|
| Background | `#E1E4E8` | Popup page (xAI off-white) |
| Surface | `#FFFFFF` | Elevated cards |
| Text | `#0A0A0A` | Primary copy |
| Accent | `#FF6308` | Title, mono labels (xAI orange) |
| Icon disc / X / ring | `#E1E4E8` / `#0A0A0A` / `#22c55e` | Off-white disc, sharp black X, green ring |
| Severity bars | `#22c55e` / `#f59e0b` / `#ef4444` | Progress fills |
| Live `%` badge | `#15803D` / `#B45309` / `#B91C1C` | Toolbar overlay (Claude/Cursor scheme) |

Typography: Inter + JetBrains Mono. Store listing assets live in `../store-assets/`.

## Development

There's no build step. Edit the files in place and reload the extension at `chrome://extensions` (↻ icon on the extension card).

To package for the Chrome Web Store:

```bash
node --test tests/*.test.mjs && node tools/check-release.mjs && zip -r ../x-api-usage-tracker.zip . -x "*.DS_Store" -x "__MACOSX/*" -x ".git/*" -x ".tmp/*" -x "tests/*" -x "tools/*" -x "package.json"
```

## Smoke test

1. Load unpacked as above
2. Open [console.x.com](https://console.x.com) and confirm you're signed in
3. Click the extension icon → **Refresh**
4. Confirm the badge shows a percentage and the popup shows:
   - Package pill
   - Billing-cycle end + countdown
   - Credit balance
   - Spend vs cap (and auto-recharge status)
   - Post-read meter (when available)

## License

MIT — see [LICENSE](LICENSE).

Framework adapted from [cursor-usage-badge](https://github.com/zealot-network/cursor-usage-badge) / [claude-usage-badge](https://github.com/zealot-network/claude-usage-badge).

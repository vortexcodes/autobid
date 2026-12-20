# SuperBid

A better front end for FRC swag auctions that run on a public Google Sheet + Google Form.
Live at **https://superbid.vortex1.dev** (Cloudflare Worker `superbid` on the `vortex1.dev` zone).
The old address, autobid.vortex1.dev, redirects here.

- Live countdown with anti-snipe, item cards with photos, "winning / outbid" tracking per user
- One-click binding bids (the Worker fills in the auction's Google Form)
- Sort by team EPA (Statbotics, with a 2026 snapshot fallback)
- `/admin`: log of every bid placed through SuperBid (needs the admin key)

## Outbid alerts (Android + smartwatch)

Turn on **🔔 Alert me when I'm outbid** under 👤 Your info. It uses Web Push, so alerts arrive with the site closed:

- The `BidLog` Durable Object checks each subscriber's round every 30 s (an alarm that only runs while someone has alerts on) and pushes when they lose an item.
- On Android each alert has **Bid $X (+$1)** and **Bid $X (+$5)** buttons (Chrome allows 2). They're normal Android notification actions, so a paired Garmin / Wear OS watch shows them too. Pressing one makes `sw.js` POST `/api/push/bid`, which re-checks the price, places the bid and replaces the alert with ✓ or ✗.
- **Send test alert** (in Your info) sends a fake alert whose buttons never bid, to check the watch end to end.
- iPhone: only after Share → Add to Home Screen (iOS rule), and iOS shows no action buttons.
- VAPID keys are generated once and kept in the Durable Object: nothing to configure. `/api/admin/alerts` (admin key) lists subscriptions.

## Files
| File | What |
|---|---|
| `worker.js` | Cloudflare Worker: serves pages, proxies Sheet/Form/Photos, bid log (SQLite Durable Object), EPA |
| `index.html` | The bidding UI |
| `sw.js` | Service worker: shows outbid alerts and handles their Bid buttons |
| `admin.html` | Admin bid log |
| `photo-labels.json` | Hand-verified photo → item number map for the Alex118 album |
| `epa-2026.json` | 2026 season EPA snapshot used when Statbotics is down |
| `deploy.sh` | Deploys via the Cloudflare API (`./deploy.sh`, add `--migrate` only on a brand-new Worker) |
| `auction.py` | The original local-only version (Python, `python3 auction.py`) |

## Deploy
Needs a Cloudflare API token with Workers Scripts Edit + Workers Routes Edit for the account/zone.
The admin key is a Worker secret named `ADMIN_KEY` (not stored in this repo).

## Discord login

Logging in with Discord saves each person's info and ★ stars to their account (stored in the `BidLog` Durable Object), so they follow them across devices and browsers. To turn it on:

1. Create an application at https://discord.com/developers/applications.
2. Under **OAuth2**, add the redirect `https://superbid.vortex1.dev/auth/callback`.
3. In Cloudflare (**Workers & Pages → superbid → Settings → Variables and Secrets**), add two **Secrets**: `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`.

Until both are set, the login button stays hidden and the site works as before. The `autobid.vortex1.dev/migrate` page copies stars saved under the old domain over to the new one, one time per browser.

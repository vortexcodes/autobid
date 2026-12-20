# SuperBid

A better front end for FRC swag auctions that run on a public Google Sheet + Google Form.
Live at **https://superbid.vortex1.dev** (Cloudflare Worker `superbid` on the `vortex1.dev` zone).
The old address, autobid.vortex1.dev, redirects here.

- Live countdown with anti-snipe, item cards with photos, "winning / outbid" tracking per user
- One-click binding bids (the Worker fills in the auction's Google Form)
- Sort by team EPA (Statbotics, with a 2026 snapshot fallback)
- Card photos flip (arrows, dots, swipe) so you can see the back of shirts; lightbox has thumbnails
- `/admin` (🛠 Admin button in the header): log of every bid placed through SuperBid (needs the admin key)

## Files
| File | What |
|---|---|
| `worker.js` | Cloudflare Worker: serves pages, proxies Sheet/Form/Photos, bid log (SQLite Durable Object), EPA |
| `index.html` | The bidding UI |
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

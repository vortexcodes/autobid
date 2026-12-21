// superbid.vortex1.dev — Cloudflare Worker: serves the UI and proxies the public
// Google Sheet / Google Form / Google Photos album the UI needs (browsers can't
// reach those directly because of CORS).
import { DurableObject } from "cloudflare:workers";
import PAGE from "./index.html";
import ADMIN_PAGE from "./admin.html";
import TRENDS_PAGE from "./trends.html";
import LABELS_TXT from "./labels.txt";
import EPA_TXT from "./epa.txt";
import EXT_JS from "./ext.txt";
// 2026 season EPA snapshot (Statbotics via the BREAD 5940 mirror), used when the Statbotics API is down.
const EPA_SNAPSHOT = { year: 2026, epa: JSON.parse(EPA_TXT) };
// Hand-verified photo -> item numbers for known albums (read from the number cards in each photo).
const LABELS = JSON.parse(LABELS_TXT);

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const ID = /^[A-Za-z0-9_-]{20,80}$/;

const json = (obj, status = 200, maxAge = 0) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store" },
  });
const fail = (msg, status = 400) => json({ error: msg }, status);
const gfetch = (url, init = {}) =>
  fetch(url, { redirect: "follow", ...init, headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", ...(init.headers || {}) } });

// Small edge cache so many viewers don't hammer Google.
async function cached(key, ttl, make) {
  const cache = caches.default;
  const req = new Request("https://cache.superbid/" + encodeURIComponent(key));
  const hit = await cache.match(req);
  if (hit) return hit.json();
  const val = await make();
  await cache.put(req, new Response(JSON.stringify(val), { headers: { "cache-control": `max-age=${ttl}` } }));
  return val;
}


// ---------- Bid log (SQLite Durable Object) ----------
// Every bid submitted through SuperBid is recorded here so the site owner can review it at /admin.
export class BidLog extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS bids (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, sheet TEXT, form TEXT,
      name TEXT, handle TEXT, num TEXT, option TEXT, amount REAL, ok INTEGER, error TEXT, country TEXT, city TEXT, ua TEXT)`);
    try { ctx.storage.sql.exec("ALTER TABLE bids ADD COLUMN discord TEXT"); } catch {}
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS users (uid TEXT PRIMARY KEY, username TEXT, display TEXT, avatar TEXT,
      data TEXT, created INTEGER, seen INTEGER)`);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, uid TEXT, created INTEGER)");
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS locks (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, discord TEXT, sheet TEXT, form TEXT, num TEXT,
      name TEXT, handle TEXT, email TEXT, max REAL, cfg TEXT, created INTEGER, active INTEGER, last_amt REAL, last_bid INTEGER, fails INTEGER,
      status TEXT, ends INTEGER, checked INTEGER, UNIQUE(uid, sheet, num))`);
    try { ctx.storage.sql.exec("ALTER TABLE locks ADD COLUMN plan_end INTEGER"); } catch {}
    try { ctx.storage.sql.exec("ALTER TABLE locks ADD COLUMN plan_left INTEGER"); } catch {}
  }
  login(u) {
    const now = Date.now();
    this.ctx.storage.sql.exec(`INSERT INTO users (uid,username,display,avatar,data,created,seen) VALUES (?,?,?,?,'{}',?,?)
      ON CONFLICT(uid) DO UPDATE SET username=excluded.username, display=excluded.display, avatar=excluded.avatar, seen=excluded.seen`,
      u.uid, u.username, u.display, u.avatar, now, now);
    const token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.ctx.storage.sql.exec("INSERT INTO sessions (token,uid,created) VALUES (?,?,?)", token, u.uid, now);
    return token;
  }
  logout(token) { this.ctx.storage.sql.exec("DELETE FROM sessions WHERE token = ?", token); }
  me(token) {
    if (!token) return null;
    const r = this.ctx.storage.sql.exec(`SELECT u.* FROM sessions s JOIN users u ON u.uid = s.uid WHERE s.token = ?`, token).toArray()[0];
    if (!r) return null;
    this.ctx.storage.sql.exec("UPDATE users SET seen = ? WHERE uid = ?", Date.now(), r.uid);
    let data = {}; try { data = JSON.parse(r.data || "{}"); } catch {}
    return { uid: r.uid, username: r.username, display: r.display, avatar: r.avatar, data };
  }
  saveData(token, data) {
    const r = this.ctx.storage.sql.exec("SELECT uid FROM sessions WHERE token = ?", token).toArray()[0];
    if (!r) return false;
    this.ctx.storage.sql.exec("UPDATE users SET data = ? WHERE uid = ?", JSON.stringify(data), r.uid);
    return true;
  }
  users() { return this.ctx.storage.sql.exec("SELECT uid,username,display,avatar,data,created,seen FROM users ORDER BY seen DESC").toArray(); }
  add(r) {
    this.ctx.storage.sql.exec("INSERT INTO bids (ts,sheet,form,name,handle,num,option,amount,ok,error,country,city,ua,discord) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      r.ts, r.sheet, r.form, r.name, r.handle, r.num, r.option, r.amount, r.ok ? 1 : 0, r.error, r.country, r.city, r.ua, r.discord || null);
  }
  list(limit = 2000) { return this.ctx.storage.sql.exec("SELECT * FROM bids ORDER BY id DESC LIMIT ?", limit).toArray(); }
  importRows(rows) {
    for (const r of rows) this.add(r);
    return rows.length;
  }
  remove(id) { this.ctx.storage.sql.exec("DELETE FROM bids WHERE id = ?", id); }

  // ---- Lock-on: auto-bid +$1 at a random moment 10:00-5:00 before an item closes (runs here, so the browser can be closed) ----
  lockList(uid, sheet) {
    return this.ctx.storage.sql.exec("SELECT id,sheet,num,max,active,last_amt,last_bid,status,ends,checked FROM locks WHERE uid = ? AND sheet = ? ORDER BY num", uid, sheet).toArray();
  }
  async lockSet(uid, discord, l) {
    this.ctx.storage.sql.exec(`INSERT INTO locks (uid,discord,sheet,form,num,name,handle,email,max,cfg,created,active,last_amt,last_bid,fails,status,ends,checked)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,1,0,0,0,'Starting…',0,0)
      ON CONFLICT(uid,sheet,num) DO UPDATE SET discord=excluded.discord, form=excluded.form, name=excluded.name, handle=excluded.handle, email=excluded.email,
        max=excluded.max, cfg=excluded.cfg, active=1, fails=0, status='Starting…', plan_end=0`,
      uid, discord, l.sheet, l.form, l.num, l.name, l.handle, l.email, l.max, JSON.stringify(l.cfg), Date.now());
    await this.ctx.storage.setAlarm(Date.now() + 1000);
  }
  lockDel(uid, id) { this.ctx.storage.sql.exec("DELETE FROM locks WHERE uid = ? AND id = ?", uid, id); }
  lockUpd(id, f) {
    const k = Object.keys(f);
    this.ctx.storage.sql.exec(`UPDATE locks SET ${k.map((x) => x + " = ?").join(", ")}, checked = ? WHERE id = ?`, ...k.map((x) => f[x]), Date.now(), id);
  }
  async alarm() {
    let next = 5 * 60e3;
    try {
      const locks = this.ctx.storage.sql.exec("SELECT * FROM locks WHERE active = 1").toArray();
      if (!locks.length) return;
      const groups = new Map(); // one sheet read per auction, however many items are locked
      for (const l of locks) { const k = l.sheet + "|" + l.cfg; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(l); }
      for (const ls of groups.values()) {
        let st;
        try { st = await auctionState(ls[0].sheet, JSON.parse(ls[0].cfg)); }
        catch (e) { for (const l of ls) this.lockUpd(l.id, { status: "Couldn't read the sheet: " + String(e.message || e).slice(0, 150) }); next = Math.min(next, 30e3); continue; }
        for (const l of ls) { try { next = Math.min(next, await this.runLock(l, st)); } catch (e) { this.lockUpd(l.id, { status: "Error: " + String(e.message || e).slice(0, 150) }); next = Math.min(next, 30e3); } }
      }
      await this.ctx.storage.setAlarm(Date.now() + Math.max(2e3, next));
    } catch (e) {
      await this.ctx.storage.setAlarm(Date.now() + 30e3);
    }
  }
  async runLock(l, st) {
    const cfg = JSON.parse(l.cfg), now = Date.now(), me = { name: l.name, handle: l.handle };
    const it = st.items[l.num];
    if (!it) { this.lockUpd(l.id, { status: `Item #${l.num} isn't on the items tab` }); return 5 * 60e3; }
    const hist = st.bids.filter((b) => b.num === l.num);
    const last = hist.reduce((m, b) => Math.max(m, b.t), 0);
    const top = hist.reduce((a, b) => (!a || b.amount > a.amount ? b : a), null);
    const high = Math.max(it.bid, top ? top.amount : 0);
    const end = cfg.close ? Math.max(cfg.close, last + cfg.snipe) : 0;
    const pending = l.last_amt > high && now - l.last_bid < 3 * 60e3; // our auto-bid, not in the sheet yet
    const winning = pending || (it.holder && isMeS(it.holder, me)) || (top && top.amount >= high && (isMeS(top.handle, me) || isMeS(top.name, me)));
    if (!end) { this.lockUpd(l.id, { status: "Close time unknown: set it under ⚙ Auction, then lock again", ends: 0 }); return 5 * 60e3; }
    const left = end - now;
    if (left <= 0) { this.lockUpd(l.id, { active: 0, ends: end, status: winning ? `Closed: you won at ${usd(high)}` : `Closed at ${usd(high)}` }); return 5 * 60e3; }
    // Pick a fresh random moment between 10:00 and 5:00 left each time the close time moves (every new bid does that).
    if (l.plan_end !== end) { l.plan_end = end; l.plan_left = Math.round(LOCK_MIN + Math.random() * (LOCK_MAX - LOCK_MIN)); this.lockUpd(l.id, { plan_end: end, plan_left: l.plan_left }); }
    const fireAt = end - l.plan_left, untilFire = fireAt - now;
    const wait = Math.min(5 * 60e3, Math.max(2e3, untilFire > 0 ? untilFire : 20e3));
    if (winning) { this.lockUpd(l.id, { ends: end, status: pending ? `Auto-bid ${usd(l.last_amt)} sent, waiting for the sheet` : `Winning at ${usd(high)}` }); return wait; }
    if (untilFire > 0) { this.lockUpd(l.id, { ends: end, status: `Armed: bids ${usd(high + 1)} at ${mmss(l.plan_left)} left` }); return wait; }
    const amt = high + 1;
    if (l.max && amt > l.max) { this.lockUpd(l.id, { ends: end, status: `Outbid at ${usd(high)}: over your ${usd(l.max)} max, not bidding` }); return 30e3; }
    const rec = { ts: now, sheet: l.sheet, form: l.form, name: l.name, handle: l.handle, num: l.num, option: "", amount: amt, ok: false, error: null,
      country: "", city: "", ua: "SuperBid lock-on (auto)", discord: l.discord };
    try {
      const r = await submitBid({ form: l.form, name: l.name, handle: l.handle, email: l.email, num: l.num, amount: amt });
      rec.ok = true; rec.option = r.option; this.add(rec);
      this.lockUpd(l.id, { ends: end, last_amt: amt, last_bid: now, fails: 0, status: `Auto-bid ${usd(amt)}` });
    } catch (e) {
      rec.error = String(e.message || e).slice(0, 300); this.add(rec);
      const fails = (l.fails || 0) + 1;
      this.lockUpd(l.id, { ends: end, fails, active: fails >= 3 ? 0 : 1, status: `Auto-bid ${usd(amt)} failed${fails >= 3 ? " 3 times, stopped" : ""}: ${rec.error}` });
    }
    return 20e3;
  }
  async getEpa() { return (await this.ctx.storage.get("epa")) || null; }
  async setEpa(d) { await this.ctx.storage.put("epa", d); }
}
const logStub = (env) => env.LOG.get(env.LOG.idFromName("main"));

// ---------- Lock-on (owner only) ----------
// Discord usernames allowed to use lock-on. Hidden from everyone else: /ext.js and /api/locks 404 for them.
// When they aren't the high bidder, the server bids $1 over the current high bid at a random moment
// between 10:00 and 5:00 before the item closes (up to an optional max).
const LOCK_USERS = ["vor_t3x1"];
const LOCK_MAX = 10 * 60e3, LOCK_MIN = 5 * 60e3; // bid at a random moment with this much time left
const mmss = (ms) => `${Math.floor(ms / 60e3)}:${String(Math.floor(ms / 1e3) % 60).padStart(2, "0")}`;
const canLock = (u) => !!u && LOCK_USERS.includes(String(u.username || "").toLowerCase());
const usd = (n) => "$" + (Number.isInteger(n) ? n : n.toFixed(2));

// Server-side copies of the page's sheet parsing (index.html), just what lock-on needs.
function parseCSV(t) { const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < t.length; i++) { const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ",") { row.push(f); f = ""; } else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; } else if (c !== "\r") f += c; }
  if (f || row.length) { row.push(f); rows.push(row); } return rows; }
const money = (s) => { const m = String(s || "").replace(/,/g, "").match(/\d+(\.\d+)?/); return m ? +m[0] : 0; };
const normH = (s) => (s || "").toLowerCase().replace(/^@/, "").replace(/[^a-z0-9]/g, "");
function isMeS(s, me) { const x = normH(s); if (!x) return false; const h = normH(me.handle), n = normH(me.name);
  return (h && x === h) || (n && x === n) || (h && normH(String(s).split("|")[0]) === h); }
function tzOff(tz, ms) { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms) / 60000; }
function zoned(y, mo, d, h, mi, s, tz) { const g = Date.UTC(y, mo - 1, d, h, mi, s); const t = g - tzOff(tz, g) * 60000; return g - tzOff(tz, t) * 60000; }
function parseTs(s, tz) { const m = String(s).match(/(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):?(\d{2})?/); return m ? zoned(+m[3], +m[1], +m[2], +m[4], +m[5], +(m[6] || 0), tz) : 0; }
function srvItems(rows) {
  let hi = rows.findIndex((r) => r.some((c) => /item/i.test(c)) && r.some((c) => /bid/i.test(c)));
  if (hi < 0) hi = rows.findIndex((r) => r.some((c) => /item/i.test(c)));
  const H = (rows[hi] || []).map((c) => c.toLowerCase().trim());
  const col = (...res) => { for (const re of res) { const i = H.findIndex((h) => re.test(h)); if (i >= 0) return i; } return -1; };
  const ci = { num: col(/item\s*(number|num|#|no)/, /^item$/, /^#$/, /lot/), bid: col(/current/, /high/, /bid/), holder: col(/held/, /holder/, /leader/, /winning/, /bidder/) };
  const g = (r, k) => (ci[k] >= 0 ? (r[ci[k]] || "").trim() : "");
  const out = {};
  for (const r of rows.slice(hi + 1)) {
    if (!/^\s*#?\d{1,4}\s*$/.test(g(r, "num"))) continue;
    const bidRaw = g(r, "bid");
    out[g(r, "num").replace("#", "").trim().padStart(3, "0")] = { bid: /no bid/i.test(bidRaw) ? 0 : money(bidRaw), holder: /no bid/i.test(g(r, "holder")) ? "" : g(r, "holder") };
  }
  return out;
}
function srvBids(rows, tz) {
  const hi = Math.max(0, rows.findIndex((r) => r.some((c) => /timestamp/i.test(c))));
  const H = (rows[hi] || []).map((c) => c.toLowerCase().trim());
  const col = (...res) => { for (const re of res) { const i = H.findIndex((h) => re.test(h) && !/binding|understand|agree|final/.test(h)); if (i >= 0) return i; } return -1; };
  const c = { ts: col(/timestamp/), name: col(/^name/, /your name/, /name/), handle: col(/discord/, /handle/, /user/), item: col(/bid on/, /item/, /lot/), amt: col(/^my bid/, /bid is/, /amount/, /offer/, /bid(?! on)/) };
  return rows.slice(hi + 1).map((r) => { const m = (r[c.item] || "").match(/^\s*#?\s*(\d{1,4})/);
    return m && r[c.ts] ? { t: parseTs(r[c.ts], tz), name: (r[c.name] || "").trim(), handle: (r[c.handle] || "").trim(), num: m[1].padStart(3, "0"), amount: money(r[c.amt]) } : null; }).filter(Boolean);
}
async function auctionState(sheet, cfg) {
  const items = srvItems(parseCSV(await sheetCsv(sheet, cfg.itGid)));
  let bt = "";
  if (cfg.btGid) bt = await sheetCsv(sheet, cfg.btGid);
  else if (cfg.btName) {
    const r = await gfetch(`https://docs.google.com/spreadsheets/d/${sheet}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(cfg.btName)}`);
    if (r.ok) bt = await r.text();
  }
  return { items, bids: bt ? srvBids(parseCSV(bt), cfg.tz) : [] };
}

// Constant-time-ish compare for the admin key.
function keyOk(env, k) {
  const a = env.ADMIN_KEY || "", b = k || "";
  if (!a || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ---------- EPA (Statbotics) ----------
async function epaTable(year) {
  const out = {};
  for (let off = 0; off < 10000; off += 1000) {
    const r = await fetch(`https://api.statbotics.io/v3/team_years?year=${year}&limit=1000&offset=${off}`, { headers: { "User-Agent": "superbid.vortex1.dev" }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) break;
    const rows = await r.json();
    if (!Array.isArray(rows) || !rows.length) break;
    for (const t of rows) {
      const e = t.epa || {};
      const v = (e.total_points && e.total_points.mean) ?? e.mean ?? t.epa_end ?? null;
      if (v != null) out[t.team] = Math.round(v * 10) / 10;
    }
    if (rows.length < 1000) break;
  }
  return out;
}

// ---------- Sheets ----------
async function sheetMeta(sheet) {
  const r = await gfetch(`https://docs.google.com/spreadsheets/d/${sheet}/htmlview`);
  const html = await r.text();
  if (!r.ok || /accounts\.google\.com/.test(r.url)) throw new Error("Sheet isn't public (needs 'Anyone with the link can view')");
  const tabs = [];
  const seen = new Set();
  // items.push({name: "All Items", pageUrl: "...", gid: "0", ...})
  for (const m of html.matchAll(/name:\s*"((?:[^"\\]|\\.)*)",\s*pageUrl:\s*"[^"]*",\s*gid:\s*"(\d+)"/g)) {
    const name = unescapeJs(m[1]);
    if (!seen.has(m[2])) { seen.add(m[2]); tabs.push({ name, gid: m[2] }); }
  }
  if (!tabs.length) {
    for (const m of html.matchAll(/id="sheet-button-(\d+)"[^>]*>\s*<a[^>]*>([^<]+)<\/a>/g)) {
      if (!seen.has(m[1])) { seen.add(m[1]); tabs.push({ name: decodeEntities(m[2]), gid: m[1] }); }
    }
  }
  const title = decodeEntities((html.match(/<title>([^<]*)<\/title>/) || [])[1] || "").replace(/\s*-\s*Google (Drive|Sheets)\s*$/, "");
  const albums = [...new Set([...html.matchAll(/photos\.app\.goo\.gl(?:\/|%2F)([A-Za-z0-9]+)/g)].map((m) => "https://photos.app.goo.gl/" + m[1]))];
  const forms = [...new Set([...html.matchAll(/(?:docs\.google\.com(?:\/|%2F)forms(?:\/|%2F)d(?:\/|%2F)e(?:\/|%2F)([A-Za-z0-9_-]+))|(?:forms\.gle(?:\/|%2F)([A-Za-z0-9]+))/g)]
    .map((m) => (m[1] ? `https://docs.google.com/forms/d/e/${m[1]}/viewform` : `https://forms.gle/${m[2]}`)))];
  return { title, tabs, albums, forms };
}
const unescapeJs = (s) => s.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(.)/g, "$1");
const decodeEntities = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

async function sheetCsv(sheet, gid) {
  const r = await gfetch(`https://docs.google.com/spreadsheets/d/${sheet}/export?format=csv&gid=${gid}`);
  if (!r.ok) throw new Error(`Couldn't read sheet tab (HTTP ${r.status})`);
  return r.text();
}

// ---------- Forms ----------
function formUrl(f) {
  if (/^https:\/\/forms\.gle\/[A-Za-z0-9]+$/.test(f)) return f;
  const m = f.match(/forms\/d\/(e\/)?([A-Za-z0-9_-]{20,})/);
  if (m) return `https://docs.google.com/forms/d/${m[1] || ""}${m[2]}/viewform`;
  if (ID.test(f)) return `https://docs.google.com/forms/d/e/${f}/viewform`;
  throw new Error("Not a Google Form link");
}

async function loadForm(f) {
  const r = await gfetch(formUrl(f));
  if (/accounts\.google\.com/.test(r.url)) throw new Error("This form requires Google sign-in, so it can't be submitted for you");
  const html = await r.text();
  const m = html.match(/FB_PUBLIC_LOAD_DATA_\s*=\s*([\s\S]*?);\s*<\/script>/);
  if (!m) throw new Error(/no longer accepting|closed/i.test(html) ? "The form is closed (not accepting responses)" : "Couldn't read the form");
  const data = JSON.parse(m[1]);
  const qs = [];
  for (const q of data[1][1] || []) {
    if (!q || !q[4] || !q[4][0]) continue;
    const sub = q[4][0];
    qs.push({ title: q[1] || "", type: q[3], entry: sub[0], required: !!sub[2], options: (sub[1] || []).map((o) => o[0]).filter((x) => x != null && x !== "") });
  }
  const find = (pred) => qs.find(pred) || null;
  const lc = (q) => q.title.toLowerCase();
  const agree = find((q) => /binding|understand|agree|final/.test(lc(q)) && q.options.length <= 3);
  const item = find((q) => q !== agree && q.options.length > 3) || find((q) => q !== agree && /bid on|item/.test(lc(q)));
  const map = {
    name: find((q) => q !== agree && /name/.test(lc(q)) && !/discord|team|handle|user/.test(lc(q)) && !q.options.length),
    handle: find((q) => q !== agree && /discord|handle|username|user name/.test(lc(q)) && !q.options.length),
    agree,
    item,
    amount: find((q) => q !== agree && q !== item && /bid|amount|offer|\$/.test(lc(q)) && !q.options.length),
  };
  const action = (html.match(/action="(https:\/\/docs\.google\.com\/forms\/[^"]+\/formResponse)"/) || [])[1];
  const fbzx = (html.match(/name="fbzx" value="([^"]+)"/) || [])[1] || null;
  return { title: data[3] || data[1][8] || "", questions: qs, map, action, fbzx, needsEmail: /name="emailAddress"/.test(html) };
}

async function submitBid(body) {
  const { form, name, handle, num, amount, email } = body;
  if (!form || !name || !handle || !num || !(Number(amount) > 0)) throw new Error("Missing name, handle, item or amount");
  const F = await loadForm(form);
  const miss = Object.entries(F.map).filter(([, v]) => !v).map(([k]) => k);
  if (miss.length) throw new Error("Form layout not recognized (missing: " + miss.join(", ") + ")");
  if (!F.action) throw new Error("Couldn't find the form's submit address");
  const n = parseInt(num, 10);
  const opt = F.map.item.options.find((o) => { const m = o.match(/^\s*#?\s*(\d+)/); return m && parseInt(m[1], 10) === n; });
  if (F.map.item.options.length && !opt) throw new Error(`Item #${num} isn't in this form's dropdown (wrong round's form?)`);
  if (F.needsEmail && !email) throw new Error("This form collects email; add it under Your info");
  const amt = String(Number(amount));
  const p = new URLSearchParams();
  p.append(`entry.${F.map.name.entry}`, name);
  p.append(`entry.${F.map.handle.entry}`, handle);
  p.append(`entry.${F.map.agree.entry}`, F.map.agree.options[0] || "Yes, I agree");
  p.append(`entry.${F.map.item.entry}`, opt || String(num));
  p.append(`entry.${F.map.amount.entry}`, amt);
  if (email) p.append("emailAddress", email);
  p.append("fvv", "1");
  p.append("pageHistory", "0");
  if (F.fbzx) p.append("fbzx", F.fbzx);
  const r = await gfetch(F.action, { method: "POST", body: p, headers: { "content-type": "application/x-www-form-urlencoded" } });
  const html = await r.text();
  if (!r.ok) throw new Error(`Google rejected the bid (HTTP ${r.status})`);
  if (/FB_PUBLIC_LOAD_DATA_/.test(html) && !/freebirdFormviewerViewResponseConfirmationMessage|response has been recorded/i.test(html))
    throw new Error("Google returned the form again; the bid was probably not accepted");
  return { ok: true, option: opt || String(num), amount: amt };
}

// ---------- Google Photos shared album ----------
function photoUrl(u) {
  if (/^https:\/\/photos\.app\.goo\.gl\/[A-Za-z0-9]+$/.test(u)) return u;
  if (/^https:\/\/photos\.google\.com\/(u\/\d+\/)?share\/[A-Za-z0-9_-]+(\?key=[A-Za-z0-9_-]+)?$/.test(u)) return u;
  throw new Error("Not a Google Photos shared album link");
}

function extractData(html, key) {
  const i = html.indexOf(`key: '${key}'`);
  if (i < 0) return null;
  const s = html.indexOf("data:", i);
  const e = html.indexOf(", sideChannel:", s);
  if (s < 0 || e < 0) return null;
  try { return JSON.parse(html.slice(s + 5, e)); } catch { return null; }
}

function mediaFrom(list) {
  const out = [];
  for (const it of list || []) {
    if (!Array.isArray(it) || typeof it[0] !== "string" || !Array.isArray(it[1]) || typeof it[1][0] !== "string") continue;
    const strings = [];
    (function walk(x, d) { if (d > 6) return; if (typeof x === "string" && x.length < 300 && !/^https?:/.test(x)) strings.push(x); else if (Array.isArray(x)) x.forEach((y) => walk(y, d + 1)); else if (x && typeof x === "object") Object.values(x).forEach((y) => walk(y, d + 1)); })(it.slice(2), 0);
    out.push({ id: it[0], url: it[1][0], w: it[1][1], h: it[1][2], ts: it[2], text: strings.filter((s) => s !== it[0]).slice(0, 12) });
  }
  return out;
}

async function albumPhotos(u) {
  u = photoUrl(u);
  if (u.includes("photos.app.goo.gl")) {
    // With a full Chrome user-agent Google serves a JS "deep link" page instead of redirecting.
    const rr = await fetch(u, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0" } });
    const loc = rr.headers.get("location");
    if (!loc || !/^https:\/\/photos\.google\.com\//.test(loc)) throw new Error("Couldn't open the album link");
    u = loc;
  }
  const r = await gfetch(u);
  const html = await r.text();
  const final = r.url;
  const d = extractData(html, "ds:1") || extractData(html, "ds:0");
  if (!d) throw new Error("Couldn't read the photo album (is it shared by link?)");
  let photos = mediaFrom(d[1]);
  let token = d[2];
  const title = (Array.isArray(d[3]) && d[3][1]) || "";
  // Large albums are paginated: follow the continuation token via batchexecute.
  const shareId = (final.match(/share\/([A-Za-z0-9_-]+)/) || [])[1];
  const key = (final.match(/[?&]key=([A-Za-z0-9_-]+)/) || [])[1];
  const at = (html.match(/"SNlM0e":"([^"]+)"/) || [])[1];
  for (let page = 0; token && shareId && page < 20; page++) {
    const freq = JSON.stringify([[["snAcKc", JSON.stringify([shareId, token, null, key]), null, "generic"]]]);
    const body = new URLSearchParams({ "f.req": freq });
    if (at) body.append("at", at);
    const rr = await gfetch("https://photos.google.com/_/PhotosUi/data/batchexecute?rpcids=snAcKc&rt=c", {
      method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
    });
    const txt = await rr.text();
    const line = txt.split("\n").find((l) => l.includes('"snAcKc"'));
    if (!line) break;
    let inner;
    try { inner = JSON.parse(JSON.parse(line)[0][2]); } catch { break; }
    const more = mediaFrom(inner[1]);
    if (!more.length) break;
    photos = photos.concat(more);
    token = inner[2];
  }
  const lab = LABELS[shareId] || {};
  for (const p of photos) if (lab[p.id]) p.item = lab[p.id];
  return { title, count: photos.length, labeled: photos.some((p) => p.item), photos };
}

// ---------- Discord login ----------
const SITE = "https://superbid.vortex1.dev";
const cookie = (req, k) => ((req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + k + "=([^;]+)")) || [])[1] || "";
const discordOn = (env) => !!(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET);
const redirect = (to, cookies = []) => { const h = new Headers({ location: to, "cache-control": "no-store" }); for (const c of cookies) h.append("set-cookie", c); return new Response(null, { status: 302, headers: h }); };
const safeBack = (b) => (typeof b === "string" && b.startsWith("/") && !b.startsWith("//") ? b : "/");

// Old domain: hand the browser's saved stars/info (localStorage lives per domain) back to the new site.
const MIGRATE_PAGE = `<!doctype html><meta charset="utf-8"><title>SuperBid</title><script>
var d={};try{for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(k.indexOf("ab_")===0)d[k]=localStorage.getItem(k);}}catch(e){}
var b=new URLSearchParams(location.search).get("back")||"/";if(b.charAt(0)!=="/"||b.charAt(1)==="/")b="/";
location.replace("${SITE}"+b+"#ab_import="+encodeURIComponent(JSON.stringify(d)));
</script>`;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // Old name: send autobid.vortex1.dev links (and in-flight API calls) to the new domain.
    if (url.hostname === "autobid.vortex1.dev") {
      if (url.pathname === "/migrate") return new Response(MIGRATE_PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      url.hostname = "superbid.vortex1.dev";
      return Response.redirect(url.toString(), req.method === "GET" || req.method === "HEAD" ? 301 : 308);
    }
    const q = (k) => (url.searchParams.get(k) || "").trim();
    try {
      switch (url.pathname) {
        case "/":
        case "/index.html":
          return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
        case "/auth/login": {
          if (!discordOn(env)) return fail("Discord login isn't set up yet", 503);
          const state = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
          const back = safeBack(q("back"));
          const au = new URL("https://discord.com/oauth2/authorize");
          au.search = new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, response_type: "code", scope: "identify", prompt: "none",
            redirect_uri: SITE + "/auth/callback", state }).toString();
          return redirect(au.toString(), [`sb_state=${state}.${encodeURIComponent(back)}; Path=/auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax`]);
        }
        case "/auth/callback": {
          if (!discordOn(env)) return fail("Discord login isn't set up yet", 503);
          const raw = cookie(req, "sb_state"), dot = raw.indexOf(".");
          const st = dot > 0 ? raw.slice(0, dot) : "";
          let back = "/"; try { back = safeBack(decodeURIComponent(raw.slice(dot + 1))); } catch {}
          if (!q("code") || !st || q("state") !== st) return redirect(back + "#login=failed");
          const tr = await fetch("https://discord.com/api/oauth2/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET, grant_type: "authorization_code",
              code: q("code"), redirect_uri: SITE + "/auth/callback" }) });
          const tok = await tr.json();
          if (!tok.access_token) return redirect(back + "#login=failed");
          const du = await (await fetch("https://discord.com/api/users/@me", { headers: { authorization: "Bearer " + tok.access_token } })).json();
          if (!du.id) return redirect(back + "#login=failed");
          const token = await logStub(env).login({ uid: du.id, username: du.username, display: du.global_name || du.username,
            avatar: du.avatar ? `https://cdn.discordapp.com/avatars/${du.id}/${du.avatar}.png?size=64` : "" });
          return redirect(back, [`sb_sess=${token}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`, "sb_state=; Path=/auth; Max-Age=0"]);
        }
        case "/auth/logout": {
          const t = cookie(req, "sb_sess"); if (t) await logStub(env).logout(t);
          return redirect("/", ["sb_sess=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"]);
        }
        case "/api/me": {
          const t = cookie(req, "sb_sess");
          if (req.method === "PUT") {
            const txt = await req.text();
            if (txt.length > 50000) return fail("Too much data");
            if (!t || !(await logStub(env).saveData(t, JSON.parse(txt)))) return fail("Not logged in", 401);
            return json({ ok: true });
          }
          const user = t ? await logStub(env).me(t) : null;
          return new Response(JSON.stringify({ discord: discordOn(env), user, ...(canLock(user) ? { ext: "/ext.js" } : {}) }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
        }
        case "/ext.js": {
          const t = cookie(req, "sb_sess"), u = t ? await logStub(env).me(t) : null;
          if (!canLock(u)) return new Response("Not found", { status: 404 });
          return new Response(EXT_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "private, no-store" } });
        }
        case "/api/locks": {
          const t = cookie(req, "sb_sess"), stub = logStub(env), u = t ? await stub.me(t) : null;
          if (!canLock(u)) return new Response("Not found", { status: 404 });
          if (req.method === "GET") { if (!ID.test(q("sheet"))) return fail("Bad sheet id"); return json({ locks: await stub.lockList(u.uid, q("sheet")) }); }
          if (req.method === "DELETE") { const id = parseInt(q("id"), 10); if (!(id > 0)) return fail("Bad id"); await stub.lockDel(u.uid, id); return json({ ok: true }); }
          if (req.method !== "POST") return fail("GET, POST or DELETE", 405);
          const b = await req.json(), c = b.cfg || {};
          formUrl(String(b.form || "")); // throws on a bad link
          const l = { sheet: String(b.sheet || ""), form: String(b.form).slice(0, 200), num: String(b.num || "").padStart(3, "0"), name: String(b.name || "").trim().slice(0, 80),
            handle: String(b.handle || "").trim().slice(0, 80), email: String(b.email || "").trim().slice(0, 120), max: Number(b.max) > 0 ? Number(b.max) : null,
            cfg: { itGid: String(c.itGid || ""), btGid: String(c.btGid || ""), btName: String(c.btName || "").slice(0, 100), close: Number(c.close) || 0,
              snipe: Math.max(0, Number(c.snipe) || 0), tz: String(c.tz || "America/Chicago") } };
          if (!ID.test(l.sheet) || !/^\d{3,4}$/.test(l.num) || !/^\d{1,12}$/.test(l.cfg.itGid) || (l.cfg.btGid && !/^\d{1,12}$/.test(l.cfg.btGid))) return fail("Bad lock request");
          if (!l.name || !l.handle) return fail("Add your name + Discord handle first");
          if (!l.cfg.close) return fail("Close time unknown: set it under ⚙ Auction first");
          try { new Intl.DateTimeFormat("en-US", { timeZone: l.cfg.tz }); } catch { return fail("Bad time zone"); }
          await stub.lockSet(u.uid, u.username, l);
          return json({ ok: true });
        }
        case "/api/meta": {
          const sheet = q("sheet");
          if (!ID.test(sheet)) return fail("Bad sheet id");
          return json(await cached("meta:" + sheet, 300, () => sheetMeta(sheet)));
        }
        case "/api/csv": {
          const sheet = q("sheet"), gid = q("gid"), name = q("name");
          if (ID.test(sheet) && name && name.length < 100) {
            const text = await cached(`csvn:${sheet}:${name}`, 8, async () => {
              const r = await gfetch(`https://docs.google.com/spreadsheets/d/${sheet}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(name)}`);
              if (!r.ok) throw new Error(`No tab named "${name}"`);
              return r.text();
            });
            return new Response(text, { headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" } });
          }
          if (!ID.test(sheet) || !/^\d{1,12}$/.test(gid)) return fail("Bad sheet/gid");
          const text = await cached(`csv:${sheet}:${gid}`, 8, () => sheetCsv(sheet, gid));
          return new Response(text, { headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" } });
        }
        case "/api/form":
          return json(await cached("form:" + q("form"), 60, () => loadForm(q("form"))));
        case "/api/photos":
          return json(await cached("photos3:" + q("album"), 900, () => albumPhotos(q("album"))));
        case "/api/bid": {
          if (req.method !== "POST") return fail("POST only", 405);
          const body = await req.json();
          const rec = { ts: Date.now(), sheet: String(body.sheet || "").slice(0, 80), form: String(body.form || "").slice(0, 200),
            name: String(body.name || "").slice(0, 80), handle: String(body.handle || "").slice(0, 80), num: String(body.num || "").slice(0, 8),
            option: "", amount: Number(body.amount) || 0, ok: false, error: null,
            country: (req.cf && req.cf.country) || "", city: (req.cf && req.cf.city) || "", ua: (req.headers.get("user-agent") || "").slice(0, 200) };
          const sess = cookie(req, "sb_sess");
          if (sess) { const u = await logStub(env).me(sess); if (u) rec.discord = u.username; }
          try {
            const res = await submitBid(body);
            rec.ok = true; rec.option = res.option;
            ctx.waitUntil(logStub(env).add(rec));
            return json(res);
          } catch (e) {
            rec.error = String(e.message || e).slice(0, 300);
            ctx.waitUntil(logStub(env).add(rec));
            throw e;
          }
        }
        case "/api/epa": {
          const data = await cached("epa:v2", 3600, async () => {
            const stub = logStub(env), Y = new Date().getFullYear();
            for (const y of [Y, Y - 1]) {
              try {
                const t = await epaTable(y);
                if (Object.keys(t).length > 100) { const d = { year: y, source: "Statbotics (live)", at: Date.now(), epa: t }; await stub.setEpa(d); return d; }
              } catch {}
            }
            const last = await stub.getEpa();
            if (last) return { ...last, source: "Statbotics (saved " + new Date(last.at).toISOString().slice(0, 10) + ")" };
            return { ...EPA_SNAPSHOT, source: "Statbotics snapshot" };
          });
          return json(data, 200, 3600);
        }
        case "/trends":
          return new Response(TRENDS_PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
        case "/admin":
          return new Response(ADMIN_PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-robots-tag": "noindex" } });
        case "/api/admin/bids": {
          if (!keyOk(env, req.headers.get("x-admin-key"))) return fail("Wrong admin key", 401);
          if (req.method === "POST") { // restore/import log rows (admin only), e.g. when moving to a new Worker
            const rows = ((await req.json()).bids || []).filter((r) => r && r.ts);
            return json({ imported: await logStub(env).importRows(rows) });
          }
          if (req.method === "DELETE") { const id = parseInt(q("id"), 10); if (!(id > 0)) return fail("Bad id"); await logStub(env).remove(id); return json({ ok: true }); }
          return json({ bids: await logStub(env).list(5000) });
        }
        case "/api/admin/users": {
          if (!keyOk(env, req.headers.get("x-admin-key"))) return fail("Wrong admin key", 401);
          return json({ users: await logStub(env).users() });
        }
        default:
          return new Response("Not found", { status: 404 });
      }
    } catch (e) {
      return fail(e.message || String(e), 502);
    }
  },
};

// superbid.vortex1.dev — Cloudflare Worker: serves the UI and proxies the public
// Google Sheet / Google Form / Google Photos album the UI needs (browsers can't
// reach those directly because of CORS).
import { DurableObject } from "cloudflare:workers";
import PAGE from "./index.html";
import ADMIN_PAGE from "./admin.html";
import TRENDS_PAGE from "./trends.html";
import LABELS_TXT from "./labels.txt";
import EPA_TXT from "./epa.txt";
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
  async getEpa() { return (await this.ctx.storage.get("epa")) || null; }
  async setEpa(d) { await this.ctx.storage.put("epa", d); }
}
const logStub = (env) => env.LOG.get(env.LOG.idFromName("main"));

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
          return new Response(JSON.stringify({ discord: discordOn(env), user }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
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

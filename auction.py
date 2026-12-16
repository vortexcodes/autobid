#!/usr/bin/env python3
"""
FRC Auction Desk - local bidding UI for the Alex118 auction.
Run:  python3 auction.py      then open http://localhost:8118
No installs needed (Python 3 stdlib only).
"""
import csv, io, json, re, sys, time, urllib.parse, urllib.request, webbrowser, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SHEET_ID = "13hZdUaeWB10jVF0LVG0GtfWD18DEoNh9TR4v1B4gj_E"
ITEMS_TAB = "Round 1 [ACTIVE]"
BIDS_TAB = "Bids"
FORM_ID = "1FAIpQLSfAbQOuR48K1qwKQIu4ULyfk8wvlfButkONdvLCGhscWu4gag"
PORT = 8118
UA = {"User-Agent": "Mozilla/5.0 (auction-desk)"}

def http_get(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=20) as r:
        return r.read().decode("utf-8", "replace")

def sheet_csv(tab):
    url = (f"https://docs.google.com/spreadsheets/d/{SHEET_ID}/gviz/tq?tqx=out:csv&sheet="
           + urllib.parse.quote(tab) + f"&_={int(time.time())}")
    return list(csv.reader(io.StringIO(http_get(url))))

def money(s):
    m = re.search(r"[\d.]+", (s or "").replace(",", ""))
    return float(m.group()) if m else 0.0

def get_state():
    items = []
    for r in sheet_csv(ITEMS_TAB):
        r = (r + [""] * 10)[:10]
        num = r[1].strip()
        if not re.fullmatch(r"\d{1,4}", num):
            continue  # skip header / notes rows
        items.append(dict(num=num.zfill(3), team=r[2].strip(), name=r[3].strip(), type=r[4].strip(),
                          size=r[5].strip(), notes=r[6].strip(), bid=money(r[7]), bidRaw=r[7].strip(),
                          holder=r[8].strip()))
    bids = []
    for r in sheet_csv(BIDS_TAB):
        r = (r + [""] * 6)[:6]
        m = re.match(r"\s*(\d{1,4})", r[4])
        if not r[0].strip() or not m:
            continue
        bids.append(dict(ts=r[0].strip(), name=r[1].strip(), handle=r[2].strip(),
                         num=m.group(1).zfill(3), amount=money(r[5])))
    return dict(items=items, bids=bids, fetched=time.time())

# ---------- Google Form parsing ----------
FORM = {}

def load_form():
    html = http_get(f"https://docs.google.com/forms/d/e/{FORM_ID}/viewform")
    m = re.search(r"FB_PUBLIC_LOAD_DATA_\s*=\s*(.*?);\s*</script>", html, re.S)
    if not m:
        raise RuntimeError("Could not find form data (form closed or needs sign-in?)")
    data = json.loads(m.group(1))
    qs = []
    for q in data[1][1] or []:
        if len(q) < 5 or not q[4]:
            continue
        sub = q[4][0]
        opts = [o[0] for o in (sub[1] or [])] if len(sub) > 1 and sub[1] else []
        qs.append(dict(title=q[1] or "", type=q[3], entry=sub[0], options=opts))
    fbzx = re.search(r'name="fbzx" value="([^"]+)"', html)
    def find(pred):
        for q in qs:
            if pred(q["title"].lower(), q):
                return q
    agree = find(lambda t, q: "binding" in t or "understand" in t or "agree" in t)
    fmap = dict(
        name=find(lambda t, q: "name" in t and "discord" not in t and "team" not in t),
        handle=find(lambda t, q: "discord" in t),
        agree=agree,
        item=find(lambda t, q: q is not agree and ("bid on" in t or ("item" in t and q["options"]))),
        amount=find(lambda t, q: q is not agree and "bid" in t and "bid on" not in t and not q["options"]),
    )
    FORM.clear()
    FORM.update(questions=qs, map=fmap, fbzx=fbzx.group(1) if fbzx else None,
                needsEmail=bool(re.search(r'name="emailAddress"', html)), loaded=time.time())
    return FORM

def submit_bid(name, handle, num, amount, email=None):
    if not FORM:
        load_form()
    fm = FORM["map"]
    missing = [k for k, v in fm.items() if not v]
    if missing:
        raise RuntimeError(f"Form fields not recognized: {missing}. Check /api/form")
    num = str(num).zfill(3)
    opt = next((o for o in fm["item"]["options"] if re.match(rf"\s*0*{int(num)}\b", o)), None)
    if not opt:
        load_form()  # options may have changed; retry once
        fm = FORM["map"]
        opt = next((o for o in fm["item"]["options"] if re.match(rf"\s*0*{int(num)}\b", o)), None)
    if not opt:
        raise RuntimeError(f"Item {num} not found in the form dropdown")
    agree_val = (fm["agree"]["options"] or ["Yes, I agree"])[0]
    amt = str(int(amount)) if float(amount).is_integer() else str(amount)
    fields = [(f"entry.{fm['name']['entry']}", name), (f"entry.{fm['handle']['entry']}", handle),
              (f"entry.{fm['agree']['entry']}", agree_val), (f"entry.{fm['item']['entry']}", opt),
              (f"entry.{fm['amount']['entry']}", amt), ("fvv", "1"), ("pageHistory", "0")]
    if FORM.get("fbzx"):
        fields.append(("fbzx", FORM["fbzx"]))
    if email:
        fields.append(("emailAddress", email))
    body = urllib.parse.urlencode(fields).encode()
    req = urllib.request.Request(f"https://docs.google.com/forms/d/e/{FORM_ID}/formResponse",
                                 data=body, headers={**UA, "Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            html = r.read().decode("utf-8", "replace")
            code = r.status
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Google rejected the submission (HTTP {e.code})")
    ok = code == 200 and ("freebirdFormviewerViewResponseConfirmationMessage" in html
                          or "response has been recorded" in html.lower()
                          or "FB_PUBLIC_LOAD_DATA_" not in html)
    if not ok:
        raise RuntimeError("Google returned the form again (submission likely not accepted)")
    return dict(ok=True, option=opt, amount=amt)

# ---------- HTTP server ----------
class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def send(self, code, obj, ctype="application/json"):
        b = obj.encode() if isinstance(obj, str) else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(b)
    def do_GET(self):
        try:
            if self.path == "/":
                return self.send(200, PAGE, "text/html; charset=utf-8")
            if self.path.startswith("/api/state"):
                return self.send(200, get_state())
            if self.path.startswith("/api/form"):
                return self.send(200, load_form())
            self.send(404, {"error": "not found"})
        except Exception as e:
            self.send(500, {"error": str(e)})
    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", 0))
            d = json.loads(self.rfile.read(n) or b"{}")
            if self.path == "/api/bid":
                return self.send(200, submit_bid(d["name"], d["handle"], d["num"], d["amount"], d.get("email")))
            self.send(404, {"error": "not found"})
        except Exception as e:
            self.send(400, {"error": str(e)})

PAGE = r"""<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Auction Desk</title><style>
:root{--bg:#0e1116;--p:#161b22;--p2:#1f2630;--b:#2b3340;--t:#e6edf3;--m:#8b949e;--g:#3fb950;--r:#f85149;--y:#d29922;--a:#58a6ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--t);font:14px/1.4 system-ui,-apple-system,Segoe UI,sans-serif}
header{position:sticky;top:0;z-index:5;background:var(--p);border-bottom:1px solid var(--b);padding:12px 16px;display:flex;gap:20px;align-items:center;flex-wrap:wrap}
h1{font-size:16px;margin:0}.clock{font:700 28px ui-monospace,monospace}.sub{color:var(--m);font-size:12px}
.stat{background:var(--p2);border:1px solid var(--b);border-radius:8px;padding:6px 12px}.stat b{font-size:18px;display:block}
.bar{display:flex;gap:8px;padding:12px 16px;flex-wrap:wrap;align-items:center}
input,select,button{background:var(--p2);color:var(--t);border:1px solid var(--b);border-radius:6px;padding:7px 9px;font:inherit}
button{cursor:pointer}button:hover{border-color:var(--a)}button.go{background:#238636;border-color:#2ea043;font-weight:600}
button.on{background:var(--a);color:#000}
table{width:100%;border-collapse:collapse}th,td{padding:7px 8px;border-bottom:1px solid var(--b);text-align:left;vertical-align:middle}
th{background:var(--p);color:var(--m);font-weight:500;font-size:12px;cursor:pointer;user-select:none;z-index:2}
tr.win{background:rgba(63,185,80,.09)}tr.lost{background:rgba(248,81,73,.10)}tr:hover{background:var(--p2)}
.pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:12px;font-weight:600}
.pw{background:var(--g);color:#000}.pl{background:var(--r);color:#000}.pe{background:var(--y);color:#000}
.num{font-family:ui-monospace,monospace;color:var(--m)}.amt{font-weight:700;font-size:15px}
.bidbox{display:flex;gap:4px}.bidbox input{width:70px}.star{background:none;border:0;font-size:18px;color:var(--m);padding:0 4px}.star.on{color:var(--y)}
.hist{font-size:12px;color:var(--m)}.hist div{padding:1px 0}
#toast{position:fixed;bottom:16px;right:16px;max-width:420px;padding:12px 16px;border-radius:8px;display:none;z-index:9;font-weight:600}
dialog{background:var(--p);color:var(--t);border:1px solid var(--b);border-radius:10px;max-width:520px}
.err{color:var(--r)}.wrap{overflow-x:auto}small{color:var(--m)}
</style></head><body>
<header id="hdr">
 <div><h1>Auction Desk</h1><div class="sub" id="upd">loading…</div></div>
 <div><div class="clock" id="clock">--:--:--</div><div class="sub" id="clocksub">until 6:00 PM CT close</div></div>
 <div class="stat"><small>Winning</small><b id="sWin">0</b></div>
 <div class="stat"><small>Outbid</small><b id="sLost" style="color:var(--r)">0</b></div>
 <div class="stat"><small>Committed</small><b id="sCost">$0</b></div>
 <div style="margin-left:auto;display:flex;gap:6px;align-items:center">
  <input id="me_name" placeholder="Your name" style="width:120px">
  <input id="me_handle" placeholder="Discord handle" style="width:130px">
  <button onclick="showForm()">Form check</button>
 </div>
</header>
<div class="bar">
 <input id="q" placeholder="Search team / name / type / #" style="width:260px">
 <button data-f="all" class="on">All</button><button data-f="mine">My bids</button><button data-f="lost">Outbid</button><button data-f="watch">Watching ★</button><button data-f="hot">Bid in last hour</button>
 <select id="size"><option value="">Any size</option></select>
 <label class="sub"><input type="checkbox" id="snd" checked> sound on outbid</label>
 <span class="sub" id="cnt"></span>
</div>
<div class="wrap"><table><thead><tr>
 <th></th><th data-s="num">#</th><th data-s="team">Team</th><th data-s="type">Item</th><th data-s="size">Size</th><th data-s="bid">Current</th><th data-s="holder">Held by</th><th data-s="last">Last bid</th><th data-s="end">Closes in</th><th>Me</th><th>Bid</th>
</tr></thead><tbody id="tb"></tbody></table></div>
<div id="toast"></div>
<dialog id="dlg"></dialog>
<script>
const CLOSE = Date.parse("2026-11-22T18:00:00-06:00"), SNIPE = 3600e3;
let S = {items:[],bids:[]}, filt="all", sortK="num", sortD=1, open=new Set(), prevLost=new Set(), first=true;
const LS = {get(k,d){try{return JSON.parse(localStorage.getItem(k))??d}catch(e){return d}}, set(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}};
let watch = new Set(LS.get("watch",[]));
const $ = id=>document.getElementById(id);
$("me_name").value = LS.get("name",""); $("me_handle").value = LS.get("handle","Vortex1");
["me_name","me_handle"].forEach(id=>$(id).oninput=e=>{LS.set(id.slice(3),e.target.value);render()});
const norm = s=>(s||"").toLowerCase().replace(/^@/,"").replace(/[^a-z0-9]/g,"");
const isMe = s=>{const h=norm($("me_handle").value), n=norm($("me_name").value); const x=norm(s); return !!x && ((h&&x===h)||(n&&x===n));};
// sheet timestamps are America/Chicago (CST in late Nov = UTC-6)
function parseTs(s){const m=s.match(/(\d+)\/(\d+)\/(\d+)\s+(\d+):(\d+):(\d+)/); if(!m)return 0;
 const p=n=>String(n).padStart(2,"0"); return Date.parse(`${m[3]}-${p(m[1])}-${p(m[2])}T${p(m[4])}:${m[5]}:${m[6]}-06:00`);}
const fmt = ms=>{if(ms<=0)return "CLOSED"; const s=Math.floor(ms/1000),h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60; return (h?h+":":"")+String(m).padStart(h?2:1,"0")+":"+String(x).padStart(2,"0");};
const ago = t=>{const s=(Date.now()-t)/1000; return s<60?Math.floor(s)+"s ago":s<3600?Math.floor(s/60)+"m ago":s<86400?Math.floor(s/3600)+"h ago":Math.floor(s/86400)+"d ago";};
function enrich(){
 const by={}; S.bids.forEach(b=>{b.t=parseTs(b.ts);(by[b.num]=by[b.num]||[]).push(b)});
 S.items.forEach(it=>{
  const h=(by[it.num]||[]).sort((a,b)=>b.t-a.t); it.hist=h; it.last=h[0]?.t||0;
  // anti-snipe: a bid placed after 6pm CT keeps the item open 1h past that bid
  it.end = it.last>=CLOSE ? it.last+SNIPE : CLOSE;
  it.mineBid = h.some(b=>isMe(b.handle)||isMe(b.name));
  it.myMax = Math.max(0,...h.filter(b=>isMe(b.handle)||isMe(b.name)).map(b=>b.amount));
  it.win = isMe(it.holder); it.lost = it.mineBid && !it.win;
 });
}
function render(){
 enrich();
 const q=$("q").value.toLowerCase(), sz=$("size").value, now=Date.now();
 let rows=S.items.filter(it=>{
  if(q && !`${it.num} ${it.team} ${it.name} ${it.type} ${it.notes} ${it.holder}`.toLowerCase().includes(q))return false;
  if(sz && it.size!==sz)return false;
  if(filt==="mine")return it.mineBid||it.win; if(filt==="lost")return it.lost; if(filt==="watch")return watch.has(it.num);
  if(filt==="hot")return now-it.last<3600e3; return true;});
 rows.sort((a,b)=>{let x=a[sortK],y=b[sortK]; if(typeof x==="string"){x=x.toLowerCase();y=y.toLowerCase()} return (x>y?1:x<y?-1:0)*sortD;});
 $("cnt").textContent=`${rows.length} of ${S.items.length} items`;
 const win=S.items.filter(i=>i.win), lost=S.items.filter(i=>i.lost);
 $("sWin").textContent=win.length; $("sLost").textContent=lost.length; $("sCost").textContent="$"+win.reduce((s,i)=>s+i.bid,0);
 const lostNow=new Set(lost.map(i=>i.num)); if(!first){const nw=[...lostNow].filter(n=>!prevLost.has(n)); if(nw.length){toast("Outbid on #"+nw.join(", #"),"var(--r)"); if($("snd").checked)beep();}} prevLost=lostNow; first=false;
 const ae=document.activeElement, keep=ae&&ae.dataset.n?{n:ae.dataset.n,v:ae.value}:null;
 $("tb").innerHTML=rows.map(it=>{
  const me=it.win?'<span class="pill pw">WINNING</span>':it.lost?`<span class="pill pl">OUTBID</span><br><small>your max $${it.myMax}</small>`:"";
  const hist=open.has(it.num)?`<tr><td></td><td colspan="10" class="hist">${it.hist.length?it.hist.map(b=>`<div>${b.ts} — <b>$${b.amount}</b> ${esc(b.handle||b.name)}</div>`).join(""):"no bids logged"}</td></tr>`:"";
  return `<tr class="${it.win?"win":it.lost?"lost":""}">
   <td><button class="star ${watch.has(it.num)?"on":""}" onclick="tw('${it.num}')">★</button></td>
   <td class="num">${it.num}</td><td><b>${esc(it.team)}</b><br><small>${esc(it.name)}</small></td>
   <td>${esc(it.type)}${it.notes?`<br><small>${esc(it.notes)}</small>`:""}</td><td>${esc(it.size)}</td>
   <td class="amt">${esc(it.bidRaw)}</td><td>${esc(it.holder)}</td>
   <td><a href="#" onclick="th('${it.num}');return false" style="color:var(--a)">${it.last?ago(it.last):"—"}</a> <small>(${it.hist.length})</small></td>
   <td class="end" data-end="${it.end}">${it.end>CLOSE?'<span class="pill pe">EXT</span> ':""}<span>${fmt(it.end-now)}</span></td>
   <td>${me}</td>
   <td><div class="bidbox"><input type="number" min="1" step="1" data-n="${it.num}" placeholder="${it.bid+1}" onkeydown="if(event.key==='Enter')bid('${it.num}')">
    <button onclick="qb('${it.num}',1)">+1</button><button onclick="qb('${it.num}',5)">+5</button><button class="go" onclick="bid('${it.num}')">Bid</button></div></td></tr>${hist}`;}).join("");
 if(keep){const el=document.querySelector(`input[data-n="${keep.n}"]`); if(el){el.value=keep.v;el.focus()}}
}
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
function tw(n){watch.has(n)?watch.delete(n):watch.add(n);LS.set("watch",[...watch]);render()}
function th(n){open.has(n)?open.delete(n):open.add(n);render()}
function qb(n,d){const it=S.items.find(i=>i.num===n); document.querySelector(`input[data-n="${n}"]`).value=it.bid+d;}
async function bid(n){
 const it=S.items.find(i=>i.num===n), el=document.querySelector(`input[data-n="${n}"]`); const amt=Number(el.value||it.bid+1);
 const name=$("me_name").value.trim(), handle=$("me_handle").value.trim();
 if(!name||!handle)return toast("Fill in your name + Discord handle (top right) first","var(--y)");
 if(!(amt>0))return toast("Enter a bid amount","var(--y)");
 const warn = amt<=it.bid ? `\n\n⚠ $${amt} is NOT higher than the current $${it.bid}.` : "";
 if(!confirm(`BINDING BID\n\n#${it.num} ${it.team} ${it.name} ${it.type} (${it.size})\nAmount: $${amt}\nAs: ${name} / ${handle}${warn}\n\nSubmit?`))return;
 toast("Submitting #"+n+"…","var(--a)");
 try{const r=await fetch("/api/bid",{method:"POST",body:JSON.stringify({name,handle,num:n,amount:amt})}); const j=await r.json();
  if(!r.ok)throw new Error(j.error); el.value=""; watch.add(n); LS.set("watch",[...watch]);
  toast(`✓ Bid $${j.amount} sent on "${j.option}". Sheet may take ~a minute to update.`,"var(--g)"); setTimeout(load,4000); setTimeout(load,15000);
 }catch(e){toast("✗ "+e.message,"var(--r)")}
}
function toast(m,c){const t=$("toast");t.textContent=m;t.style.background=c;t.style.color="#000";t.style.display="block";clearTimeout(t._h);t._h=setTimeout(()=>t.style.display="none",6000)}
function beep(){try{const a=new AudioContext(),o=a.createOscillator();o.frequency.value=880;o.connect(a.destination);o.start();o.stop(a.currentTime+.25)}catch(e){}}
async function showForm(){const d=$("dlg"); d.innerHTML="Loading form…"; d.showModal();
 try{const r=await fetch("/api/form"),j=await r.json(); if(!r.ok)throw new Error(j.error);
  d.innerHTML=`<h3>Form field mapping</h3>${Object.entries(j.map).map(([k,v])=>`<div><b>${k}</b> → ${v?`entry.${v.entry} “${esc(v.title)}”${v.options.length?` <small>(${v.options.length} options)</small>`:""}`:'<span class="err">NOT FOUND</span>'}</div>`).join("")}
  ${j.needsEmail?'<p class="err">Form collects email — submissions may need it.</p>':""}<p><small>All five should be mapped before bidding.</small></p><button onclick="dlg.close()">Close</button>`;
 }catch(e){d.innerHTML=`<p class="err">${esc(e.message)}</p><button onclick="dlg.close()">Close</button>`}}
async function load(){try{const r=await fetch("/api/state"),j=await r.json(); if(!r.ok)throw new Error(j.error); S=j;
  const sizes=[...new Set(S.items.map(i=>i.size))].sort(), sel=$("size"), cur=sel.value; sel.innerHTML='<option value="">Any size</option>'+sizes.map(s=>`<option ${s===cur?"selected":""}>${esc(s)}</option>`).join("");
  $("upd").textContent="updated "+new Date().toLocaleTimeString(); render();}catch(e){$("upd").innerHTML=`<span class="err">refresh failed: ${esc(e.message)}</span>`}}
function tick(){const now=Date.now(); const latest=Math.max(CLOSE,...S.items.map(i=>i.end||0));
 const main = now<CLOSE?CLOSE-now:latest-now; $("clock").textContent=fmt(main);
 $("clocksub").textContent = now<CLOSE?"until 6:00 PM CT close": main>0?"anti-snipe: last item closes in":"auction over";
 $("clock").style.color = main<3600e3&&main>0?"var(--r)":"";
 document.querySelectorAll("td.end").forEach(td=>{td.lastElementChild.textContent=fmt(+td.dataset.end-now)});
 document.documentElement.style.setProperty("--hh",$("hdr").offsetHeight+"px");}
document.querySelectorAll("[data-f]").forEach(b=>b.onclick=()=>{filt=b.dataset.f;document.querySelectorAll("[data-f]").forEach(x=>x.classList.toggle("on",x===b));render()});
document.querySelectorAll("th[data-s]").forEach(th=>th.onclick=()=>{const k=th.dataset.s; sortD=sortK===k?-sortD:1; sortK=k; render()});
$("q").oninput=render; $("size").onchange=render;
load(); setInterval(load,15000); setInterval(tick,1000); tick();
</script></body></html>"""

if __name__ == "__main__":
    try:
        load_form()
        print("Form fields:", {k: (v and v["entry"]) for k, v in FORM["map"].items()})
    except Exception as e:
        print("Warning: couldn't load form yet:", e)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    url = f"http://localhost:{PORT}"
    print("Auction Desk running at", url, "(Ctrl+C to stop)")
    threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    srv.serve_forever()

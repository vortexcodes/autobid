// Lock-on add-on. The Worker serves this only to accounts in LOCK_USERS (worker.js); everyone else gets a 404.
(() => {
let LOCKS = {};
const st = document.createElement("style");
st.textContent = `.lockb{position:absolute;top:4px;right:44px;background:rgba(0,0,0,.55);border:0;color:#fff;font-size:15px;line-height:1;padding:6px 8px;border-radius:8px;filter:grayscale(1);opacity:.75}.lockb.on{filter:none;opacity:1;background:var(--a)}
.lockrow{font-size:12px;border:1px solid var(--a);border-radius:7px;padding:5px 8px;background:color-mix(in srgb,var(--a) 10%,transparent);display:flex;justify-content:space-between;gap:6px;align-items:center}.lockrow.off{border-color:var(--b);background:none;color:var(--m)}`;
document.head.appendChild(st);
const fb = document.createElement("button"); fb.dataset.f = "locked"; fb.textContent = "🔒 Locked";
fb.onclick = () => { filt = "locked"; document.querySelectorAll("[data-f]").forEach((x) => x.classList.toggle("on", x === fb)); render(); };
const w = document.querySelector('[data-f="watch"]'); w.after(fb); w.after(document.createTextNode(" "));

async function loadLocks() {
  try { const d = await api("/api/locks?sheet=" + C.s); LOCKS = {}; for (const l of d.locks) LOCKS[l.num] = l; } catch (e) { console.warn("locks", e); }
}
function openLock(n) {
  const it = ITEMS.find((i) => i.num === n), l = LOCKS[n];
  if (!ME.name || !ME.handle) { openMe(); return toast("Add your name + Discord handle first", "var(--y)"); }
  if (!C.f) { openSetup(); return toast("Link the auction's Google Form first", "var(--y)"); }
  if (!CLOSE) { openSetup(); return toast("Set the close time first", "var(--y)"); }
  $("dlg").innerHTML = `<h3>🔒 Lock on #${it.num}</h3><div><b>${esc(it.team)} ${esc(it.name)}</b> <span class="small">${esc([it.type, it.size].filter(Boolean).join(" · "))}</span></div>
    <p>When you're not the high bidder, SuperBid bids <b>$1 over the current high bid</b> for you at a <b>random moment between 10:00 and 5:00 left</b> on the item, as ${esc(ME.name)} / ${esc(ME.handle)}.
    It does it again each time you're outbid. It runs on the server, so you can close this tab.</p>
    <label>Max bid (optional; it won't go above this)</label><input id="lkMax" type="number" min="1" step="1" inputmode="decimal" placeholder="no limit" value="${l && l.max ? l.max : ""}">
    <p class="small">Now ${it.bid ? fmtMoney(it.bid) : "no bids"}. Every auto-bid is binding, same as a normal bid.</p>
    <div class="dbtns">${l ? `<button onclick="LOCK.unlock('${n}')">Unlock</button>` : ""}<button onclick="dlg.close()">Cancel</button><button class="pri" onclick="LOCK.lockOn('${n}')">${l ? "Update lock" : "Lock on"}</button></div>`;
  $("dlg").showModal();
}
async function lockOn(n) {
  const max = Number($("lkMax").value) || 0, it = ITEMS.find((i) => i.num === n);
  if (max && max <= it.bid) return toast(`Max must be above the current ${fmtMoney(it.bid)}`, "var(--y)");
  $("dlg").close();
  try {
    const r = await fetch("/api/locks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sheet: C.s, form: C.f, num: n,
      name: ME.name, handle: ME.handle, email: ME.email, max, cfg: { itGid: TABS.it.gid, btGid: TABS.bt ? TABS.bt.gid : "", btName: BIDNAME || "", close: CLOSE, snipe: SNIPE, tz: C.tz } }) });
    const j = await r.json(); if (!r.ok) throw new Error(j.error);
    watch.add(n); LS.set(WKEY, [...watch]);
    toast(`🔒 Locked on #${n}${max ? " up to " + fmtMoney(max) : ""}`, "var(--a)");
    await loadLocks(); render(); setTimeout(async () => { await loadLocks(); render(); }, 4000);
  } catch (e) { toast("✗ " + e.message, "var(--r)", 10000); }
}
async function unlock(n) {
  const l = LOCKS[n]; if ($("dlg").open) $("dlg").close(); if (!l) return;
  try { const r = await fetch("/api/locks?id=" + l.id, { method: "DELETE" }); if (!r.ok) throw new Error((await r.json()).error);
    delete LOCKS[n]; toast(`Unlocked #${n}`, "var(--a)"); render(); } catch (e) { toast("✗ " + e.message, "var(--r)"); }
}
window.LOCK = { openLock, lockOn, unlock };
HOOKS.data = loadLocks;
HOOKS.filter = (f, it) => f !== "locked" || !!LOCKS[it.num];
HOOKS.top = (it) => `<button class="lockb ${LOCKS[it.num] && LOCKS[it.num].active ? "on" : ""}" onclick="event.stopPropagation();LOCK.openLock('${it.num}')" title="Lock on">🔒</button>`;
HOOKS.body = (it) => { const l = LOCKS[it.num]; if (!l) return "";
  return `<div class="lockrow ${l.active ? "" : "off"}"><span>🔒 ${esc(l.status || "")}${l.max ? ` <span class="small">· max ${fmtMoney(l.max)}</span>` : ""}</span>
    <button class="linkish" onclick="LOCK.unlock('${it.num}')">${l.active ? "unlock" : "remove"}</button></div>`; };
})();

// SuperBid service worker (served at /sw.js). Shows outbid alerts the Worker pushes, and handles their
// "Bid $X" buttons without opening the site. On Android those buttons are ordinary notification actions,
// so a paired watch (Garmin, Wear OS, ...) shows them too and can press them.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

function show(d) {
  const max = (self.Notification && Notification.maxActions) || 2;
  return self.registration.showNotification(d.title || "SuperBid", {
    body: d.body || "",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: d,
    actions: (d.actions || []).slice(0, max).map((a) => ({ action: a.action, title: a.title })),
    vibrate: [200, 100, 200],
    timestamp: Date.now(),
  });
}

self.addEventListener("push", (e) => {
  let d;
  try { d = e.data.json(); } catch { d = { title: "SuperBid", body: e.data ? e.data.text() : "" }; }
  e.waitUntil(show(d));
});

self.addEventListener("notificationclick", (e) => {
  const n = e.notification, d = n.data || {};
  n.close();
  const a = (d.actions || []).find((x) => x.action === e.action);
  e.waitUntil(a ? bid(d, a) : openSite(d.url || "/"));
});

async function bid(d, a) {
  let note = null;
  try {
    const r = await fetch("/api/push/bid", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: d.id, key: d.key, num: d.num, amount: a.amount, test: !!d.test }),
    });
    note = (await r.json()).note;
  } catch {}
  // The server answers with the next notification: a confirmation, or a fresh alert if the price moved.
  await show(note || { title: `✗ Bid not placed on #${d.num}`, body: "Couldn't reach SuperBid. Check your phone's connection.", tag: d.tag, url: d.url });
}

async function openSite(url) {
  const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const w = wins.find((c) => new URL(c.url).origin === self.location.origin);
  if (w) return w.focus();
  return self.clients.openWindow(url);
}

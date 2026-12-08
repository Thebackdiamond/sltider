// Offline shell: the app's own files, network first, the last copy when offline.
// Live data (the API) is never cached: stale departures would look current.
const CACHE = "sl-shell-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // /_/backend is the API, /_vercel the analytics
  if (e.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/_")) return;
  // every page address (?stop=…) is the same app: keep one copy of it
  const key = e.request.mode === "navigate" ? "/" : e.request;
  e.respondWith(
    fetch(e.request)
      .then(async (res) => {
        if (res.ok) {
          // a fresh page starts a fresh cache: files of older deploys (new hashes) are dropped, not kept forever.
          // Emptied before the page is handed over, so the files it loads next are not wiped after being saved.
          if (key === "/") await caches.delete(CACHE);
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(key, copy));
        }
        return res;
      })
      .catch(() => caches.match(key).then((hit) => hit || Response.error())),
  );
});

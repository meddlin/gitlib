// Gitlib's service worker (registered by src/lib/use-service-worker.ts in production builds).
//
// Kept small on purpose. Gitlib's data lives on its server and changes there, so pages and server calls always go
// to the network; a stale project status is worse than none. The worker only:
//  - keeps the build's fingerprinted files (/assets/*), which never change, so the app opens faster;
//  - shows offline.html when a page can't be loaded at all (the server is down, or the phone is away from it).
// Bump VERSION when this file or the files in SHELL_FILES change, so installed copies drop their old caches.

const VERSION = "v1";
const SHELL = `gitlib-shell-${VERSION}`;
const ASSETS = `gitlib-assets-${VERSION}`;
const SHELL_FILES = ["/offline.html", "/favicon.svg", "/icons/icon-192.png"];
/** Each build brings new fingerprinted files; past this many the oldest go, so old builds don't pile up. */
const MAX_ASSETS = 300;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("gitlib-") && key !== SHELL && key !== ASSETS)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    // Network only: a page that loads is always current. The offline page stands in only when none loads.
    event.respondWith(fetch(request).catch(() => offlinePage()));
    return;
  }
  if (url.pathname.startsWith("/assets/")) event.respondWith(cacheFirst(request));
  // Everything else, server functions and /api/ included, goes to the network untouched.
});

async function offlinePage() {
  const cached = await caches.match("/offline.html", { cacheName: SHELL });
  return cached ?? new Response("Gitlib can't reach its server.", { status: 503, headers: { "content-type": "text/plain" } });
}

async function cacheFirst(request) {
  const cache = await caches.open(ASSETS);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    await cache.put(request, response.clone());
    void trim(cache);
  }
  return response;
}

async function trim(cache) {
  const keys = await cache.keys(); // oldest first
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(key);
}

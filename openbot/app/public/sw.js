/*
 * Loy service worker: offline shell only.
 *
 * Cache policy is an ALLOWLIST, never a denylist of things we remembered to exclude:
 *   - Navigations (the static app shell) are network-first, with the last good shell
 *     and then /offline.html as the offline fallback.
 *   - Hashed build assets under /assets/ are cache-first (their URL is their version).
 *   - Icons, the manifest and the offline page are stale-while-revalidate.
 *   - EVERYTHING else is not intercepted at all: no respondWith, so the browser goes
 *     straight to the network. That covers /api/* (including /api/auth/*), every
 *     non-GET, every cross-origin request, and anything carrying credentials.
 *     API and auth responses therefore cannot enter Cache Storage through this worker.
 *
 * A response is additionally refused entry to the cache when it is not a plain 200,
 * when it sets a cookie, or when the server marked it no-store/private. The shell
 * itself is the same static HTML for everyone; no user data is rendered into it.
 *
 * Updates: bump VERSION when this file's logic changes. A new worker waits instead of
 * taking over mid-session; the page offers the update (see index.html, which posts
 * SKIP_WAITING via window.loyApplyUpdate) and reloads once on controllerchange.
 * Navigations are network-first either way, so a waiting worker never serves a stale
 * shell while online.
 */
const VERSION = "loy-shell-v1";
const SHELL_CACHE = VERSION;
const SHELL_URL = "/";
const OFFLINE_URL = "/offline.html";
const PRECACHE = [
  OFFLINE_URL,
  "/manifest.webmanifest",
  "/icons/loy-192.png",
  "/icons/loy-512.png",
  "/icons/loy-maskable-512.png",
  "/icons/loy-180.png",
];
const SENSITIVE_PARAMS = ["token", "code", "password", "secret", "session", "auth"];

function isSensitive(url) {
  return SENSITIVE_PARAMS.some((name) => url.searchParams.has(name));
}

/* Paths that must never be intercepted, whatever else they look like. */
function isNeverIntercepted(url, request) {
  return (
    url.origin !== self.location.origin ||
    url.pathname === "/api" ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/auth/") ||
    url.pathname.startsWith("/.well-known/") ||
    isSensitive(url) ||
    request.headers.has("authorization") ||
    request.headers.has("range")
  );
}

function isCacheableResponse(response) {
  if (!response || response.status !== 200 || response.type !== "basic") return false;
  if (response.headers.has("set-cookie")) return false;
  const control = (response.headers.get("cache-control") || "").toLowerCase();
  return !control.includes("no-store") && !control.includes("private");
}

function isStaticAsset(url) {
  return (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === OFFLINE_URL ||
    url.pathname === "/favicon.ico"
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // One by one, not addAll: behind an access gate a precache fetch can be
      // redirected to a sign-in page, and one bad entry must not fail the install
      // or, worse, cache that sign-in page as the shell.
      for (const path of [...PRECACHE, SHELL_URL]) {
        try {
          const response = await fetch(path, { credentials: "same-origin" });
          const finalUrl = new URL(response.url);
          if (
            isCacheableResponse(response) &&
            finalUrl.origin === self.location.origin &&
            finalUrl.pathname === path
          ) {
            await cache.put(path, response);
          }
        } catch {
          // Offline at install time: the shell fills in on the first navigation.
        }
      }
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names.filter((name) => name !== SHELL_CACHE).map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (isNeverIntercepted(url, request)) return;

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        try {
          const response = await fetch(request);
          const finalUrl = new URL(response.url);
          const isShell =
            isCacheableResponse(response) &&
            finalUrl.origin === self.location.origin &&
            (response.headers.get("content-type") || "").includes("text/html");
          if (isShell) await cache.put(SHELL_URL, response.clone());
          return response;
        } catch {
          return (
            (await cache.match(SHELL_URL)) ||
            (await cache.match(OFFLINE_URL)) ||
            Response.error()
          );
        }
      })(),
    );
    return;
  }

  if (!isStaticAsset(url)) return;

  const hashed = url.pathname.startsWith("/assets/");
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(request);
      if (cached && hashed) return cached;
      const network = fetch(request)
        .then(async (response) => {
          if (isCacheableResponse(response)) {
            await cache.put(request, response.clone());
          }
          return response;
        })
        .catch(() => cached || Response.error());
      // Hashed assets with no cache entry wait for the network; icons and the
      // manifest serve stale and refresh behind the scenes.
      return cached || network;
    })(),
  );
});

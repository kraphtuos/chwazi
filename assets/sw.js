// Offline-first cache, tuned for instant start-up.
//
// Every launch is served straight from the cache, with no network round trip
// before the app can draw. The network is only consulted in the background:
// each launch checks for a new build and, if there is one, downloads it
// completely and swaps it in for the NEXT launch. Updates are rare, so a
// one-launch delay is a fair price for never waiting on a slow connection.
//
// (History: v1 was cache-first with no update path, so an installed PWA was
// stuck on its install-time build forever. v3 went network-first, which fixed
// updates but made every launch wait on the network — and on a weak signal,
// where requests crawl rather than fail, the cache was never used at all.)
//
// Bump CACHE only when the cache layout itself changes; new builds are picked
// up without it.
const CACHE = 'chwazi-v4';

// The app is a single page: every navigation is answered with this shell.
const SHELL = new URL('./', self.registration.scope).href;

// Trunk content-hashes the JS glue and the WASM (chwazi-<hash>.js,
// chwazi-<hash>_bg.wasm). A hashed URL's content never changes, so a cached
// copy is always correct and never needs revalidating.
const HASHED = /-[0-9a-f]{8,}(_bg)?\.(js|wasm)$/;
const HASHED_REF = /[\w.-]+-[0-9a-f]{8,}(?:_bg)?\.(?:js|wasm)/g;

// Look-ups go by URL alone. GitHub Pages sends `Vary: Accept-Encoding`, and
// the page's preload requests carry different headers from the worker's own
// fetches, so honouring Vary could turn a hit into a miss.
const MATCH = { ignoreVary: true };

// Unhashed static files, cached at install so the installed app has its icons
// and manifest offline. Served from cache and refreshed in the background.
const STATIC = [
    'manifest.json',
    'icon.svg',
    'icon-maskable.svg',
    'icon-192.png',
    'icon-512.png',
    'icon-maskable-512.png',
    'apple-touch-icon.png',
];

// The hashed files a page references, as absolute URLs.
function hashedRefs(html) {
    return [...new Set(html.match(HASHED_REF) || [])].map((f) => new URL(f, SHELL).href);
}

// A good network response, or a throw. A redirected response is re-wrapped: a
// browser refuses to answer a navigation with one served from the cache.
async function get(url, cache) {
    const res = await fetch(url, { cache });
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    if (!res.redirected) return res;
    return new Response(await res.blob(), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
    });
}

// Check the network for a new build and, if there is one, cache it for the
// next launch. The shell is swapped in only after every file it references is
// cached, so a launch can never meet a page whose WASM is missing; if anything
// fails part-way, the old build stays in place and the next launch retries.
async function update() {
    const cache = await caches.open(CACHE);
    // 'no-cache' revalidates with the server instead of trusting the HTTP
    // cache's copy (GitHub Pages allows 10 minutes); unchanged, that is a
    // cheap 304.
    const res = await get(SHELL, 'no-cache');
    const html = await res.clone().text();
    const old = await cache.match(SHELL);
    const oldHtml = old ? await old.text() : '';
    if (oldHtml === html) return;

    const refs = hashedRefs(html);
    await Promise.all(refs.map(async (url) => {
        if (!(await cache.match(url, MATCH))) await cache.put(url, await get(url));
    }));
    await cache.put(SHELL, res);

    // Drop hashed files from older builds, or they would pile up with every
    // deploy. The build being replaced is kept for one more round: the page
    // that launched this update may still be loading its WASM, and that file
    // is likely already gone from the server.
    const keep = new Set([...refs, ...hashedRefs(oldHtml)]);
    const reqs = await cache.keys();
    await Promise.all(reqs
        .filter((r) => HASHED.test(new URL(r.url).pathname) && !keep.has(r.url))
        .map((r) => cache.delete(r)));
}

self.addEventListener('install', (e) => {
    self.skipWaiting();
    e.waitUntil((async () => {
        // A new worker must hold a complete build before it may take over:
        // activating deletes every other cache, including the old worker's,
        // so taking over without one would leave nothing to launch from, and
        // on a bad connection every launch would hang on a black screen. If
        // this throws, the install fails, the old worker stays in charge with
        // its cache, and the browser tries again on a later launch.
        await update();
        const cache = await caches.open(CACHE);
        if (!(await cache.match(SHELL, MATCH))) throw new Error('no cached shell');
        await Promise.all(STATIC.map((p) => cache.add(p).catch(() => { })));
    })());
});

self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
        ).then(() => self.clients.claim())
    );
});

// Every `respondWith` / `waitUntil` call happens right here, synchronously,
// so the event's lifetime never depends on a response still being pending.
// Each response promise also falls back to the network on any cache error: a
// rejected launch response is a blank screen.
self.addEventListener('fetch', (e) => {
    const req = e.request;
    if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
    if (req.mode === 'navigate') {
        e.respondWith(launch(req));
        e.waitUntil(update().catch(() => { }));
    } else if (HASHED.test(new URL(req.url).pathname)) {
        e.respondWith(immutable(req));
    } else {
        // Started now so `waitUntil` can cover the refresh even after the
        // cached copy has been sent.
        const net = refresh(req);
        e.waitUntil(net.catch(() => { }));
        e.respondWith(cachedOr(req, net));
    }
});

// A launch: the cached shell at once, while `update` checks for a new build in
// the background. Only with nothing cached yet (first visit, or storage was
// cleared) does it wait on the network. Any cache error falls through to the
// network too: a launch must never fail because of the cache.
async function launch(req) {
    try {
        const hit = await (await caches.open(CACHE)).match(SHELL, MATCH);
        if (hit) return hit;
    } catch { }
    // No saved copy: the network is the only source. If it fails or stalls,
    // say so with a way to retry, rather than leaving an endless black screen.
    const stalled = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), LAUNCH_TIMEOUT));
    try {
        return await Promise.race([fetch(req), stalled]);
    } catch {
        return noCopyPage();
    }
}

// How long a launch with nothing cached waits on the network before showing
// the retry page. The page itself is only ~9 KB, so this is generous.
const LAUNCH_TIMEOUT = 10000;

function noCopyPage() {
    return new Response(`<!DOCTYPE html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Chwazi</title>
<body style="margin:0;height:100vh;display:grid;place-items:center;background:#000;color:#fff;font:17px system-ui,sans-serif;text-align:center">
<div>Chwazi couldn't load: no connection,<br>and no saved copy yet.<br><br>
<button onclick="location.reload()" style="font:inherit;padding:10px 24px;border-radius:999px;border:0">Retry</button></div>`,
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// A hashed file never changes, so a cached copy is final.
async function immutable(req) {
    try {
        const hit = await (await caches.open(CACHE)).match(req, MATCH);
        if (hit) return hit;
    } catch { }
    const res = await fetch(req);
    if (res.ok) {
        await caches.open(CACHE).then((c) => c.put(req, res.clone())).catch(() => { });
    }
    return res;
}

// An unhashed file (manifest, icons): fetched and re-cached for next time.
async function refresh(req) {
    const res = await fetch(req);
    if (res.ok) await (await caches.open(CACHE)).put(req, res.clone());
    return res;
}

// The cached copy if there is one, otherwise the network response.
async function cachedOr(req, net) {
    try {
        const hit = await (await caches.open(CACHE)).match(req, MATCH);
        if (hit) return hit;
    } catch { }
    return net;
}

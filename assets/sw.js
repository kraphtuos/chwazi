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
        // Best effort: if the network is down, the SW still installs, and the
        // first controlled launch fills the cache instead.
        await update().catch(() => { });
        const cache = await caches.open(CACHE);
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

self.addEventListener('fetch', (e) => {
    const req = e.request;
    if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
    if (req.mode === 'navigate') {
        e.respondWith(launch(e));
    } else {
        e.respondWith(asset(e, HASHED.test(new URL(req.url).pathname)));
    }
});

// A launch: the cached shell at once, with the update check in the background.
// Only with nothing cached yet (first visit, or storage was cleared) does it
// wait on the network.
async function launch(e) {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(SHELL, MATCH);
    // Registered while the response is still pending, as waitUntil requires.
    e.waitUntil(update().catch(() => { }));
    if (hit) return hit;
    try {
        return await fetch(e.request);
    } catch {
        return Response.error();
    }
}

// Any other file, from the cache when there. A hashed file is immutable, so a
// hit is final; an unhashed one (manifest, icons) is refreshed in the
// background for next time.
async function asset(e, immutable) {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(e.request, MATCH);
    if (hit && immutable) return hit;
    const net = fetch(e.request).then(async (res) => {
        if (res.ok) await cache.put(e.request, res.clone());
        return res;
    });
    // Keep the worker alive for the refresh even after the cached copy is sent.
    e.waitUntil(net.catch(() => { }));
    if (hit) return hit;
    return net.catch(() => Response.error());
}

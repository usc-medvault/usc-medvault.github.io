const CACHE_NAME = 'usc-medvault-v45';

const APP_SHELL_URLS = [
  './',
  './index.html',
  './privacy.html',
  './terms.html',
  './manifest.json',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './quizzes/index.json'
];

function cleanSameOriginKey(url) {
  return url.origin + url.pathname;
}

async function precacheQuizzes(cache) {
  try {
    const indexRes = await fetch('./quizzes/index.json', { cache: 'no-cache' });
    if (!indexRes.ok) return;
    await cache.put(new URL('./quizzes/index.json', self.location.href).href, indexRes.clone());
    const catalog = await indexRes.json();
    if (!Array.isArray(catalog)) return;

    await Promise.allSettled(
      catalog.map(async (item) => {
        if (!item || !item.file) return;
        const quizUrl = new URL(`./quizzes/${item.file}`, self.location.href).href;
        const res = await fetch(quizUrl);
        if (!res.ok) return;
        await cache.put(quizUrl, res.clone());
        // Best-effort cache any relative images referenced inside the quiz
        try {
          const data = await res.json();
          const imgUrls = new Set();
          (data.questions || []).forEach(q => {
            if (q && typeof q.image === 'string' && !/^[a-zA-Z]+:/.test(q.image)) {
              imgUrls.add(new URL(`./${q.image.replace(/^\.\//, '')}`, self.location.href).href);
            }
            if (q && typeof q.explanationImage === 'string' && !/^[a-zA-Z]+:/.test(q.explanationImage)) {
              imgUrls.add(new URL(`./${q.explanationImage.replace(/^\.\//, '')}`, self.location.href).href);
            }
          });
          await Promise.allSettled([...imgUrls].map(u => cache.add(u)));
        } catch {}
      })
    );
  } catch {}
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(APP_SHELL_URLS.map(u => cache.add(u)));
      await precacheQuizzes(cache);
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  const isSameOrigin = url.origin === self.location.origin;

  // Network-first for HTML & quiz JSONs so online students always get fresh lectures,
  // while cache keys strip ?v= / ?t= query strings so offline fallback always hits.
  if (isSameOrigin && (event.request.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('.html') || url.pathname.endsWith('.json'))) {
    const cacheKey = url.pathname.endsWith('/')
      ? new URL('./index.html', self.location.href).href
      : cleanSameOriginKey(url);

    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(cacheKey, copy)).catch(() => {});
          }
          return res;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_NAME);
          const cached = await cache.match(cacheKey) || await cache.match(event.request, { ignoreSearch: true });
          if (cached) return cached;
          if (event.request.mode === 'navigate') {
            return cache.match(new URL('./index.html', self.location.href).href);
          }
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        })
    );
    return;
  }

  // Cache-first with background refresh for icons, images, manifest, and Google Fonts
  if (isSameOrigin || url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    const cacheKey = isSameOrigin ? cleanSameOriginKey(url) : event.request;
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(cacheKey);
        const netPromise = fetch(event.request).then((res) => {
          if (res && (res.ok || res.type === 'opaque')) {
            cache.put(cacheKey, res.clone()).catch(() => {});
          }
          return res;
        }).catch(() => null);

        if (cached) return cached;
        const netRes = await netPromise;
        return netRes || new Response('', { status: 504 });
      })
    );
  }
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : '' };
  }

  const title = typeof payload.title === 'string' && payload.title.trim()
    ? payload.title.trim()
    : 'USC MedVault';
  const body = typeof payload.body === 'string' ? payload.body.trim() : '';
  const rawUrl = typeof payload.url === 'string' && payload.url.trim() ? payload.url.trim() : './';
  let targetUrl = './';
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (parsed.origin === self.location.origin) {
      targetUrl = parsed.href;
    }
  } catch {}

  const tag = typeof payload.tag === 'string' && payload.tag.trim()
    ? payload.tag.trim()
    : `medvault-${Date.now()}`;

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      dir: 'auto',
      icon: './icons/icon-192.png?v=30',
      badge: './icons/icon-192.png?v=30',
      tag,
      renotify: false,
      data: { url: targetUrl }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || './';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          client.focus();
          if (targetUrl && 'navigate' in client && targetUrl !== client.url) {
            return client.navigate(targetUrl).catch(() => client);
          }
          return client;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});

const CACHE_NAME = 'usc-medvault-v70';

const APP_SHELL_URLS = [
  './',
  './index.html',
  './privacy.html',
  './terms.html',
  './manifest.json',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/badge-96.png',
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
    const cacheKey = isSameOrigin
      ? (url.pathname.includes('/images/nameplates/') ? (url.origin + url.pathname + url.search) : cleanSameOriginKey(url))
      : event.request;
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

const PUSH_API_BASE = 'https://usc-medvault.cloud.run';
const TRUSTED_EXTERNAL_PUSH_HOSTS = new Set([
  'meet.google.com',
  'zoom.us',
  'teams.microsoft.com',
  'teams.live.com',
  't.me',
  'telegram.me',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'discord.gg',
  'discord.com',
  'chat.whatsapp.com',
  'drive.google.com',
  'docs.google.com',
  'forms.gle'
]);

function isTrustedExternalPushHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  return TRUSTED_EXTERNAL_PUSH_HOSTS.has(host) || host.endsWith('.zoom.us');
}

function resolveNotificationUrl(rawUrl) {
  const fallback = new URL('./', self.location.origin).href;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fallback;
  try {
    const parsed = new URL(rawUrl.trim(), self.location.origin);
    if (parsed.origin === self.location.origin) {
      return parsed.href;
    }
    if (parsed.protocol === 'https:' && isTrustedExternalPushHost(parsed.hostname)) {
      return parsed.href;
    }
  } catch {}
  return fallback;
}

function base64UrlToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const out = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
  return out;
}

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
  const targetUrl = resolveNotificationUrl(payload.url);
  const category = typeof payload.category === 'string' && payload.category.trim()
    ? payload.category.trim()
    : 'announcements';
  const tag = typeof payload.tag === 'string' && payload.tag.trim()
    ? payload.tag.trim()
    : `medvault-${Date.now()}`;

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, {
        body,
        dir: 'auto',
        icon: './icons/icon-192.png?v=30',
        badge: './icons/badge-96.png?v=70',
        vibrate: [120, 60, 120],
        tag,
        renotify: Boolean(payload.renotify),
        data: { url: targetUrl, category }
      });
      try {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clients) {
          let clientUrl;
          try { clientUrl = new URL(client.url); } catch { continue; }
          if (clientUrl.origin === self.location.origin && typeof client.postMessage === 'function') {
            client.postMessage({ type: 'MEDVAULT_PUSH_RECEIVED', category });
          }
        }
      } catch {}
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = resolveNotificationUrl(event.notification.data && event.notification.data.url);

  event.waitUntil(
    (async () => {
      const parsed = new URL(targetUrl, self.location.origin);
      if (parsed.origin !== self.location.origin) {
        if (self.clients.openWindow) {
          return self.clients.openWindow(parsed.href);
        }
        return undefined;
      }

      const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windowClients) {
        let clientUrl;
        try {
          clientUrl = new URL(client.url);
        } catch {
          continue;
        }
        if (clientUrl.origin === self.location.origin && 'focus' in client) {
          await client.focus();
          if (parsed.pathname === clientUrl.pathname && typeof client.postMessage === 'function') {
            client.postMessage({ type: 'MEDVAULT_NAVIGATE', hash: parsed.hash || '#home' });
            return client;
          }
          if ('navigate' in client && parsed.href !== client.url) {
            return client.navigate(parsed.href).catch(() => client);
          }
          return client;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(parsed.href);
      }
      return undefined;
    })()
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        let applicationServerKey = event.oldSubscription && event.oldSubscription.options
          ? event.oldSubscription.options.applicationServerKey
          : null;

        if (!applicationServerKey) {
          const keyRes = await fetch(`${PUSH_API_BASE}/api/push/public-key`, { cache: 'no-cache' });
          const keyData = await keyRes.json().catch(() => ({}));
          if (!keyRes.ok || !keyData.enabled || !keyData.publicKey) return;
          applicationServerKey = base64UrlToUint8Array(keyData.publicKey);
        }

        const newSub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey
        });

        await fetch(`${PUSH_API_BASE}/api/push/subscribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subscription: newSub.toJSON ? newSub.toJSON() : newSub,
            oldEndpoint: (event.oldSubscription && event.oldSubscription.endpoint) || '',
            keepExistingPrefs: true
          })
        });
      } catch {}
    })()
  );
});

const SW_VERSION = '2026-08-02T20:30:00+05:00';
const APP_SHELL_CACHE = 'hubit-app-shell-v2026-08-02-20-30';
const APP_ASSET_CACHE = 'hubit-app-assets-v2026-08-02-20-30';
const CHAT_MEDIA_CACHE = 'hubit-chat-media-v2026-04-17-1';
const PUSH_RUNTIME_CACHE = 'itinvent-push-runtime-v1';
const PUSH_PENDING_SYNC_URL = `${self.location.origin}/__push/pending-sync`;
const APP_BADGE_COUNT_URL = `${self.location.origin}/__badge/count`;
const MAX_APP_BADGE_VALUE = 999;
const SHELL_ENTRY_URL = '/index.html';
const STATIC_ASSET_DESTINATIONS = new Set(['style', 'script', 'font', 'image', 'manifest', 'worker']);
const CHAT_MEDIA_VARIANTS = new Set(['thumb', 'preview', 'poster']);
const CHAT_MEDIA_CACHE_LIMIT = 120;
let privateMediaGeneration = 0;
const privateMediaSessions = new Map();
const APP_SHELL_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/apple-touch-icon.png',
  '/pwa-192.png',
  '/pwa-512.png',
  '/pwa-512-maskable.png',
  '/hubit-badge.svg',
  '/hubit-screenshot-wide.svg',
  '/hubit-screenshot-narrow.svg',
];

function extractBuildAssetUrls(html) {
  const text = String(html || '');
  const urls = new Set();
  const assetPattern = /\b(?:src|href)=["']([^"']*\/assets\/[^"']+\.(?:js|css)(?:\?[^"']*)?)["']/gi;
  let match = assetPattern.exec(text);
  while (match) {
    try {
      const url = new URL(match[1], self.location.origin);
      if (isSameOrigin(url) && url.pathname.startsWith('/assets/')) {
        urls.add(`${url.pathname}${url.search}`);
      }
    } catch {
      // Ignore malformed asset references in old shell versions.
    }
    match = assetPattern.exec(text);
  }
  return [...urls];
}

const CHAT_PUSH_DEDUPE_MS = 60_000;
const recentChatPushMessageIds = new Map();
const inFlightChatPushMessageIds = new Set();
const chatBackgroundNotificationQueue = [];
let chatBackgroundNotificationDrainPromise = null;
let runtimeActiveChatConversation = {
  conversationId: '',
  visible: false,
  updatedAt: 0,
};

function enqueueChatBackgroundNotification(title, options, diagnosticContext = {}) {
  let resolveDelivery;
  let rejectDelivery;
  const deliveryPromise = new Promise((resolve, reject) => {
    resolveDelivery = resolve;
    rejectDelivery = reject;
  });
  chatBackgroundNotificationQueue.push({
    title,
    options,
    diagnosticContext,
    resolveDelivery,
    rejectDelivery,
  });
  if (!chatBackgroundNotificationDrainPromise) {
    chatBackgroundNotificationDrainPromise = drainChatBackgroundNotificationQueue()
      .finally(() => {
        chatBackgroundNotificationDrainPromise = null;
      });
  }
  return deliveryPromise;
}

function buildMinimalNotificationOptions(options = {}) {
  return {
    body: String(options?.body || '').trim(),
    tag: String(options?.tag || '').trim() || 'system',
    icon: String(options?.icon || '/pwa-192.png').trim() || '/pwa-192.png',
    data: options?.data && typeof options.data === 'object' ? options.data : {},
  };
}

async function showNotificationWithFallback(title, options) {
  try {
    await self.registration.showNotification(title, options);
    return { fallback_used: false, initial_error: '' };
  } catch (initialError) {
    await self.registration.showNotification(title, buildMinimalNotificationOptions(options));
    return {
      fallback_used: true,
      initial_error: String(initialError || 'advanced_notification_options_failed'),
    };
  }
}

async function drainChatBackgroundNotificationQueue() {
  while (chatBackgroundNotificationQueue.length > 0) {
    const nextItem = chatBackgroundNotificationQueue.shift();
    if (!nextItem) continue;
    const {
      title,
      options,
      diagnosticContext,
      resolveDelivery,
      rejectDelivery,
    } = nextItem;
    const tag = String(options?.tag || '').trim();
    try {
      const displayResult = await showNotificationWithFallback(title, options);
      await reportPushDiagnostic('sw_show_notification_success', {
        channel: 'chat',
        tag,
        route: String(options?.data?.route || diagnosticContext?.route || '/').trim() || '/',
        delivery_mode: 'background',
        queue_remaining: chatBackgroundNotificationQueue.length,
        require_interaction: options?.requireInteraction === true,
        vibrate_count: Array.isArray(options?.vibrate) ? options.vibrate.length : 0,
        actions_count: Array.isArray(options?.actions) ? options.actions.length : 0,
        ...displayResult,
        ...diagnosticContext,
      });
      resolveDelivery?.(displayResult);
    } catch (error) {
      await reportPushDiagnostic('sw_show_notification_failed', {
        channel: 'chat',
        tag,
        route: String(options?.data?.route || diagnosticContext?.route || '/').trim() || '/',
        error: String(error || 'show_notification_failed'),
        delivery_mode: 'background',
        ...diagnosticContext,
      });
      rejectDelivery?.(error);
    }
  }
}

function buildChatNotificationTag(messageId) {
  const normalizedMessageId = String(messageId || '').trim();
  if (!normalizedMessageId) return 'chat:unknown';
  return `chat:msg:${normalizedMessageId}`;
}

const CHAT_CONVERSATION_NOTIFICATION_TAG_PREFIX = 'chat:conv:';

// "One notification per chat": a chat push with conversation_id shares a
// per-conversation tag, so the newest message replaces the previous one and
// alerts again (renotify). Without conversation_id the legacy per-message tag
// is kept. Duplicate suppression stays per message via data.message_id.
function buildChatConversationNotificationTag(conversationId) {
  const normalizedConversationId = String(conversationId || '').trim();
  if (!normalizedConversationId) return '';
  return `${CHAT_CONVERSATION_NOTIFICATION_TAG_PREFIX}${normalizedConversationId}`;
}

function resolveChatPushNotificationTag(conversationId, messageId) {
  return buildChatConversationNotificationTag(conversationId) || buildChatNotificationTag(messageId);
}

function matchesChatNotificationConversationId(notification, conversationId) {
  const normalizedConversationId = String(conversationId || '').trim();
  if (!normalizedConversationId || !notification) return false;
  const dataConversationId = String(notification?.data?.conversation_id || '').trim();
  const itemTag = String(notification?.tag || '').trim();
  return dataConversationId === normalizedConversationId
    || itemTag === buildChatConversationNotificationTag(normalizedConversationId);
}

async function closeChatConversationNotifications(conversationId) {
  const normalizedConversationId = String(conversationId || '').trim();
  if (!normalizedConversationId || typeof self.registration?.getNotifications !== 'function') return 0;
  let notifications = [];
  try {
    notifications = await self.registration.getNotifications();
  } catch {
    return 0;
  }
  let closedCount = 0;
  (Array.isArray(notifications) ? notifications : []).forEach((item) => {
    if (!matchesChatNotificationConversationId(item, normalizedConversationId)) return;
    try {
      item.close?.();
      closedCount += 1;
    } catch {
      // Closing a notification is best-effort.
    }
  });
  return closedCount;
}

function isTrustedClientMessage(event) {
  const origin = String(event?.origin || '').trim();
  if (origin && origin !== self.location.origin) return false;
  const sourceUrl = String(event?.source?.url || '').trim();
  if (!sourceUrl) return true;
  try {
    return new URL(sourceUrl, self.location.origin).origin === self.location.origin;
  } catch {
    return false;
  }
}

function matchesChatNotificationMessageId(notification, messageId) {
  const normalizedMessageId = String(messageId || '').trim();
  if (!normalizedMessageId || !notification) return false;
  const dataMessageId = String(notification?.data?.message_id || '').trim();
  const itemTag = String(notification?.tag || '').trim();
  return dataMessageId === normalizedMessageId
    || itemTag === buildChatNotificationTag(normalizedMessageId)
    || itemTag === `chat:${normalizedMessageId}`;
}

async function hasExistingChatNotification(messageId) {
  const normalizedMessageId = String(messageId || '').trim();
  if (!normalizedMessageId || typeof self.registration?.getNotifications !== 'function') return false;
  try {
    const notifications = await self.registration.getNotifications();
    return notifications.some((item) => matchesChatNotificationMessageId(item, normalizedMessageId));
  } catch {
    return false;
  }
}

function beginChatPushDelivery(messageId) {
  const normalizedMessageId = String(messageId || '').trim();
  if (!normalizedMessageId) return true;
  const now = Date.now();
  const previousAt = Number(recentChatPushMessageIds.get(normalizedMessageId) || 0);
  if (previousAt > 0 && (now - previousAt) < CHAT_PUSH_DEDUPE_MS) {
    return false;
  }
  if (inFlightChatPushMessageIds.has(normalizedMessageId)) {
    return false;
  }
  inFlightChatPushMessageIds.add(normalizedMessageId);
  recentChatPushMessageIds.set(normalizedMessageId, now);
  if (recentChatPushMessageIds.size > 200) {
    const staleBefore = now - CHAT_PUSH_DEDUPE_MS;
    recentChatPushMessageIds.forEach((seenAt, key) => {
      if (seenAt < staleBefore) recentChatPushMessageIds.delete(key);
    });
  }
  return true;
}

function endChatPushDelivery(messageId) {
  const normalizedMessageId = String(messageId || '').trim();
  if (!normalizedMessageId) return;
  inFlightChatPushMessageIds.delete(normalizedMessageId);
}

function shouldDeliverChatPush(messageId) {
  return beginChatPushDelivery(messageId);
}

function normalizeRoute(route) {
  const target = String(route || '').trim() || '/';
  return new URL(target, self.location.origin).toString();
}

function toSpaPath(route) {
  try {
    const url = new URL(String(route || '/'), self.location.origin);
    return `${url.pathname}${url.search}${url.hash}` || '/';
  } catch {
    const fallback = String(route || '/').trim();
    return fallback.startsWith('/') ? fallback : '/';
  }
}

function rankWindowClient(client, targetUrl = '') {
  let score = 0;
  if (client?.focused) score += 4;
  if (String(client?.visibilityState || '') === 'visible') score += 2;
  try {
    const href = new URL(String(client?.url || ''), self.location.origin).href;
    if (targetUrl && href === targetUrl) score += 1;
  } catch {
    // Ignore malformed client URLs.
  }
  return score;
}

function normalizeNotificationActions(actions, fallbackRoute) {
  if (!Array.isArray(actions)) return [];
  return actions
    .map((item) => {
      const action = String(item?.action || '').trim();
      const title = String(item?.title || '').trim();
      if (!action || !title) return null;
      return {
        action,
        title,
        route: normalizeRoute(item?.route || fallbackRoute || '/'),
      };
    })
    .filter(Boolean)
    .slice(0, 2);
}

function normalizeVibratePattern(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => Number(item))
    .filter((item) => Number.isFinite(item) && item >= 0 && item <= 10000)
    .slice(0, 8);
}

function normalizeAppBadgeValue(value) {
  const normalized = Math.trunc(Number(value || 0));
  if (!Number.isFinite(normalized) || normalized <= 0) return 0;
  return Math.min(normalized, MAX_APP_BADGE_VALUE);
}

function resolvePushAppBadgeCount(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(payload, 'app_badge_count')) {
    return normalizeAppBadgeValue(payload.app_badge_count);
  }
  if (payload.data && Object.prototype.hasOwnProperty.call(payload.data, 'app_badge_count')) {
    return normalizeAppBadgeValue(payload.data.app_badge_count);
  }
  return null;
}

async function readCachedAppBadgeCount() {
  try {
    const cache = await caches.open(PUSH_RUNTIME_CACHE);
    const response = await cache.match(APP_BADGE_COUNT_URL);
    if (!response) return 0;
    const payload = await response.json();
    return normalizeAppBadgeValue(payload?.count);
  } catch {
    return 0;
  }
}

async function writeCachedAppBadgeCount(value) {
  const nextValue = normalizeAppBadgeValue(value);
  try {
    const cache = await caches.open(PUSH_RUNTIME_CACHE);
    await cache.put(
      APP_BADGE_COUNT_URL,
      new Response(JSON.stringify({ count: nextValue }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  } catch {
    // Ignore cache write failures; badge API may still succeed.
  }
  return nextValue;
}

async function syncSwAppBadge(value) {
  // WARNING: navigator.setAppBadge/clearAppBadge in the SW scope is a FATAL
  // mojo call (process kill, uncatchable) in environments that expose the API
  // without a BadgeService binder — e.g. chrome-headless-shell. There is no
  // safe feature probe; the page-side relay (appBadge.js) therefore skips this
  // under navigator.webdriver. Real Chrome binds the interface correctly.
  const nextValue = await writeCachedAppBadgeCount(value);
  try {
    if (nextValue > 0 && typeof navigator.setAppBadge === 'function') {
      await navigator.setAppBadge(nextValue);
      return true;
    }
    if (nextValue === 0 && typeof navigator.clearAppBadge === 'function') {
      await navigator.clearAppBadge();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function applyPushAppBadge(payload) {
  const explicitCount = resolvePushAppBadgeCount(payload);
  if (explicitCount !== null) {
    await syncSwAppBadge(explicitCount);
    return;
  }
  const cachedCount = await readCachedAppBadgeCount();
  await syncSwAppBadge(cachedCount + 1);
}

function urlBase64ToUint8Array(base64String) {
  const normalized = String(base64String || '').trim();
  if (!normalized) return null;
  const padded = `${normalized}${'='.repeat((4 - (normalized.length % 4 || 4)) % 4)}`
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const rawData = atob(padded);
  return Uint8Array.from([...rawData].map((char) => char.charCodeAt(0)));
}

function arrayBufferToBase64Url(value) {
  if (!value) return '';
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = '';
  for (let index = 0; index < bytes.byteLength; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function detectBrowserFamily(userAgent = '') {
  const ua = String(userAgent || '').trim();
  if (!ua) return 'unknown';
  if (/YaBrowser/i.test(ua)) return 'yandex';
  if (/Edg\//i.test(ua)) return 'edge';
  if (/OPR\//i.test(ua)) return 'opera';
  if (/CriOS/i.test(ua) || /Chrome\//i.test(ua)) return 'chrome';
  if (/Safari/i.test(ua) && !/Chrome|CriOS|Edg|OPR|YaBrowser/i.test(ua)) return 'safari';
  if (/Firefox|FxiOS/i.test(ua)) return 'firefox';
  return 'other';
}

function serializeSubscription(subscription) {
  const json = subscription?.toJSON?.() || {};
  const p256dh = String(
    json?.keys?.p256dh
    || arrayBufferToBase64Url(subscription?.getKey?.('p256dh'))
    || '',
  ).trim();
  const auth = String(
    json?.keys?.auth
    || arrayBufferToBase64Url(subscription?.getKey?.('auth'))
    || '',
  ).trim();
  return {
    endpoint: String(subscription?.endpoint || '').trim(),
    expiration_time: json?.expirationTime ?? null,
    p256dh_key: p256dh,
    auth_key: auth,
    platform: String(self.navigator?.platform || '').trim() || 'service-worker',
    browser_family: detectBrowserFamily(self.navigator?.userAgent),
    install_mode: null,
  };
}

function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

function isStaticAssetRequest(request, url) {
  if (!isSameOrigin(url)) return false;
  if (url.pathname.startsWith('/api/')) return false;
  if (STATIC_ASSET_DESTINATIONS.has(String(request.destination || '').trim())) return true;
  return url.pathname.startsWith('/assets/');
}

function isChatMediaVariantRequest(request, url) {
  if (request.method !== 'GET') return false;
  if (!isSameOrigin(url)) return false;
  if (request.headers?.has?.('Range')) return false;
  if (!/^\/api\/v1\/chat\/messages\/[^/]+\/attachments\/[^/]+\/file$/.test(url.pathname)) return false;
  if (String(url.searchParams.get('inline') || '').trim() !== '1') return false;
  return CHAT_MEDIA_VARIANTS.has(String(url.searchParams.get('variant') || '').trim());
}

function buildOfflineShellResponse() {
  return new Response(
    `<!doctype html>
<html lang="ru">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>HUB-IT</title>
    <style>
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        background: linear-gradient(135deg, #0f1722, #163a63);
        color: #f8fafc;
        font: 16px/1.5 "Segoe UI", Arial, sans-serif;
      }
      .card {
        box-sizing: border-box;
        width: min(92vw, 520px);
        padding: 28px 24px;
        border-radius: 24px;
        background: rgba(15, 23, 34, 0.76);
        border: 1px solid rgba(148, 163, 184, 0.24);
        box-shadow: 0 20px 48px rgba(15, 23, 34, 0.28);
      }
      h1 { margin: 0 0 10px; font-size: 28px; }
      p { margin: 0; color: rgba(226, 232, 240, 0.88); }
      button { margin-top: 20px; padding: 12px 20px; border: 0; border-radius: 12px; font: inherit; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>HUB-IT</h1>
      <p>Нет подключения к HUB-IT. Проверьте сеть и повторите попытку.</p>
      <button onclick="location.reload()">Повторить</button>
    </div>
    <script>
      window.addEventListener('online', () => location.reload(), { once: true });
      // The portal can reconnect without a change in the device's online state.
      async function retryWhenReachable(delay) {
        if (document.visibilityState === 'visible' && navigator.onLine) {
          try {
            const response = await fetch(location.pathname, { method: 'HEAD', cache: 'no-store' });
            if (response.status === 401 || response.status === 403) return;
            if (response.ok) return location.reload();
          } catch { /* Still offline. Manual retry remains available. */ }
        }
        if (delay < 16000) setTimeout(() => retryWhenReachable(delay * 2), delay * 2);
      }
      setTimeout(() => retryWhenReachable(2000), 2000);
    </script>
  </body>
</html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=UTF-8',
        'Cache-Control': 'no-store',
      },
    },
  );
}

async function notifyClients(type, detail = {}) {
  let clients = [];
  try {
    clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  } catch {
    return;
  }
  await Promise.all(clients.map(async (client) => {
    try {
      client.postMessage({ type, detail });
    } catch {
      // Ignore postMessage failures for stale clients.
    }
  }));
}

async function cacheShellAssets() {
  const cache = await caches.open(APP_SHELL_CACHE);
  const shellDocumentUrls = new Set(['/', SHELL_ENTRY_URL]);
  let shellAssetsJob = null;
  await Promise.allSettled(
    APP_SHELL_URLS.map(async (url) => {
      const request = new Request(url, { cache: 'reload' });
      const response = await fetch(request);
      if (!response.ok) {
        throw new Error(`Failed to precache ${url}: ${response.status}`);
      }
      await cache.put(url, response.clone());
      if (shellDocumentUrls.has(url) && !shellAssetsJob) {
        // '/' and '/index.html' are the same document: fetch build assets once.
        shellAssetsJob = cacheBuildAssetsFromShell(response.clone());
      }
    }),
  );
  if (shellAssetsJob) {
    await shellAssetsJob;
  }
}

async function cleanupOldCaches() {
  const validCaches = new Set([APP_SHELL_CACHE, APP_ASSET_CACHE, PUSH_RUNTIME_CACHE]);
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter((key) => ['hubit-app-shell-', 'hubit-app-assets-', 'hubit-chat-media-', 'itinvent-push-runtime-']
        .some((prefix) => key.startsWith(prefix)) && !validCaches.has(key) && !key.startsWith(`${CHAT_MEDIA_CACHE}:`))
      .map((key) => caches.delete(key)),
  );
}

async function cacheShellResponse(response) {
  if (!response?.ok) return;
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/html')) return;
  const cache = await caches.open(APP_SHELL_CACHE);
  await cache.put(SHELL_ENTRY_URL, response.clone());
  await cache.put('/', response.clone());
  await cacheBuildAssetsFromShell(response.clone());
}

function isBuildAssetResponse(response, url) {
  if (!response?.ok) return false;
  const type = (response.headers.get('content-type') || '').split(';', 1)[0].trim();
  return new URL(url, self.location.origin).pathname.toLowerCase().endsWith('.css')
    ? /^text\/css$/i.test(type)
    : /^(?:application|text)\/(?:x-)?(?:java|ecma)script$/i.test(type);
}

async function cacheBuildAssetsFromShell(response) {
  if (!response?.ok) return;
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/html')) return;
  const html = await response.text();
  const assetUrls = extractBuildAssetUrls(html);
  if (!assetUrls.length) return;
  const assetCache = await caches.open(APP_ASSET_CACHE);
  await Promise.allSettled(
    assetUrls.map(async (assetUrl) => {
      const request = new Request(new URL(assetUrl, self.location.origin), { cache: 'reload' });
      if (isBuildAssetResponse(await assetCache.match(request, { ignoreVary: true }), assetUrl)) return;
      const assetResponse = await fetch(request);
      if (isBuildAssetResponse(assetResponse, assetUrl)) {
        await assetCache.put(request, assetResponse.clone());
      }
    }),
  );
}

async function hasShellAssets(response) {
  if (!response?.ok) return false;
  try {
    const urls = extractBuildAssetUrls(await response.clone().text());
    if (!urls.some((url) => new URL(url, self.location.origin).pathname.toLowerCase().endsWith('.js'))) return false;
    const assets = await caches.open(APP_ASSET_CACHE);
    const entries = await Promise.all(urls.map((url) => assets.match(url, { ignoreVary: true })));
    return entries.every((entry, index) => isBuildAssetResponse(entry, urls[index]));
  } catch {
    // An unreadable cached page must still allow the user to retry navigation.
    return false;
  }
}

async function handleNavigationRequest(request, event) {
  const cache = await caches.open(APP_SHELL_CACHE);
  const cachedResponse = async () => (
    await cache.match(request, { ignoreSearch: true })
    || await cache.match(SHELL_ENTRY_URL, { ignoreSearch: true })
    || await cache.match('/', { ignoreSearch: true })
  );
  const networkResponse = await fetch(new Request(request, { cache: 'reload' })).catch(() => null);
  if (networkResponse?.ok) {
    // Let the browser render while the worker refreshes the offline copy.
    event.waitUntil(cacheShellResponse(networkResponse.clone()).catch(() => {}));
    return networkResponse;
  }

  if (networkResponse && ![502, 503, 504].includes(networkResponse.status)) return networkResponse;
  const shell = await cachedResponse();
  if (shell && await hasShellAssets(shell)) return shell;
  return buildOfflineShellResponse();
}

async function handleStaticAssetRequest(request, event) {
  const cache = await caches.open(APP_ASSET_CACHE);
  // Module requests can carry Origin while precache requests omit it. Only
  // public same-origin build files may share that variant, with the exact URL.
  const url = new URL(request.url);
  const buildFile = url.pathname.startsWith('/assets/') && /\.(?:js|css)$/i.test(url.pathname);
  const cachedResponse = await cache.match(request, buildFile ? { ignoreVary: true } : { ignoreSearch: true });
  const networkPromise = fetch(request)
    .then(async (response) => {
      if (buildFile ? isBuildAssetResponse(response, url) : response?.ok) {
        await cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => null);

  if (cachedResponse && (!buildFile || isBuildAssetResponse(cachedResponse, url))) {
    // Держим воркер живым, пока фоновая ревалидация пишет в runtime-кэш.
    event.waitUntil(networkPromise);
    return cachedResponse;
  }

  const networkResponse = await networkPromise;
  return networkResponse || fetch(request);
}

async function trimCacheEntries(cache, limit) {
  const maxEntries = Math.max(1, Number(limit || 0));
  const keys = await cache.keys();
  const overflow = Math.max(0, keys.length - maxEntries);
  await Promise.all(keys.slice(0, overflow).map((key) => cache.delete(key)));
}

async function handleChatMediaVariantRequest(request, event) {
  const session = privateMediaSessions.get(event.clientId);
  // AuthProvider establishes the current (including restored offline) account
  // scope. Bare clients without one must let the server check credentials.
  const fetchAuthorized = () => fetch(new Request(request, { cache: 'no-store' }));
  if (!session?.userKey) return fetchAuthorized();
  const generation = privateMediaGeneration;
  const ownsSession = () => generation === privateMediaGeneration
    && privateMediaSessions.get(event.clientId) === session;
  let cache;
  let cachedResponse;
  try {
    cache = await caches.open(`${CHAT_MEDIA_CACHE}:${encodeURIComponent(session.userKey)}`);
    cachedResponse = await cache.match(request);
  } catch {
    return fetchAuthorized();
  }
  const networkPromise = fetchAuthorized()
    .then(async (response) => {
      if (response?.ok && ownsSession()) {
        await cache.put(request, response.clone());
        await trimCacheEntries(cache, CHAT_MEDIA_CACHE_LIMIT);
      }
      return response;
    })
    .catch(() => null);

  if (cachedResponse && ownsSession()) {
    event.waitUntil(networkPromise);
    return cachedResponse;
  }

  const networkResponse = await networkPromise;
  return networkResponse || fetchAuthorized();
}

async function clearPrivateMediaCaches() {
  const keys = await caches.keys();
  await Promise.all(keys.filter((key) => key.startsWith('hubit-chat-media-')).map((key) => caches.delete(key)));
}

async function collectClientVisibilitySnapshot() {
  let clients = [];
  try {
    clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  } catch {
    clients = [];
  }
  const windowClients = clients.map((client) => ({
    url: String(client?.url || '').trim(),
    visibility_state: String(client?.visibilityState || 'unknown').trim() || 'unknown',
    focused: typeof client?.focused === 'boolean' ? client.focused : null,
  }));
  const visibleCount = windowClients.filter((client) => client.visibility_state === 'visible').length;
  const focusedVisibleCount = windowClients.filter(
    (client) => client.visibility_state === 'visible' && client.focused === true,
  ).length;
  return {
    client_count: windowClients.length,
    visible_client_count: visibleCount,
    focused_visible_client_count: focusedVisibleCount,
    has_visible_client: visibleCount > 0,
    has_focused_visible_client: focusedVisibleCount > 0,
    clients: windowClients,
  };
}

function getConversationIdFromClientUrl(url) {
  try {
    const parsed = new URL(String(url || ''), self.location.origin);
    if (!String(parsed.pathname || '').includes('/chat')) return '';
    return String(parsed.searchParams.get('conversation') || '').trim();
  } catch {
    return '';
  }
}

function hasVisibleClientViewingConversation(clientSnapshot, conversationId) {
  const normalizedConversationId = String(conversationId || '').trim();
  if (!normalizedConversationId) return false;

  // Page-reported active conversation is authoritative on mobile: SPA history may
  // omit ?conversation=, and WindowClient.focused is unreliable on Android PWAs.
  if (
    runtimeActiveChatConversation.visible
    && runtimeActiveChatConversation.conversationId === normalizedConversationId
    && Boolean(clientSnapshot?.has_visible_client)
  ) {
    return true;
  }

  // Fallback: visible client whose URL already points at this conversation.
  // Do not require focused — Android often reports focused=false while the chat is open.
  return (clientSnapshot?.clients || []).some((client) => (
    client?.visibility_state === 'visible'
    && getConversationIdFromClientUrl(client?.url) === normalizedConversationId
  ));
}

async function fetchPushConfig() {
  const response = await fetch('/api/v1/settings/notifications/push-config', {
    method: 'GET',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
    },
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error(`push-config:${response.status}`);
  }
  return response.json();
}

async function upsertPushSubscription(subscription) {
  const payload = serializeSubscription(subscription);
  if (!payload.endpoint || !payload.p256dh_key || !payload.auth_key) {
    throw new Error('push-subscription-incomplete');
  }
  const response = await fetch('/api/v1/settings/notifications/push-subscription', {
    method: 'PUT',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`push-upsert:${response.status}`);
  }
}

async function deletePushSubscription(endpoint) {
  const normalizedEndpoint = String(endpoint || '').trim();
  if (!normalizedEndpoint) return;
  const response = await fetch('/api/v1/settings/notifications/push-subscription', {
    method: 'DELETE',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ endpoint: normalizedEndpoint }),
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`push-delete:${response.status}`);
  }
}

async function savePendingPushSync(payload = {}) {
  try {
    const cache = await caches.open(PUSH_RUNTIME_CACHE);
    await cache.put(
      PUSH_PENDING_SYNC_URL,
      new Response(JSON.stringify(payload), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  } catch {
    // Ignore cache persistence failures.
  }
}

async function readPendingPushSync() {
  try {
    const cache = await caches.open(PUSH_RUNTIME_CACHE);
    const response = await cache.match(PUSH_PENDING_SYNC_URL);
    if (!response) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function clearPendingPushSync() {
  try {
    const cache = await caches.open(PUSH_RUNTIME_CACHE);
    await cache.delete(PUSH_PENDING_SYNC_URL);
  } catch {
    // Ignore cleanup failures.
  }
}

async function reportPushDiagnostic(stage, detail = {}) {
  const normalizedStage = String(stage || '').trim() || 'unknown';
  const normalizedDetail = detail && typeof detail === 'object' ? detail : {};
  try {
    await notifyClients('itinvent:push-diagnostic', {
      stage: normalizedStage,
      detail: normalizedDetail,
      sw_version: SW_VERSION,
      ts: new Date().toISOString(),
    });
  } catch {
    // Diagnostics are best-effort and must never block notification delivery.
  }
  try {
    await fetch('/api/v1/settings/notifications/push-debug', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      cache: 'no-store',
      body: JSON.stringify({
        stage: normalizedStage,
        detail: {
          ...normalizedDetail,
          sw_version: SW_VERSION,
        },
      }),
    });
  } catch {
    // Ignore telemetry failures; diagnostics must not break push delivery.
  }
}

async function flushPendingPushSync() {
  const pending = await readPendingPushSync();
  if (!pending || typeof pending !== 'object') return false;

  const oldEndpoint = String(pending?.old_endpoint || '').trim();
  const subscriptionPayload = pending?.subscription && typeof pending.subscription === 'object'
    ? pending.subscription
    : null;
  if (!subscriptionPayload?.endpoint || !subscriptionPayload?.p256dh_key || !subscriptionPayload?.auth_key) {
    await clearPendingPushSync();
    return false;
  }

  try {
    const restoredSubscription = {
      endpoint: String(subscriptionPayload.endpoint || '').trim(),
      toJSON: () => ({
        endpoint: String(subscriptionPayload.endpoint || '').trim(),
        expirationTime: subscriptionPayload.expiration_time ?? null,
        keys: {
          p256dh: String(subscriptionPayload.p256dh_key || '').trim(),
          auth: String(subscriptionPayload.auth_key || '').trim(),
        },
      }),
    };
    await upsertPushSubscription(restoredSubscription);
    if (oldEndpoint && oldEndpoint !== restoredSubscription.endpoint) {
      try {
        await deletePushSubscription(oldEndpoint);
      } catch {
        // The replacement is registered; stale endpoint cleanup is best-effort.
      }
    }
    await clearPendingPushSync();
    await reportPushDiagnostic('sw_pending_sync_flushed', {
      old_endpoint_present: Boolean(oldEndpoint),
      endpoint: String(subscriptionPayload.endpoint || '').trim(),
      sw_version: SW_VERSION,
    });
    return true;
  } catch (error) {
    await reportPushDiagnostic('sw_pending_sync_flush_failed', {
      error: String(error || 'pending_sync_flush_failed'),
      sw_version: SW_VERSION,
    });
    return false;
  }
}

async function renewPushSubscription(event) {
  const oldSubscription = event?.oldSubscription || null;
  const oldEndpoint = String(oldSubscription?.endpoint || '').trim();
  const oldOptions = oldSubscription?.options || {};

  let applicationServerKey = oldOptions.applicationServerKey || null;
  let userVisibleOnly = oldOptions.userVisibleOnly !== false;

  if (!applicationServerKey) {
    const config = await fetchPushConfig();
    if (!config?.enabled || !config?.vapid_public_key) {
      return;
    }
    applicationServerKey = urlBase64ToUint8Array(config.vapid_public_key);
    userVisibleOnly = true;
  }

  const subscription = await self.registration.pushManager.subscribe({
    userVisibleOnly,
    applicationServerKey,
  });

  const serializedSubscription = serializeSubscription(subscription);
  try {
    await upsertPushSubscription(subscription);
    if (oldEndpoint && oldEndpoint !== String(subscription?.endpoint || '').trim()) {
      try {
        await deletePushSubscription(oldEndpoint);
      } catch {
        // The new endpoint is already safe; stale cleanup can retry server-side.
      }
    }
    await clearPendingPushSync();
    await notifyClients('itinvent:push-subscription-updated', {
      endpoint: String(subscription?.endpoint || '').trim(),
      sw_version: SW_VERSION,
    });
    await reportPushDiagnostic('sw_pushsubscriptionchange_success', {
      old_endpoint_present: Boolean(oldEndpoint),
      new_endpoint_present: Boolean(String(subscription?.endpoint || '').trim()),
      sw_version: SW_VERSION,
    });
  } catch (error) {
    await savePendingPushSync({
      old_endpoint: oldEndpoint,
      subscription: serializedSubscription,
      sw_version: SW_VERSION,
      ts: new Date().toISOString(),
    });
    throw error;
  }
}

async function broadcastRuntimeState(reason = 'snapshot') {
  const shellCache = await caches.open(APP_SHELL_CACHE);
  const shellReady = await hasShellAssets(
    await shellCache.match(SHELL_ENTRY_URL, { ignoreSearch: true })
    || await shellCache.match('/', { ignoreSearch: true }),
  );
  await notifyClients('itinvent:sw-runtime-state', {
    version: SW_VERSION,
    reason: String(reason || 'snapshot').trim() || 'snapshot',
    offline_ready: shellReady,
  });
}

self.addEventListener('install', (event) => {
  // Existing clients keep their worker/assets until they apply the update.
  // A first installation activates normally when no previous worker exists.
  event.waitUntil((async () => {
    try {
      await cacheShellAssets();
    } catch {
      // Precache is best-effort; activation must not be blocked by it.
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    await cleanupOldCaches();
    await self.clients.claim();
    await flushPendingPushSync();
    await broadcastRuntimeState('activated');
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (isChatMediaVariantRequest(request, url)) {
    event.respondWith(handleChatMediaVariantRequest(request, event));
    return;
  }

  if (!isSameOrigin(url) || url.pathname.startsWith('/api/')) return;
  // Document Server owns its HTML and versioned assets; keep them out of HUB's offline caches.
  if (url.pathname === '/onlyoffice' || url.pathname.startsWith('/onlyoffice/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigationRequest(request, event));
    return;
  }

  if (isStaticAssetRequest(request, url)) {
    event.respondWith(handleStaticAssetRequest(request, event));
  }
});

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let payload = {};
    try {
      payload = event.data?.json?.() || {};
    } catch {
      payload = {};
    }

    const title = String(payload?.title || 'Новое уведомление').trim() || 'Новое уведомление';
    const body = String(payload?.body || 'Откройте приложение, чтобы посмотреть подробности.').trim() || 'Откройте приложение, чтобы посмотреть подробности.';
    const data = payload?.data || {};
    const route = normalizeRoute(data?.route || '/');
    const pushChannel = String(payload?.channel || 'system').trim() || 'system';
    const pushConversationId = String(data?.conversation_id || '').trim();
    const pushMessageId = String(data?.message_id || '').trim();
    const tag = String(
      payload?.tag
      || (pushChannel === 'chat' && pushMessageId
        ? resolveChatPushNotificationTag(pushConversationId, pushMessageId)
        : `${pushChannel}:${pushConversationId || pushMessageId || String(data?.notification_id || '').trim()}`)
    ).trim() || 'system';
    if (pushChannel === 'chat' && pushMessageId) {
      if (!shouldDeliverChatPush(pushMessageId)) {
        await reportPushDiagnostic('sw_push_duplicate_suppressed', {
          channel: pushChannel,
          tag,
          message_id: pushMessageId,
          conversation_id: pushConversationId,
          reason: 'recent_memory',
        });
        return;
      }
    }
    let chatPushDeliveryStarted = pushChannel === 'chat' && Boolean(pushMessageId);
    try {
    const clientSnapshot = await collectClientVisibilitySnapshot();
    const isVisibleConversationOpen = (
      pushChannel === 'chat'
      && hasVisibleClientViewingConversation(clientSnapshot, pushConversationId)
    );
    // A focused PWA window must not suppress phone notifications for mail,
    // tasks, or a different chat. WindowClient focus can also remain stale
    // around Android task switching. Only the exact chat being actively read
    // is safe to keep as an in-app-only notification.
    const shouldForwardToVisibleClientOnly = isVisibleConversationOpen;

    const receivedDiagnosticPromise = reportPushDiagnostic('sw_push_received', {
      channel: String(payload?.channel || 'system').trim() || 'system',
      tag,
      route,
      conversation_id: String(data?.conversation_id || '').trim(),
      message_id: String(data?.message_id || '').trim(),
      notification_id: String(data?.notification_id || '').trim(),
      app_badge_count: resolvePushAppBadgeCount(payload),
      delivery_mode: shouldForwardToVisibleClientOnly
        ? (clientSnapshot.has_focused_visible_client ? 'foreground_focused' : 'foreground_visible_conversation')
        : 'background',
      client_count: clientSnapshot.client_count,
      visible_client_count: clientSnapshot.visible_client_count,
      focused_visible_client_count: clientSnapshot.focused_visible_client_count,
      clients: clientSnapshot.clients,
    });

    const badgePromise = pushChannel !== 'chat'
      ? applyPushAppBadge(payload)
      : Promise.resolve();

    if (shouldForwardToVisibleClientOnly) {
      await notifyClients('itinvent:push-foreground-notification', {
        channel: String(payload?.channel || 'system').trim() || 'system',
        title,
        body,
        route,
        tag,
        data,
        actions: normalizeNotificationActions(payload?.actions, route),
      });
      await reportPushDiagnostic('sw_push_forwarded_to_visible_client', {
        channel: String(payload?.channel || 'system').trim() || 'system',
        tag,
        route,
        client_count: clientSnapshot.client_count,
        visible_client_count: clientSnapshot.visible_client_count,
        focused_visible_client_count: clientSnapshot.focused_visible_client_count,
      });
      await Promise.allSettled([receivedDiagnosticPromise, badgePromise]);
      return;
    }

    if (pushChannel === 'chat' && pushMessageId && await hasExistingChatNotification(pushMessageId)) {
      await Promise.allSettled([receivedDiagnosticPromise, badgePromise]);
      await reportPushDiagnostic('sw_push_duplicate_suppressed', {
        channel: pushChannel,
        tag,
        message_id: pushMessageId,
        conversation_id: pushConversationId,
        reason: 'existing_notification',
      });
      return;
    }

    try {
      const notificationActions = normalizeNotificationActions(payload?.actions, route);
      const vibratePattern = normalizeVibratePattern(payload?.vibrate);
      const normalizedTag = pushChannel === 'chat' && pushMessageId
        ? resolveChatPushNotificationTag(pushConversationId, pushMessageId)
        : tag;
      const notificationOptions = {
        body,
        tag: normalizedTag,
        renotify: Boolean(payload?.renotify),
        icon: String(payload?.icon || '/pwa-192.png').trim() || '/pwa-192.png',
        badge: String(payload?.badge || '/hubit-badge.svg').trim() || '/hubit-badge.svg',
        data: {
          route,
          channel: String(payload?.channel || 'system').trim() || 'system',
          conversation_id: String(data?.conversation_id || '').trim(),
          message_id: String(data?.message_id || '').trim(),
          notification_id: String(data?.notification_id || '').trim(),
          actions: notificationActions,
        },
      };
      if (vibratePattern.length) {
        notificationOptions.vibrate = vibratePattern;
      }
      if (pushChannel === 'chat') {
        notificationOptions.requireInteraction = false;
        // A per-conversation tag replaces the previous notification of the
        // chat; renotify makes the replacement alert again. Per-message tags
        // are unique, so renotify stays off for them.
        notificationOptions.renotify = normalizedTag.startsWith(CHAT_CONVERSATION_NOTIFICATION_TAG_PREFIX);
      }
      if (payload?.require_interaction === true && pushChannel !== 'chat') {
        notificationOptions.requireInteraction = true;
      }
      if (typeof payload?.silent === 'boolean') {
        notificationOptions.silent = payload.silent;
      }
      const timestamp = Number(payload?.timestamp);
      if (Number.isFinite(timestamp) && timestamp > 0) {
        notificationOptions.timestamp = timestamp;
      }
      if (notificationActions.length) {
        notificationOptions.actions = notificationActions.map(({ action, title: actionTitle }) => ({
          action,
          title: actionTitle,
        }));
      }

      if (pushChannel === 'chat') {
        await enqueueChatBackgroundNotification(title, notificationOptions, {
          client_count: clientSnapshot.client_count,
          visible_client_count: clientSnapshot.visible_client_count,
          focused_visible_client_count: clientSnapshot.focused_visible_client_count,
          route,
        });
        await Promise.allSettled([receivedDiagnosticPromise, badgePromise]);
        return;
      }

      const displayResult = await showNotificationWithFallback(title, notificationOptions);
      await Promise.allSettled([receivedDiagnosticPromise, badgePromise]);
      await reportPushDiagnostic('sw_show_notification_success', {
        channel: String(payload?.channel || 'system').trim() || 'system',
        tag: normalizedTag,
        route,
        delivery_mode: shouldForwardToVisibleClientOnly ? 'foreground_focused' : 'background',
        client_count: clientSnapshot.client_count,
        visible_client_count: clientSnapshot.visible_client_count,
        focused_visible_client_count: clientSnapshot.focused_visible_client_count,
        require_interaction: payload?.require_interaction === true,
        vibrate_count: vibratePattern.length,
        actions_count: notificationActions.length,
        ...displayResult,
      });
    } catch (error) {
      await Promise.allSettled([receivedDiagnosticPromise, badgePromise]);
      await reportPushDiagnostic('sw_show_notification_failed', {
        channel: String(payload?.channel || 'system').trim() || 'system',
        tag,
        route,
        error: String(error || 'show_notification_failed'),
        delivery_mode: shouldForwardToVisibleClientOnly ? 'foreground_focused' : 'background',
        client_count: clientSnapshot.client_count,
        visible_client_count: clientSnapshot.visible_client_count,
        focused_visible_client_count: clientSnapshot.focused_visible_client_count,
      });
      throw error;
    }
    } catch (error) {
      if (chatPushDeliveryStarted) {
        recentChatPushMessageIds.delete(pushMessageId);
      }
      throw error;
    } finally {
      if (chatPushDeliveryStarted) {
        endChatPushDelivery(pushMessageId);
      }
    }
  })());
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      await reportPushDiagnostic('sw_pushsubscriptionchange_received', {
        old_endpoint_present: Boolean(String(event?.oldSubscription?.endpoint || '').trim()),
      });
      await renewPushSubscription(event);
    } catch (error) {
      await reportPushDiagnostic('sw_pushsubscriptionchange_failed', {
        error: String(error || 'pushsubscriptionchange_failed'),
      });
      await notifyClients('itinvent:push-subscription-refresh-required', {
        error: String(error || 'pushsubscriptionchange_failed'),
      });
    }
  })());
});

self.addEventListener('message', (event) => {
  const messageType = String(event?.data?.type || '').trim();
  if (!messageType) return;

  if (messageType === 'itinvent:private-media-session') {
    if (!isTrustedClientMessage(event) || !event.source?.id) return;
    const clientId = event.source.id;
    const userKey = String(event.data?.user_key || '').trim().slice(0, 160);
    const clear = event.data?.clear === true;
    if (clear) privateMediaGeneration += 1;
    const previous = privateMediaSessions.get(clientId);
    if (!userKey) privateMediaSessions.delete(clientId);
    else if (previous?.userKey !== userKey || clear) privateMediaSessions.set(clientId, { userKey });
    // Closed document IDs cannot authorize another client. Bound retained IDs
    // as workers may outlive many windows; an evicted client uses the network.
    while (privateMediaSessions.size > 128) privateMediaSessions.delete(privateMediaSessions.keys().next().value);
    event.waitUntil((async () => {
      try {
        if (clear) await clearPrivateMediaCaches();
        event.ports?.[0]?.postMessage({ ok: true });
      } catch {
        // This client's cache scope was already removed above, even if disk
        // cleanup failed. It cannot receive cached bytes from the old scope.
        event.ports?.[0]?.postMessage({ ok: false });
      }
    })());
    return;
  }

  if (messageType === 'itinvent:push-sync-drain') {
    event.waitUntil((async () => {
      const flushed = await flushPendingPushSync();
      if (flushed) {
        await notifyClients('itinvent:push-subscription-updated', {
          source: 'pending-sync-drain',
          sw_version: SW_VERSION,
        });
      }
    })());
    return;
  }

  if (messageType === 'itinvent:sw-runtime-snapshot') {
    event.waitUntil(broadcastRuntimeState('snapshot'));
    return;
  }

  if (messageType === 'itinvent:sync-app-badge') {
    event.waitUntil((async () => {
      await syncSwAppBadge(event?.data?.count);
    })());
    return;
  }

  if (messageType === 'itinvent:skip-waiting') {
    event.waitUntil((async () => {
      await broadcastRuntimeState('update-available');
      await self.skipWaiting();
    })());
    return;
  }

  if (messageType === 'itinvent:chat-clear-conversation-notifications') {
    if (!isTrustedClientMessage(event)) return;
    const conversationId = String(event?.data?.conversation_id || '').trim();
    if (!conversationId) return;
    const clearPromise = closeChatConversationNotifications(conversationId);
    if (typeof event?.waitUntil === 'function') event.waitUntil(clearPromise);
    return;
  }

  if (messageType === 'itinvent:active-chat-conversation') {
    const conversationId = String(event?.data?.conversationId || '').trim();
    const visible = Boolean(event?.data?.visible) && Boolean(conversationId);
    runtimeActiveChatConversation = {
      conversationId: visible ? conversationId : '',
      visible,
      updatedAt: Date.now(),
    };
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    if (String(event.action || '').trim() === 'dismiss') {
      await reportPushDiagnostic('sw_notification_dismiss_action', {
        route: normalizeRoute(event.notification?.data?.route || '/'),
        tag: String(event.notification?.tag || '').trim(),
        channel: String(event.notification?.data?.channel || '').trim(),
      });
      return;
    }
    const actionList = Array.isArray(event.notification?.data?.actions) ? event.notification.data.actions : [];
    const matchedAction = actionList.find((item) => String(item?.action || '').trim() === String(event.action || '').trim());
    const route = normalizeRoute(matchedAction?.route || event.notification?.data?.route || '/');
    await reportPushDiagnostic('sw_notification_click', {
      route,
      tag: String(event.notification?.tag || '').trim(),
      channel: String(event.notification?.data?.channel || '').trim(),
      action: String(event.action || '').trim(),
    });
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const targetUrl = new URL(route, self.location.origin).href;
    const spaPath = toSpaPath(route);
    const sameOriginClients = clientList.filter((client) => {
      try {
        return new URL(String(client?.url || ''), self.location.origin).origin === self.location.origin;
      } catch {
        return false;
      }
    }).sort((left, right) => rankWindowClient(right, targetUrl) - rankWindowClient(left, targetUrl));

    // Prefer soft SPA navigation via postMessage. client.navigate() forces a
    // full document reload and is a common source of "opens but hard-refreshes".
    for (const client of sameOriginClients) {
      try {
        if (typeof client.postMessage === 'function') {
          client.postMessage({
            type: 'itinvent:navigate',
            route: spaPath,
            url: targetUrl,
            source: 'notificationclick',
          });
        }
        if (typeof client.focus === 'function') {
          await client.focus();
        }
        await reportPushDiagnostic('sw_notification_click_spa', {
          route: spaPath,
          tag: String(event.notification?.tag || '').trim(),
          channel: String(event.notification?.data?.channel || '').trim(),
          focused: Boolean(client?.focused),
        });
        return;
      } catch {
        // Try the next client or open a new one.
      }
    }

    await self.clients.openWindow(spaPath);
  })());
});

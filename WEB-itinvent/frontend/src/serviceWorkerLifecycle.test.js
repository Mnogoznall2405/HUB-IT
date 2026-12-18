import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://hub.test';
const SHELL_HTML = '<script src="/assets/index-x.js"></script><link href="/assets/shell.css" rel="stylesheet"><script src="https://other.test/assets/private.js"></script>';

function cacheKey(input, { ignoreSearch = false } = {}) {
  const raw = typeof input === 'string' ? input : input?.url;
  const url = new URL(String(raw || ''), ORIGIN);
  return `${url.pathname}${ignoreSearch ? '' : url.search}`;
}

function htmlResponse(html) {
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=UTF-8' },
  });
}

function jsResponse() {
  return new Response('console.log("asset");', {
    status: 200,
    headers: { 'Content-Type': 'application/javascript; charset=UTF-8' },
  });
}

function cssResponse() {
  return new Response('body{display:block}', {
    status: 200,
    headers: { 'Content-Type': 'text/css; charset=UTF-8' },
  });
}

function worker(fetchImpl, cached) {
  const listeners = {};
  const store = new Map();
  const cache = {
    match: vi.fn(async (input, options = {}) => store.get(cacheKey(input, options))),
    put: vi.fn(async (input, response) => {
      store.set(cacheKey(input), response);
    }),
  };
  if (cached) store.set('/index.html', cached);
  const caches = { open: vi.fn(async () => cache), keys: vi.fn(async () => []), delete: vi.fn() };
  const self = { location: { origin: ORIGIN }, skipWaiting: vi.fn(), addEventListener: (name, fn) => { listeners[name] = fn; } };
  const source = fs.readFileSync('public/sw.js', 'utf8');
  const exports = new Function('self', 'caches', 'fetch', `${source}; return { handleNavigationRequest, cleanupOldCaches, cacheBuildAssetsFromShell, shellIsReady };`)(self, caches, fetchImpl);
  return { ...exports, self, listeners, caches, cache, store };
}

async function seedShell(w, html, { js = true, css = true, path = '/assets/index-x.js' } = {}) {
  await w.cache.put('/index.html', htmlResponse(html));
  if (js) await w.cache.put(path, jsResponse());
  if (css) await w.cache.put('/assets/shell.css', cssResponse());
}

describe('PWA update and navigation recovery', () => {
  it('does not replace an existing worker until the update is applied', async () => {
    const w = worker(vi.fn().mockRejectedValue(new Error('offline')));
    let installed;
    w.listeners.install({ waitUntil: (promise) => { installed = promise; } });
    await installed;
    expect(w.self.skipWaiting).not.toHaveBeenCalled();
  });

  it('caches exactly the same-origin js and css assets referenced by the shell', async () => {
    const fetchImpl = vi.fn(async (input) => {
      const url = new URL(input.url, ORIGIN);
      if (url.pathname.endsWith('.css')) return cssResponse();
      if (url.pathname.endsWith('.js')) return jsResponse();
      throw new Error(`unexpected asset fetch: ${url}`);
    });
    const w = worker(fetchImpl);

    await w.cacheBuildAssetsFromShell(htmlResponse(SHELL_HTML));

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.map(([request]) => `${new URL(request.url).pathname}${new URL(request.url).search}`)).toEqual([
      '/assets/index-x.js',
      '/assets/shell.css',
    ]);
    expect(await w.cache.match('/assets/index-x.js')).toBeTruthy();
    expect(await w.cache.match('/assets/shell.css')).toBeTruthy();
  });

  it.each(['js', 'css'])('uses the offline fallback when the cached shell is missing the %s asset', async (missing) => {
    const w = worker(vi.fn().mockRejectedValue(new Error('offline')));
    await seedShell(w, SHELL_HTML, { js: missing !== 'js', css: missing !== 'css' });

    const response = await w.handleNavigationRequest(new Request(`${ORIGIN}/tasks`), {});
    const text = await response.text();

    expect(text).toContain('Нет сети. Проверьте подключение и попробуйте ещё раз.');
    expect(text).toContain('Повторить');
    expect(text).not.toBe(SHELL_HTML);
  });

  it('reuses a cached shell only when every referenced build asset is usable', async () => {
    const w = worker(vi.fn().mockRejectedValue(new Error('offline')));
    await seedShell(w, SHELL_HTML);

    const response = await w.handleNavigationRequest(new Request(`${ORIGIN}/tasks`), {});

    expect(await response.text()).toBe(SHELL_HTML);
  });

  it.each([502, 503, 504])('uses the cached shell on HTTP %s', async (status) => {
    const html = '<script src="/assets/entry.js"></script>';
    const w = worker(async () => new Response('unavailable', { status }));
    await seedShell(w, html, { css: false, path: '/assets/entry.js' });

    const response = await w.handleNavigationRequest(new Request(`${ORIGIN}/tasks`), {});

    expect(await response.text()).toBe(html);
  });

  it('preserves access errors instead of masking them with a cached shell', async () => {
    const w = worker(async () => new Response('forbidden', { status: 403 }), new Response('cached'));
    expect((await w.handleNavigationRequest(new Request(`${ORIGIN}/tasks`), {})).status).toBe(403);
  });

  it('cleans only owned caches', async () => {
    const w = worker(vi.fn());
    w.caches.keys.mockResolvedValue(['another-app-cache', 'hubit-app-assets-old']);
    await w.cleanupOldCaches();
    expect(w.caches.delete).toHaveBeenCalledExactlyOnceWith('hubit-app-assets-old');
  });
});

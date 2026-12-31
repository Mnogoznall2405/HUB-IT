import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

function worker(fetchImpl, cached) {
  const listeners = {};
  const cache = { match: vi.fn(async () => cached), put: vi.fn() };
  const caches = { open: vi.fn(async () => cache), keys: vi.fn(async () => []), delete: vi.fn() };
  const self = { location: { origin: 'https://hub.test' }, skipWaiting: vi.fn(), addEventListener: (name, fn) => { listeners[name] = fn; } };
  const source = fs.readFileSync('public/sw.js', 'utf8');
  const exports = new Function('self', 'caches', 'fetch', `${source}; return { handleNavigationRequest, handleStaticAssetRequest, cleanupOldCaches };`)(self, caches, fetchImpl);
  return { ...exports, self, listeners, caches };
}

describe('PWA update and navigation recovery', () => {
  it('does not replace an existing worker until the update is applied', async () => {
    const w = worker(vi.fn().mockRejectedValue(new Error('offline')));
    let installed;
    w.listeners.install({ waitUntil: (promise) => { installed = promise; } });
    await installed;
    expect(w.self.skipWaiting).not.toHaveBeenCalled();
  });

  it.each([502, 503, 504])('uses the cached shell on HTTP %s', async (status) => {
    const html = '<script src="/assets/app-abc.js"></script><link href="/assets/app-abc.css">';
    const cached = new Response(html);
    const w = worker(async () => new Response('unavailable', { status }), cached);
    const cache = await w.caches.open();
    cache.match.mockImplementation(async (key) => String(key).startsWith('/assets/')
      ? new Response('asset', { headers: { 'Content-Type': key.endsWith('.css') ? 'text/css' : 'application/javascript; charset=utf-8' } })
      : cached);
    const response = await w.handleNavigationRequest(new Request('https://hub.test/tasks'), {});
    expect(await response.text()).toBe(html);
  });

  it.each([502, 503, 504])('offers recovery on HTTP %s when there is no cached shell', async (status) => {
    const w = worker(async () => new Response('unavailable', { status }));
    const response = await w.handleNavigationRequest(new Request('https://hub.test/tasks'), {});
    expect(await response.text()).toContain('Повторить');
  });

  it('offers recovery instead of booting incomplete HTML when a JS chunk has been evicted', async () => {
    const shell = new Response('<script src="/assets/app-abc.js"></script><link href="/assets/app-abc.css">');
    const w = worker(async () => { throw new Error('offline'); });
    const cache = await w.caches.open();
    cache.match.mockImplementation(async (key) => key === '/assets/app-abc.js' ? undefined : shell);
    const response = await w.handleNavigationRequest(new Request('https://hub.test/mail'), {});
    expect(await response.text()).toContain('Повторить');
  });

  it.each([
    ['<script src="/assets/app.js?v=3"></script>', 'application/json'],
    ['<script src="/assets/app.js"></script><link href="/assets/base.css">', 'text/javascript'],
    ['<link href="/assets/base.css">', 'text/css'],
  ])('offers recovery for an unusable cached shell %s with %s assets', async (html, type) => {
    const w = worker(async () => { throw new Error('offline'); });
    const cache = await w.caches.open();
    cache.match.mockImplementation(async (key) => String(key).startsWith('/assets/')
      ? new Response('asset', { headers: { 'Content-Type': type } })
      : new Response(html));
    const response = await w.handleNavigationRequest(new Request('https://hub.test/tasks'), {});
    expect(await response.text()).toContain('Повторить');
  });

  it('replaces cached error JSON with a working script and rejects a later HTML fallback', async () => {
    const request = new Request('https://hub.test/assets/app.js?v=2');
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('start()', { headers: { 'Content-Type': 'text/javascript' } }))
      .mockResolvedValueOnce(new Response('<html>', { headers: { 'Content-Type': 'text/html' } }));
    const w = worker(fetch);
    const cache = await w.caches.open();
    let stored = new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    cache.match.mockImplementation(async () => stored.clone());
    cache.put.mockImplementation(async (_, value) => { stored = value; });
    const pending = [];
    const event = { waitUntil: (promise) => pending.push(promise) };
    const first = await w.handleStaticAssetRequest(request, event);
    expect(await first.text()).toBe('start()');
    const second = await w.handleStaticAssetRequest(request, event);
    expect(await second.text()).toBe('start()');
    await Promise.all(pending);
    expect(await stored.text()).toBe('start()');
  });

  it('preserves access errors instead of masking them with a cached shell', async () => {
    const w = worker(async () => new Response('forbidden', { status: 403 }), new Response('cached'));
    expect((await w.handleNavigationRequest(new Request('https://hub.test/tasks'), {})).status).toBe(403);
  });

  it('cleans only owned caches', async () => {
    const w = worker(vi.fn());
    w.caches.keys.mockResolvedValue(['another-app-cache', 'hubit-app-assets-old']);
    await w.cleanupOldCaches();
    expect(w.caches.delete).toHaveBeenCalledExactlyOnceWith('hubit-app-assets-old');
  });
});

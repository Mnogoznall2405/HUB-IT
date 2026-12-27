/* global process, crypto, window, document, btoa */
import { expect, test } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1' || process.env.E2E_OPENCODE_GUI !== '1',
  'Requires a local OpenCode GUI build in public/opencode-gui');
test.use({ launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } });

// Exercise the built Solid app in its opaque iframe. Only the local, empty
// OpenCode catalog and the initial connection are simulated. No model calls.
function openLocalFrame(scheme) {
  const id = crypto.randomUUID().replaceAll('-', '');
  const iframe = document.createElement('iframe');
  iframe.sandbox = 'allow-scripts';
  iframe.style.cssText = 'width:100%;height:100%;border:0';
  document.body.style.cssText = 'margin:0;height:100vh';
  const directory = '/workspace';
  const location = { directory, project: { id: 'global', directory, canonical: directory } };
  const catalog = {
    '/api/location': location,
    '/api/project': [{ id: 'global', worktree: directory, canonical: directory, sandboxes: [], time: { created: 1, updated: 1 } }],
    '/api/info': { version: '2.4.5', paths: { tmp: '/tmp' } },
    '/api/vcs': { branch: {} },
    '/api/provider': [{ id: 'hub', name: 'HUB', package: 'hub', activation: 'enabled' }],
    '/api/agent': [{ id: 'build', name: 'Build', mode: 'primary', hidden: false, permissions: [],
      request: { settings: {}, headers: {}, body: {} } }],
    '/api/model': [{ id: 'test', modelID: 'test', providerID: 'hub', name: 'Test', enabled: true, status: 'active',
      variants: [], time: { released: 1 }, capabilities: { tools: true, input: ['text'], output: ['text'] },
      limit: { context: 8000, output: 1000 }, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }],
  };
  window.addEventListener('message', ({ data, source }) => {
    if (source !== iframe.contentWindow || data?.token !== id) return;
    const send = (type, fields) => source.postMessage({ type: `opencode.${type}`, version: 1, token: id, ...fields }, '*');
    if (data.type === 'opencode.hello') return send('ready', {});
    if (data.type !== 'opencode.request') return;
    const { requestId } = data;
    const path = data.path.split('?')[0];
    const events = path === '/api/event';
    const result = catalog[path] || [];
    const json = ['/api/location', '/api/project', '/api/worktree', '/api/config', '/api/info'].includes(path)
      ? result : { location, data: result };
    const payload = events
      ? 'data: ' + JSON.stringify({ id: 'evt_connected', created: 0, type: 'server.connected', data: {} }) + '\n\n'
      : JSON.stringify(json);
    send('responseStart', { requestId, status: 200, statusText: 'OK',
      headers: { 'content-type': events ? 'text/event-stream' : 'application/json' } });
    send('responseData', { requestId, dataBase64: btoa(payload) });
    if (!events) send('responseEnd', { requestId, error: null });
  });
  iframe.src = `/opencode-gui/?hubBridgeToken=${id}&color-scheme=${scheme}&hubShared=1&hubUserKey=1`;
  document.body.appendChild(iframe);
}

for (const scheme of ['dark', 'light']) {
  test(`OpenCode preserves draft and focus when motion changes (${scheme})`, async ({ page }, testInfo) => {
    const errors = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /shader|webgl/i.test(message.text())) errors.push(message.text());
    });
    await page.setViewportSize({ width: 1366, height: 840 });
    await page.route('**/motion-test', (route) => route.fulfill({ contentType: 'text/html', body: '<body></body>' }));
    await page.goto('/motion-test');
    await page.evaluate(openLocalFrame, scheme);
    const gui = page.frameLocator('iframe');
    const orb = gui.locator('.hub-orb');
    const editor = gui.locator('[data-slot="new-session-composer"] [contenteditable="true"]').first();
    await expect(orb.locator('canvas')).toBeVisible();
    await expect(editor).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('opencode.png') });
    await editor.fill('Задачи на сегодня');
    await expect(orb).toHaveAttribute('data-motion', 'typing');
    await expect(editor).toBeFocused();
    await page.setViewportSize({ width: 375, height: 720 });
    await expect(editor).toBeInViewport();
    await expect(orb).toBeInViewport();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(orb.locator('canvas')).toHaveCount(0);
    await expect(orb.locator('img')).toBeVisible();
    await expect(editor).toHaveText('Задачи на сегодня');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(orb.locator('canvas')).toBeVisible();
    await editor.fill('');
    await expect(orb).toHaveAttribute('data-motion', 'idle');
    expect(errors).toEqual([]);
  });
}

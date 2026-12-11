import { test, expect } from '@playwright/test';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

// Regression for the network map workflow follow-up: rendered through the real
// application bundle (main.jsx -> App -> /networks/:branchId) with every
// /api/v1 call stubbed by an in-test fake backend. The fake backend implements
// genuine version-CAS semantics for PATCH /map-points/:id/position and
// require_unplaced conflicts for POST /map-points, so the tests exercise real
// UI behaviour instead of echoing mocks.

const frontendRoot = fileURLToPath(new URL('..', import.meta.url));

let server;
let baseUrl;

// 100x100 white PNG.
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAGQAAABkCAYAAABw4pVUAAAAWElEQVR4nO3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAfBsHIAABGi4dDgAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

// 200x80 white PNG — distinct natural size to tell map 11 apart from map 10.
const PNG_WIDE_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAMgAAABQCAIAAADTD63nAAAA5ElEQVR4nO3SQQkAMAzAwPo3vaoIg3KnII/Mg8D8DuAmY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBYJY5EwFgljkTAWCWORMBaJBTO3z2dPQifjAAAAAElFTkSuQmCC';
const PNG_WIDE_BYTES = Buffer.from(PNG_WIDE_BASE64, 'base64');

function createBackend() {
  const state = {
    versionSeq: 1000,
    moveRequests: [],
    createRequests: [],
    mapFileRequests: 0,
    unmatchedGets: [],
    failNextMoveWithConflict: false,
    mapFileDelayMs: 0,
    mapFileDelays: {},
    failNextMapFile: false,
    deferMapFile: false,
    mapFileReleaseFns: [],
    points: [
      {
        id: 1, branch_id: 1, map_id: 10, socket_id: 1, port_id: null, device_id: null,
        x_ratio: 0.3, y_ratio: 0.3, patch_panel_port: 'A-101', port_name: 'gi1',
        device_code: 'sw1', label: '', note: '', color: '#1976d2', updated_at: 'v-100',
      },
      {
        id: 2, branch_id: 1, map_id: 10, socket_id: 2, port_id: null, device_id: null,
        x_ratio: 0.3, y_ratio: 0.3, patch_panel_port: 'B-102', port_name: 'gi2',
        device_code: 'sw1', label: '', note: '', color: '#1976d2', updated_at: 'v-101',
      },
      {
        id: 3, branch_id: 1, map_id: 11, socket_id: 3, port_id: null, device_id: null,
        x_ratio: 0.6, y_ratio: 0.6, patch_panel_port: 'C-103', port_name: 'gi3',
        device_code: 'sw1', label: '', note: '', color: '#1976d2', updated_at: 'v-102',
      },
    ],
    sockets: [
      { id: 1, socket_code: 'A-101', map_point_id: 1, port_id: null, device_id: null, device_code: 'sw1', port_name: 'gi1', fio: '' },
      { id: 2, socket_code: 'B-102', map_point_id: 2, port_id: null, device_id: null, device_code: 'sw1', port_name: 'gi2', fio: '' },
      { id: 3, socket_code: 'C-103', map_point_id: 3, port_id: null, device_id: null, device_code: 'sw1', port_name: 'gi3', fio: '' },
      { id: 4, socket_code: 'D-104', map_point_id: null, port_id: null, device_id: null, device_code: '', port_name: '', fio: '' },
      { id: 5, socket_code: 'E-105', map_point_id: null, port_id: null, device_id: null, device_code: '', port_name: '', fio: '' },
    ],
  };

  const json = (route, data, status = 200, headers = {}) => route.fulfill({
    status,
    contentType: 'application/json; charset=utf-8',
    headers,
    body: JSON.stringify(data),
  });

  const adminUser = {
    id: 1,
    username: 'admin',
    role: 'admin',
    full_name: 'Test Admin',
    is_active: true,
    permissions: ['networks.read', 'networks.write'],
  };

  const bump = () => {
    state.versionSeq += 1;
    return `v-${state.versionSeq}`;
  };

  const publicPoint = (point) => ({ ...point });

  async function handle(route) {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = request.method();

    if (method === 'GET' && path === '/auth/me') {
      return json(route, adminUser);
    }
    if (method === 'POST' && path === '/auth/refresh') {
      return json(route, { access_token: 'fake', user: adminUser });
    }
    if (method === 'GET' && path === '/networks/branches') {
      return json(route, { branches: [{ id: 1, name: 'HQ', city: 'tmn', default_site_code: 'HQ' }] });
    }
    if (method === 'GET' && path === '/networks/branches/1/overview') {
      return json(route, { branch_id: 1, devices_count: 1, sockets_count: state.sockets.length });
    }
    if (method === 'GET' && path === '/networks/branches/1/devices') {
      return json(route, { devices: [{ id: 1, device_code: 'sw1', device_type: 'switch', model: '' }] });
    }
    if (method === 'GET' && path === '/networks/branches/1/maps') {
      return json(route, {
        maps: [
          { id: 10, branch_id: 1, title: 'Этаж 1', name: 'Этаж 1', floor: '1', file_name: 'f1.png', checksum_sha256: 'c10', updated_at: 'm10-1' },
          { id: 11, branch_id: 1, title: 'Этаж 2', name: 'Этаж 2', floor: '2', file_name: 'f2.png', checksum_sha256: 'c11', updated_at: 'm11-1' },
        ],
      });
    }
    if (method === 'GET' && path === '/networks/branches/1/map-points') {
      return json(route, { points: state.points.map(publicPoint) });
    }
    if (method === 'GET' && path === '/networks/branches/1/sockets') {
      return json(route, { sockets: state.sockets.map((socket) => ({ ...socket })) });
    }
    if (method === 'GET' && path === '/networks/branches/1/ports') {
      return json(route, { ports: [] });
    }
    if (method === 'GET' && path === '/networks/branches/1/db-mapping') {
      return json(route, { branch_id: 1, mappings: [] });
    }
    if (method === 'GET' && path === '/networks/audit') {
      return json(route, { items: [] });
    }
    const fileMatch = path.match(/^\/networks\/maps\/(\d+)\/file$/);
    if (method === 'GET' && fileMatch) {
      state.mapFileRequests += 1;
      const fileMapId = Number(fileMatch[1]);
      const delay = Number(state.mapFileDelays[fileMapId] || state.mapFileDelayMs || 0);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (state.deferMapFile) {
        // Explicit hold: the test releases the response, no timing guesswork.
        await new Promise((resolve) => state.mapFileReleaseFns.push(resolve));
      }
      if (state.failNextMapFile) {
        state.failNextMapFile = false;
        return json(route, { detail: 'boom' }, 500);
      }
      return route.fulfill({
        status: 200,
        contentType: 'image/png',
        headers: { 'x-map-rendered-from': 'image' },
        body: fileMapId === 11 ? PNG_WIDE_BYTES : PNG_BYTES,
      });
    }
    const moveMatch = path.match(/^\/networks\/map-points\/(\d+)\/position$/);
    if (method === 'PATCH' && moveMatch) {
      const pointId = Number(moveMatch[1]);
      const payload = request.postDataJSON();
      state.moveRequests.push({ pointId, ...payload });
      const point = state.points.find((item) => item.id === pointId);
      if (!point) {
        return json(route, { detail: 'Точка не найдена.' }, 404);
      }
      if (state.failNextMoveWithConflict) {
        state.failNextMoveWithConflict = false;
        return json(route, { detail: 'Положение точки изменилось. Обновите карту.' }, 409);
      }
      if (
        Number(payload.map_id) !== Number(point.map_id)
        || String(payload.expected_updated_at) !== String(point.updated_at)
      ) {
        return json(route, { detail: 'Положение точки изменилось. Обновите карту.' }, 409);
      }
      point.x_ratio = payload.x_ratio;
      point.y_ratio = payload.y_ratio;
      point.updated_at = bump();
      return json(route, publicPoint(point));
    }
    if (method === 'POST' && path === '/networks/map-points') {
      const payload = request.postDataJSON();
      state.createRequests.push(payload);
      const socketId = Number(payload.socket_id || 0);
      const socket = state.sockets.find((item) => item.id === socketId);
      if (payload.require_unplaced && socket && Number(socket.map_point_id || 0)) {
        return json(route, { detail: 'Розетка уже размещена на карте.' }, 409);
      }
      const newId = Math.max(0, ...state.points.map((item) => item.id)) + 1;
      const point = {
        id: newId,
        branch_id: Number(payload.branch_id),
        map_id: Number(payload.map_id),
        socket_id: socketId || null,
        port_id: payload.port_id || null,
        device_id: payload.device_id || null,
        x_ratio: payload.x_ratio,
        y_ratio: payload.y_ratio,
        patch_panel_port: socket?.socket_code || '',
        port_name: socket?.port_name || '',
        device_code: socket?.device_code || '',
        label: '',
        note: '',
        color: '#1976d2',
        updated_at: bump(),
      };
      state.points.push(point);
      if (socket) socket.map_point_id = newId;
      return json(route, publicPoint(point), 201);
    }
    const patchPointMatch = path.match(/^\/networks\/map-points\/(\d+)$/);
    if (method === 'PATCH' && patchPointMatch) {
      const point = state.points.find((item) => item.id === Number(patchPointMatch[1]));
      if (!point) return json(route, { detail: 'not found' }, 404);
      Object.assign(point, request.postDataJSON());
      point.updated_at = bump();
      return json(route, publicPoint(point));
    }
    if (method === 'GET') {
      state.unmatchedGets.push(path);
      return json(route, {});
    }
    return json(route, {});
  }

  return { state, handle };
}

let backend;

test.beforeAll(async () => {
  server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 5411, strictPort: false },
  });
  await server.listen();
  const address = server.httpServer.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await server?.close();
});

test.beforeEach(async ({ context }) => {
  backend = createBackend();
  // Only true API calls: vite serves source modules under /src/api/*, so the
  // glob **/api/** would swallow module scripts. Match the /api/v1 prefix.
  await context.route(/\/api\/v1\//, (route) => backend.handle(route).catch(() => {}));
  await context.addInitScript((user) => {
    try {
      window.localStorage.setItem('user', JSON.stringify(user));
    } catch {
      // ignore
    }
  }, {
    id: 1, username: 'admin', role: 'admin', full_name: 'Test Admin', is_active: true,
    permissions: ['networks.read', 'networks.write'],
  });
});

async function openNetworksPage(page, viewport = { width: 1280, height: 800 }) {
  await page.setViewportSize(viewport);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${baseUrl}/networks/1`, { waitUntil: 'domcontentloaded' });
  return errors;
}

async function waitForCanvas(page) {
  // Open the maps tab, pick the first map if needed, wait for the canvas.
  await page.getByRole('tab', { name: 'Карта' }).click();
  const mapSelect = page.getByRole('button', { name: 'Этаж 1' }).first();
  if (await mapSelect.isVisible().catch(() => false)) {
    await mapSelect.click();
  }
  await expect(page.locator('[data-cluster-point-id="1"]')).toBeVisible({ timeout: 60_000 });
}

async function rowCenter(page, id) {
  const box = await page.locator(`[data-cluster-point-id="${id}"]`).boundingBox();
  if (!box) throw new Error(`cluster row ${id} not visible`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function tapBlankCanvas(page) {
  // Bottom-left area inside the map image is empty in the fixture (points at
  // 0.3/0.3 and 0.6/0.6). The image can overflow the visible container, so
  // click inside the intersection of both boxes.
  const boxes = await page.evaluate(() => {
    const canvas = document.querySelector('[data-network-map-canvas="1"]');
    const img = canvas?.querySelector('img');
    if (!canvas || !img) return null;
    const c = canvas.getBoundingClientRect();
    const i = img.getBoundingClientRect();
    const left = Math.max(c.left, i.left);
    const top = Math.max(c.top, i.top);
    const right = Math.min(c.right, i.right);
    const bottom = Math.min(c.bottom, i.bottom);
    return { left, top, width: right - left, height: bottom - top };
  });
  if (!boxes || boxes.width < 20 || boxes.height < 20) throw new Error('map image not visible');
  const x = boxes.left + boxes.width * 0.08;
  const y = boxes.top + boxes.height * 0.92;
  await page.mouse.click(x, y);
  return { x, y };
}

async function enableEditMode(page) {
  await page.getByRole('button', { name: 'Включить редактирование карты' }).click();
  await expect(page.getByRole('button', { name: 'Редактирование карты включено' })).toBeVisible();
}

test('view mode cluster row click selects the hit row', async ({ page }) => {
  const errors = await openNetworksPage(page);
  await waitForCanvas(page);
  const start = await rowCenter(page, 1);
  await page.mouse.click(start.x, start.y);
  // Details panel for the selected point shows its PORT P/P.
  await expect(page.getByText('A-101').first()).toBeVisible({ timeout: 5000 });
  expect(backend.state.moveRequests).toEqual([]);
  expect(errors).toEqual([]);
});

test('armed move taps blank canvas once and undo restores using server version', async ({ page }) => {
  await openNetworksPage(page);
  await waitForCanvas(page);
  await enableEditMode(page);

  // Select point 1 (cluster row) to open its details.
  const row = await rowCenter(page, 1);
  await page.mouse.click(row.x, row.y);
  const moveButton = page.getByRole('button', { name: 'Переместить на карте' }).first();
  await expect(moveButton).toBeVisible({ timeout: 5000 });
  await moveButton.click();
  await expect(page.getByText(/Перемещение «A-101»/)).toBeVisible();

  await tapBlankCanvas(page);

  await expect
    .poll(() => backend.state.moveRequests.length, { timeout: 5000 })
    .toBe(1);
  const moveRequest = backend.state.moveRequests[0];
  expect(moveRequest.pointId).toBe(1);
  expect(moveRequest.map_id).toBe(10);
  expect(moveRequest.expected_updated_at).toBe('v-100');
  expect(typeof moveRequest.x_ratio).toBe('number');

  // Persistent undo snackbar with «Вернуть».
  const undoButton = page.getByRole('button', { name: 'Вернуть' });
  await expect(undoButton).toBeVisible({ timeout: 5000 });
  const versionAfterMove = backend.state.points.find((item) => item.id === 1).updated_at;
  expect(versionAfterMove).not.toBe('v-100');

  await undoButton.click();
  await expect
    .poll(() => backend.state.moveRequests.length, { timeout: 5000 })
    .toBe(2);
  const undoRequest = backend.state.moveRequests[1];
  expect(undoRequest.pointId).toBe(1);
  expect(undoRequest.expected_updated_at).toBe(versionAfterMove);
  expect(undoRequest.x_ratio).toBeCloseTo(0.3, 5);
  expect(undoRequest.y_ratio).toBeCloseTo(0.3, 5);
});

test('stale conflict shows error and does not overwrite server position', async ({ page }) => {
  await openNetworksPage(page);
  await waitForCanvas(page);
  await enableEditMode(page);
  backend.state.failNextMoveWithConflict = true;

  const row = await rowCenter(page, 1);
  await page.mouse.click(row.x, row.y);
  await page.getByRole('button', { name: 'Переместить на карте' }).first().click();
  await tapBlankCanvas(page);

  await expect
    .poll(() => backend.state.moveRequests.length, { timeout: 5000 })
    .toBe(1);
  await expect(page.getByText(/Положение точки изменилось/).first()).toBeVisible({ timeout: 5000 });
  // Server position unchanged — conflict before the write.
  const point = backend.state.points.find((item) => item.id === 1);
  expect(point.x_ratio).toBeCloseTo(0.3, 5);
  expect(point.updated_at).toBe('v-100');
});

test('unplaced queue excludes sockets mapped on other floors and placement decrements count', async ({ page }) => {
  await openNetworksPage(page);
  await waitForCanvas(page);
  await enableEditMode(page);

  const accordion = page.getByText('Ещё не на карте', { exact: true });
  await accordion.click();
  // C-103 is placed on map 11 (other floor) — excluded; D/E unplaced.
  await expect(page.getByText('D-104')).toBeVisible({ timeout: 5000 });
  await expect(page.getByText('E-105')).toBeVisible();
  await expect(page.getByText('C-103')).toBeHidden();
  // Count chip shows 2.
  await expect(page.getByText('Ещё не на карте').locator('..').getByText('2')).toBeVisible();

  // Arm placement of D-104 then tap blank canvas.
  await page.getByText('D-104').click();
  await expect(page.getByText(/Размещение розетки D-104/)).toBeVisible();
  await tapBlankCanvas(page);

  await expect
    .poll(() => backend.state.createRequests.length, { timeout: 5000 })
    .toBe(1);
  const createRequest = backend.state.createRequests[0];
  expect(createRequest.socket_id).toBe(4);
  expect(createRequest.require_unplaced).toBe(true);
  expect(createRequest.map_id).toBe(10);

  // Queue count decreases (D-104 itself now legitimately labels the new pin).
  await expect(page.getByText('Ещё не на карте').locator('..').getByText('1')).toBeVisible({ timeout: 5000 });
});

test('cancelling an armed move writes nothing on the next canvas tap', async ({ page }) => {
  await openNetworksPage(page);
  await waitForCanvas(page);
  await enableEditMode(page);

  const row = await rowCenter(page, 1);
  await page.mouse.click(row.x, row.y);
  await page.getByRole('button', { name: 'Переместить на карте' }).first().click();
  await expect(page.getByText(/Перемещение «A-101»/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText(/Перемещение «A-101»/)).toBeHidden();

  await tapBlankCanvas(page);
  await page.waitForTimeout(600);
  expect(backend.state.moveRequests).toEqual([]);
  expect(backend.state.createRequests).toEqual([]);
});


test('tab clicks and browser back/forward never reverse the selected tab', async ({ page }) => {
  await openNetworksPage(page);
  // Record the actual selected-tab sequence with a MutationObserver seeded
  // BEFORE any click: a transient reversal leaves extra entries in the log
  // even when the settled state looks correct.
  // Tabs render asynchronously after the branch data arrives — installing
  // the observer before they exist would watch nothing at all.
  await expect(page.getByRole('tab', { name: 'Карта' })).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() => {
    window.tabSelections = [];
    const record = () => {
      const selected = document.querySelector('[role="tab"][aria-selected="true"]');
      const name = selected?.textContent?.trim() || '';
      if (name && window.tabSelections[window.tabSelections.length - 1] !== name) {
        window.tabSelections.push(name);
      }
    };
    record();
    window.tabObserver = new MutationObserver(record);
    document.querySelectorAll('[role="tab"]').forEach((tabNode) => {
      window.tabObserver.observe(tabNode, { attributes: true, attributeFilter: ['aria-selected'] });
    });
  });

  const equipmentTab = page.getByRole('tab', { name: 'Оборудование' });
  const mapsTab = page.getByRole('tab', { name: 'Карта' });
  const socketsTab = page.getByRole('tab', { name: 'Розетки' });

  await mapsTab.click();
  await expect(mapsTab).toHaveAttribute('aria-selected', 'true');
  await page.waitForTimeout(700);
  await expect(mapsTab).toHaveAttribute('aria-selected', 'true');

  await socketsTab.click();
  await expect(socketsTab).toHaveAttribute('aria-selected', 'true');
  await page.waitForTimeout(500);
  await expect(socketsTab).toHaveAttribute('aria-selected', 'true');

  await page.goBack();
  await expect(mapsTab).toHaveAttribute('aria-selected', 'true', { timeout: 5000 });
  await page.waitForTimeout(500);

  await page.goForward();
  await expect(socketsTab).toHaveAttribute('aria-selected', 'true', { timeout: 5000 });
  await page.waitForTimeout(500);

  // Direct equipment ↔ sockets switches must not bounce either.
  await equipmentTab.click();
  await expect(equipmentTab).toHaveAttribute('aria-selected', 'true');
  await page.waitForTimeout(500);
  await socketsTab.click();
  await expect(socketsTab).toHaveAttribute('aria-selected', 'true');
  await page.waitForTimeout(500);

  const log = await page.evaluate(() => window.tabSelections);
  // Seed is the desktop default; every subsequent entry is a deliberate user
  // or history action. Any reversal (e.g. back to Оборудование after choosing
  // Карта) would show up as extra entries.
  expect(log).toEqual([
    'Оборудование',
    'Карта',
    'Розетки',
    'Карта',
    'Розетки',
    'Оборудование',
    'Розетки',
  ]);
});

test('returning before completion reuses the pending download exactly once', async ({ page }) => {
  backend.state.deferMapFile = true;
  await openNetworksPage(page);
  await page.getByRole('tab', { name: 'Карта' }).click();

  // Pending state: loading placeholder with status role, not the empty state.
  await expect(page.locator('[data-map-preview-loading="1"]')).toBeVisible({ timeout: 30_000 });
  expect(await page.locator('[data-map-preview-empty="1"]').count()).toBe(0);

  // Leave and return while the response is still explicitly held: no second
  // request, no regression to the empty state. Each click lands only after
  // the previous tab rendered — clicking a tab MUI still shows as current
  // is a no-op, which is a harness artifact rather than user behaviour.
  await page.getByRole('tab', { name: 'Розетки' }).click();
  await expect(page.getByRole('tab', { name: 'Розетки' })).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
  await page.getByRole('tab', { name: 'Карта' }).click();
  await expect(page.getByRole('tab', { name: 'Карта' })).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
  await expect(page.locator('[data-map-preview-loading="1"]')).toBeVisible({ timeout: 5000 });
  expect(backend.state.mapFileRequests).toBe(1);
  expect(await page.locator('[data-map-preview-empty="1"]').count()).toBe(0);

  // Release the held response: the retained pending download resolves.
  backend.state.mapFileReleaseFns.splice(0).forEach((release) => release());
  await expect(page.locator('[data-network-map-canvas="1"] img')).toBeVisible({ timeout: 30_000 });
  expect(backend.state.mapFileRequests).toBe(1);
});

test('download completing while hidden is retained without a second request', async ({ page }) => {
  backend.state.deferMapFile = true;
  await openNetworksPage(page);
  await page.getByRole('tab', { name: 'Карта' }).click();
  await expect(page.locator('[data-map-preview-loading="1"]')).toBeVisible({ timeout: 30_000 });

  // Leave before completion, release while hidden, then return.
  await page.getByRole('tab', { name: 'Розетки' }).click();
  await expect(page.getByRole('tab', { name: 'Розетки' })).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
  backend.state.mapFileReleaseFns.splice(0).forEach((release) => release());
  await page.waitForTimeout(400);
  expect(backend.state.mapFileRequests).toBe(1);

  await page.getByRole('tab', { name: 'Карта' }).click();
  await expect(page.locator('[data-network-map-canvas="1"] img')).toBeVisible({ timeout: 30_000 });
  expect(backend.state.mapFileRequests).toBe(1);
  expect(await page.locator('[data-map-preview-empty="1"]').count()).toBe(0);
  expect(await page.locator('[data-map-preview-loading="1"]').count()).toBe(0);
});

test('late response from the previous map never replaces the current preview', async ({ page }) => {
  backend.state.mapFileDelays = { 10: 700 };
  await openNetworksPage(page);
  await page.getByRole('tab', { name: 'Карта' }).click();
  await expect(page.locator('[data-map-preview-loading="1"]')).toBeVisible({ timeout: 30_000 });

  // Switch to the second floor while the first download is still in flight.
  await page.getByRole('combobox', { name: 'Этаж 1' }).first().click();
  await page.getByRole('option', { name: 'Этаж 2' }).click();

  // Map 11 downloads fast: 200px-wide image.
  await expect
    .poll(async () => page.evaluate(() => {
      const img = document.querySelector('[data-network-map-canvas="1"] img');
      return img?.naturalWidth || 0;
    }), { timeout: 30_000 })
    .toBe(200);

  // The slow map-10 response arrives now — it must not replace map 11.
  await page.waitForTimeout(1100);
  const finalWidth = await page.evaluate(() => {
    const img = document.querySelector('[data-network-map-canvas="1"] img');
    return img?.naturalWidth || 0;
  });
  expect(finalWidth).toBe(200);
  expect(backend.state.mapFileRequests).toBe(2);
});

test('failed preview shows error placeholder and explicit retry recovers', async ({ page }) => {
  backend.state.failNextMapFile = true;
  await openNetworksPage(page);
  await page.getByRole('tab', { name: 'Карта' }).click();

  await expect(page.locator('[data-map-preview-error="1"]')).toBeVisible({ timeout: 30_000 });
  expect(backend.state.mapFileRequests).toBe(1);

  await page.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.locator('[data-network-map-canvas="1"] img')).toBeVisible({ timeout: 30_000 });
  expect(backend.state.mapFileRequests).toBe(2);
});

async function readCanvasScale(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector('[data-network-map-canvas="1"]');
    const inner = canvas?.querySelector('div');
    if (!inner) return 0;
    const transform = window.getComputedStyle(inner).transform;
    if (!transform || transform === 'none') return 1;
    // matrix(scaleX, 0, 0, scaleY, tx, ty) — uniform zoom, no rotation here.
    const match = transform.match(/matrix\(([^,]+),/);
    return match ? Number(match[1]) : 0;
  });
}

test('zoom is restored on warm return to the same map revision', async ({ page }) => {
  await openNetworksPage(page);
  await waitForCanvas(page);

  const zoomIn = page.getByRole('button', { name: 'Увеличить' });
  await zoomIn.click();
  await zoomIn.click();
  await expect.poll(() => readCanvasScale(page)).toBeCloseTo(1.2, 2);

  await page.getByRole('tab', { name: 'Розетки' }).click();
  await page.getByRole('tab', { name: 'Карта' }).click();
  await expect(page.locator('[data-network-map-canvas="1"] img')).toBeVisible({ timeout: 30_000 });
  // The warm return keeps the user's zoom instead of snapping back to fit.
  await expect.poll(() => readCanvasScale(page), { timeout: 5000 }).toBeCloseTo(1.2, 2);
  expect(backend.state.mapFileRequests).toBe(1);
});

test('mobile 390px tab bar stays vertically stable across tab switches', async ({ page }) => {
  await openNetworksPage(page, { width: 390, height: 844 });
  await page.waitForTimeout(900);
  const tablist = page.getByRole('tablist');
  await expect(tablist).toBeVisible({ timeout: 30_000 });
  const initial = await tablist.boundingBox();

  await page.getByRole('tab', { name: 'Розетки' }).click();
  await page.waitForTimeout(500);
  const afterSockets = await tablist.boundingBox();
  expect(Math.abs(afterSockets.y - initial.y)).toBeLessThan(4);

  await page.getByRole('tab', { name: 'Карта' }).click();
  await page.waitForTimeout(500);
  const afterMaps = await tablist.boundingBox();
  expect(Math.abs(afterMaps.y - initial.y)).toBeLessThan(4);
});

test('midwidth toolbar picker sits above the canvas without horizontal overflow', async ({ page }) => {
  await openNetworksPage(page, { width: 1000, height: 800 });
  await page.getByRole('tab', { name: 'Карта' }).click();
  await expect(page.locator('[data-network-map-canvas="1"] img')).toBeVisible({ timeout: 60_000 });

  const picker = page.locator('[data-map-toolbar-picker="1"]');
  await expect(picker).toBeVisible();
  const pickerBox = await picker.boundingBox();
  const canvasBox = await page.locator('[data-network-map-canvas="1"]').boundingBox();
  expect(pickerBox.y + pickerBox.height).toBeLessThanOrEqual(canvasBox.y + 2);

  // Exactly one visible map select at this breakpoint — no duplicate in the sidebar.
  await expect(page.locator('[role="combobox"]', { hasText: 'Этаж 1' })).toHaveCount(1);

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

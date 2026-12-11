import { test, expect } from '@playwright/test';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

const frontendRoot = fileURLToPath(new URL('..', import.meta.url));
const harnessUrl = '/network-socket-drag-harness.jsx';
const componentUrl = '/src/components/networks/InteractiveMapCanvas.jsx';

let server;
let baseUrl;

function harnessSource() {
  return `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider, createTheme } from '@mui/material/styles';

const imageUrl = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#ddd"/></svg>');
const initialPoints = [
  { id: 1, x_ratio: 0.3, y_ratio: 0.3, patch_panel_port: 'A' },
  { id: 2, x_ratio: 0.3, y_ratio: 0.3, patch_panel_port: 'B' },
  { id: 3, x_ratio: 0.7, y_ratio: 0.6, patch_panel_port: 'C' },
];
const theme = createTheme();
let root;

window.addEventListener('pointerdown', (event) => {
  if (window.mapHarness) window.mapHarness.lastPointerId = event.pointerId;
}, true);

export function mountInteractiveMap(Component, { mobile = false, editable = true, disabled = false } = {}) {
  window.mapHarness = {
    drops: [],
    selects: [],
    errors: [],
    lastPointerId: null,
    getPoints: () => [],
    previewCount: () => document.querySelectorAll('[data-cluster-drag-preview="1"]').length,
  };

  function Harness() {
    const [points, setPoints] = React.useState(() => initialPoints.map((point) => ({ ...point })));
    const [editableState, setEditableState] = React.useState(editable);
    React.useEffect(() => {
      window.mapHarness.getPoints = () => points.map((point) => ({ ...point }));
    }, [points]);
    React.useEffect(() => {
      window.mapHarness.setEditable = (value) => setEditableState(Boolean(value));
    }, []);

    return React.createElement(
      ThemeProvider,
      { theme },
      React.createElement(Component, {
        imageUrl,
        points,
        selectedPointId: null,
        mobile,
        disabled,
        onPointDrop: editableState ? (id, xRatio, yRatio) => {
          window.mapHarness.drops.push({ id, xRatio, yRatio });
          if (typeof id === 'number') {
            setPoints((current) => current.map((point) => (
              point.id === id ? { ...point, x_ratio: xRatio, y_ratio: yRatio } : point
            )));
          }
        } : undefined,
        onPointSelect: (point) => window.mapHarness.selects.push({
          id: point?.id,
          port: point?.patch_panel_port,
        }),
      }),
    );
  }

  root ||= createRoot(document.getElementById('root'));
  root.render(React.createElement(Harness));
}
`;
}

test.beforeAll(async () => {
  server = await createServer({
    configFile: false,
    root: frontendRoot,
    logLevel: 'silent',
    esbuild: { jsx: 'automatic' },
    server: {
      host: '127.0.0.1',
      port: 5297,
      strictPort: false,
    },
    optimizeDeps: {
      include: [
        'react',
        'react-dom/client',
        '@mui/material',
        '@mui/material/styles',
        '@mui/icons-material/Add',
        '@mui/icons-material/Remove',
        '@mui/icons-material/RestartAlt',
      ],
    },
    plugins: [{
      name: 'network-socket-drag-empty-harness',
      resolveId(id) {
        return id === harnessUrl ? id : null;
      },
      load(id) {
        return id === harnessUrl ? harnessSource() : null;
      },
      configureServer(viteServer) {
        viteServer.middlewares.use('/network-socket-drag-harness.html', (request, response) => {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end('<!doctype html><html><body style="margin:0"><div id="root" style="width:min(800px,100vw)"></div></body></html>');
        });
      },
    }],
  });
  await server.listen();
  const address = server.httpServer.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await server?.close();
});

async function mountMap(page, options = {}) {
  await page.goto(`${baseUrl}/network-socket-drag-harness.html`);
  const moduleResponses = [];
  const collectResponse = (response) => {
    if (response.url().startsWith(baseUrl)) {
      moduleResponses.push(`${response.status()} ${response.url()}`);
    }
  };
  page.on('response', collectResponse);
  try {
    await page.evaluate(async ({ harnessUrl: harness, componentUrl: component, options: mountOptions }) => {
      const harnessModule = await import(harness);
      const componentModule = await import(component);
      harnessModule.mountInteractiveMap(componentModule.default, mountOptions);
    }, { harnessUrl, componentUrl, options });
  } catch (error) {
    throw new Error(`${error.message}\nModule responses:\n${moduleResponses.join('\n')}`);
  } finally {
    page.off('response', collectResponse);
  }
  await expect(page.locator('[data-cluster-point-id="1"]')).toBeVisible();
  await page.waitForFunction(() => {
    const image = document.querySelector('img');
    return image?.complete && image.naturalWidth > 0;
  });
  await page.waitForTimeout(120);
}

async function rowCenter(page, id) {
  const box = await page.locator(`[data-cluster-point-id="${id}"]`).boundingBox();
  if (!box) throw new Error(`row ${id} is not visible`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

async function dragRow(page, id, dx, dy) {
  const start = await rowCenter(page, id);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + dx, start.y + dy, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(120);
  return { start, end: { x: start.x + dx, y: start.y + dy } };
}

async function harnessState(page) {
  return page.evaluate(() => ({
    drops: window.mapHarness.drops,
    selects: window.mapHarness.selects,
    points: window.mapHarness.getPoints(),
    previewCount: window.mapHarness.previewCount(),
  }));
}

async function pointerRatios(page, point) {
  return page.evaluate(({ x, y }) => {
    const canvas = document.querySelector('[data-network-map-canvas="1"]');
    const rect = canvas.getBoundingClientRect();
    return {
      xRatio: (x - rect.left) / canvas.clientWidth,
      yRatio: (y - rect.top) / canvas.clientWidth,
    };
  }, point);
}

test('editable cluster rows drag first and second points by their own ids without moving other points', async ({ page }) => {
  await mountMap(page);

  const firstDrag = await dragRow(page, 1, 8, 6);
  const firstExpected = await pointerRatios(page, firstDrag.end);
  let state = await harnessState(page);
  expect(state.drops).toHaveLength(1);
  expect(state.drops[0].id).toBe(1);
  expect(Array.isArray(state.drops[0].id)).toBe(false);
  expect(Math.abs(state.drops[0].xRatio - firstExpected.xRatio)).toBeLessThan(0.002);
  expect(Math.abs(state.drops[0].yRatio - firstExpected.yRatio)).toBeLessThan(0.002);
  expect(state.drops[0].xRatio).toBeGreaterThan(0.25);
  expect(state.drops[0].xRatio).toBeLessThan(0.4);
  expect(state.drops[0].yRatio).toBeGreaterThan(0.25);
  expect(state.drops[0].yRatio).toBeLessThan(0.4);
  expect(state.points.find((point) => point.id === 1).x_ratio).toBeCloseTo(state.drops[0].xRatio, 5);
  expect(state.points.find((point) => point.id === 2)).toMatchObject({ x_ratio: 0.3, y_ratio: 0.3 });
  expect(state.points.find((point) => point.id === 3)).toMatchObject({ x_ratio: 0.7, y_ratio: 0.6 });
  expect(state.previewCount).toBe(0);
  expect(state.selects).toEqual([]);

  const secondDrag = await dragRow(page, 2, 12, 8);
  const secondExpected = await pointerRatios(page, secondDrag.end);
  state = await harnessState(page);
  expect(state.drops).toHaveLength(2);
  expect(state.selects).toEqual([]);
  expect(state.drops.map((drop) => drop.id)).toEqual([1, 2]);
  expect(Math.abs(state.drops[1].xRatio - secondExpected.xRatio)).toBeLessThan(0.002);
  expect(Math.abs(state.drops[1].yRatio - secondExpected.yRatio)).toBeLessThan(0.002);
  expect(state.points.find((point) => point.id === 1).x_ratio).toBeCloseTo(state.drops[0].xRatio, 5);
  expect(state.points.find((point) => point.id === 1).y_ratio).toBeCloseTo(state.drops[0].yRatio, 5);
  expect(state.points.find((point) => point.id === 2).x_ratio).toBeCloseTo(state.drops[1].xRatio, 5);
  expect(state.points.find((point) => point.id === 2).y_ratio).toBeCloseTo(state.drops[1].yRatio, 5);
  expect(state.points.find((point) => point.id === 3)).toMatchObject({ x_ratio: 0.7, y_ratio: 0.6 });
});

test('editable cluster row click selects the hit row point and does not write coordinates', async ({ page }) => {
  await mountMap(page);
  const start = await rowCenter(page, 1);
  await page.mouse.click(start.x, start.y);
  await page.waitForTimeout(120);
  const state = await harnessState(page);
  expect(state.selects).toEqual([{ id: 1, port: 'A' }]);
  expect(state.drops).toEqual([]);
  expect(state.previewCount).toBe(0);
});

test('view-only cluster drag has no preview or movement and click selects the hit row', async ({ page }) => {
  await mountMap(page, { editable: false });
  const clickStart = await rowCenter(page, 1);
  await page.mouse.click(clickStart.x, clickStart.y);
  await page.waitForTimeout(120);
  let state = await harnessState(page);
  expect(state.selects).toEqual([{ id: 1, port: 'A' }]);

  await page.mouse.move(20, 20);
  await page.waitForTimeout(80);
  const before = await rowCenter(page, 1);
  await dragRow(page, 1, 32, 20);
  await page.mouse.move(20, 20);
  await page.waitForTimeout(80);
  const after = await rowCenter(page, 1);
  state = await harnessState(page);
  expect(state.drops).toEqual([]);
  expect(state.previewCount).toBe(0);
  expect(after.x).toBeCloseTo(before.x, 0);
  expect(after.y).toBeCloseTo(before.y, 0);
  expect(state.points.filter((point) => point.id !== 3).map(({ x_ratio, y_ratio }) => [x_ratio, y_ratio])).toEqual([[0.3, 0.3], [0.3, 0.3]]);
});

test('keyboard Enter on a cluster row button selects that precise row without writing', async ({ page }) => {
  await mountMap(page, { editable: false });
  const rowB = page.locator('[data-cluster-point-id="2"]');
  await expect(rowB).toHaveAttribute('aria-label', 'Точка B');
  await rowB.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(120);
  let state = await harnessState(page);
  expect(state.selects).toEqual([{ id: 2, port: 'B' }]);
  expect(state.drops).toEqual([]);

  const rowA = page.locator('[data-cluster-point-id="1"]');
  await rowA.focus();
  await page.keyboard.press(' ');
  await page.waitForTimeout(120);
  state = await harnessState(page);
  expect(state.selects).toEqual([{ id: 2, port: 'B' }, { id: 1, port: 'A' }]);
  expect(state.drops).toEqual([]);
});

test('view-only drag ending outside does not block editable drags after switching modes without remount', async ({ page }) => {
  await mountMap(page, { editable: false });

  const start = await rowCenter(page, 1);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 30, start.y + 20, { steps: 4 });
  await page.mouse.move(6, 6, { steps: 3 });
  await page.mouse.up();
  await page.waitForTimeout(120);
  let state = await harnessState(page);
  expect(state.drops).toEqual([]);
  expect(state.previewCount).toBe(0);

  await page.evaluate(() => window.mapHarness.setEditable(true));
  await page.waitForTimeout(150);

  await dragRow(page, 1, 10, 8);
  state = await harnessState(page);
  expect(state.drops).toHaveLength(1);
  expect(state.drops[0].id).toBe(1);
  expect(Array.isArray(state.drops[0].id)).toBe(false);
});

test('pointer cancellation removes the preview without writing coordinates', async ({ page }) => {
  await mountMap(page);
  const start = await rowCenter(page, 1);
  await page.mouse.move(start.x, start.y);
  await page.waitForTimeout(180);
  const beforeDragGeometry = await page.locator('[data-cluster-point-id="1"]').evaluate((row) => {
    window.draggedClusterRow = row;
    const rect = row.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
  await page.mouse.down();
  await page.mouse.move(start.x + 28, start.y + 20, { steps: 5 });
  await expect(page.locator('[data-cluster-drag-preview="1"]')).toHaveCount(1);
  const duringDragGeometry = await page.locator('[data-cluster-point-id="1"]').evaluate((row) => {
    const rect = row.getBoundingClientRect();
    return {
      sameElement: row === window.draggedClusterRow,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    };
  });
  expect(duringDragGeometry.sameElement).toBe(true);
  expect(duringDragGeometry.x).toBeCloseTo(beforeDragGeometry.x, 0);
  expect(duringDragGeometry.y).toBeCloseTo(beforeDragGeometry.y, 0);
  expect(duringDragGeometry.width).toBeCloseTo(beforeDragGeometry.width, 0);
  expect(duringDragGeometry.height).toBeCloseTo(beforeDragGeometry.height, 0);

  await page.locator('[data-cluster-point-id="1"]').evaluate((row) => {
    const cluster = row.closest('[aria-label^="Кластер:"]');
    cluster.dispatchEvent(new PointerEvent('pointercancel', {
      pointerId: window.mapHarness.lastPointerId,
      bubbles: true,
      cancelable: true,
    }));
  });
  await page.mouse.up();
  await page.waitForTimeout(120);

  const state = await harnessState(page);
  expect(state.drops).toEqual([]);
  expect(state.previewCount).toBe(0);
  expect(state.points.find((point) => point.id === 1)).toMatchObject({ x_ratio: 0.3, y_ratio: 0.3 });
});

test('mobile editable rows keep a 44px hit area and drag the selected row id with real touch input', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 640 });
  await mountMap(page, { mobile: true });
  const { x, y, box } = await rowCenter(page, 2);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.width).toBeGreaterThanOrEqual(44);

  const session = await page.context().newCDPSession(page);
  const dx = 12;
  const dy = 8;
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y, id: 1 }],
  });
  for (let step = 1; step <= 4; step += 1) {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x + (dx * step) / 4, y: y + (dy * step) / 4, id: 1 }],
    });
  }
  await expect(page.locator('[data-cluster-drag-preview="1"]')).toHaveCount(1);
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(150);

  const state = await harnessState(page);
  expect(state.drops).toHaveLength(1);
  expect(state.drops[0].id).toBe(2);
  expect(Array.isArray(state.drops[0].id)).toBe(false);
  expect(state.selects).toEqual([]);
  expect(state.points.find((point) => point.id === 1)).toMatchObject({ x_ratio: 0.3, y_ratio: 0.3 });
  expect(state.points.find((point) => point.id === 3)).toMatchObject({ x_ratio: 0.7, y_ratio: 0.6 });
});

test('mobile view-only rows keep a 44px hit area and a tap still selects the hit row', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 640 });
  await mountMap(page, { mobile: true, editable: false });
  const { x, y, box } = await rowCenter(page, 1);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.width).toBeGreaterThanOrEqual(44);

  await page.mouse.click(x, y);
  await page.waitForTimeout(120);
  const state = await harnessState(page);
  expect(state.selects).toEqual([{ id: 1, port: 'A' }]);
  expect(state.drops).toEqual([]);
});

test('a fresh gesture right after a drag is not swallowed by click suppression', async ({ page }) => {
  await mountMap(page);

  await dragRow(page, 1, 8, 6);
  let state = await harnessState(page);
  expect(state.drops).toHaveLength(1);
  expect(state.selects).toEqual([]);

  // The post-drag suppression window is still open (400ms), but this tap is a
  // genuinely new gesture — its own pointerdown must clear suppression so the
  // click selects the hit row instead of being swallowed.
  const target = await rowCenter(page, 2);
  await page.mouse.click(target.x, target.y);
  await page.waitForTimeout(120);
  state = await harnessState(page);
  expect(state.selects).toEqual([{ id: 2, port: 'B' }]);
  expect(state.drops).toHaveLength(1);
});

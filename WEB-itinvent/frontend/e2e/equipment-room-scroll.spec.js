/* global window, document, localStorage, URL, getComputedStyle */
import { test, expect } from '@playwright/test';

// All API calls and WebSockets are intercepted. These checks can also verify a
// published build without changing production data — nothing here is printed,
// no production service is ever contacted.

const equipment = (count) => Array.from({ length: count }, (_, index) => ({
  ID: index + 1,
  INV_NO: `QR-${String(index + 1).padStart(4, '0')}`,
  SERIAL_NO: `SN-${index + 1}`,
  MODEL_NAME: `Monitor ${index + 1}`,
  TYPE_NAME: 'Monitor',
  BRANCH_NAME: 'QR Branch',
  LOCATION_NAME: 'QR Office',
  OWNER_DISPLAY_NAME: 'Test',
  photo_count: index < 39 ? 1 : 0,
}));
const user = {
  id: 999, username: 'scroll_local_fixture', full_name: 'Scroll Local Fixture', role: 'admin',
  permissions: ['database.read'], about_onboarding_completed_at: '2026-01-01T00:00:00',
  pinned_database: 'ITINVENT', assigned_database: 'ITINVENT', is_active: true,
};
test.use({ serviceWorkers: 'block' });

async function prepare(page, count, viewport = { width: 1366, height: 768 }) {
  const errors = [];
  const items = equipment(count);
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize(viewport);
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.addInitScript(({ user }) => {
    localStorage.setItem('user', JSON.stringify(user));
    localStorage.setItem('selected_database', 'ITINVENT');
    localStorage.setItem('hubit:desktop-handoff', 'never');
  }, { user });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    let body = { items: [], total: 0, pages: 0 };
    if (path.endsWith('/auth/me')) body = user;
    else if (path.includes('/database/current')) body = { id: 'ITINVENT', name: 'Local scroll fixture' };
    else if (path.includes('/database/')) body = { databases: [{ id: 'ITINVENT', name: 'Local scroll fixture' }] };
    else if (path.endsWith('/equipment/all-grouped')) body = { grouped: { 'QR Branch': { 'QR Office': items } }, total: items.length, pages: 1, data_version: 1 };
    else if (path.endsWith('/equipment/current-acts')) body = { items: items.map(item => ({ item_id: item.ID, photo_count: item.photo_count })) };
    else if (path.endsWith('/equipment/by-inv-nos')) body = { equipment: items.slice(0, 10) };
    else if (path.endsWith('/equipment/branches')) body = { branches: ['QR Branch'] };
    else if (path.endsWith('/equipment/types')) body = { types: [] };
    else if (path.endsWith('/equipment/statuses')) body = { statuses: [] };
    else if (path.includes('/inventory/')) body = { items: {} };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/database');
  const branch = page.getByRole('button', { name: /QR Branch/ });
  await expect(branch).toBeVisible();
  if (await branch.getAttribute('aria-expanded') !== 'true') await branch.click();
  const location = page.getByRole('button', { name: /QR Office/ });
  await expect(location).toBeVisible();
  if (await location.getAttribute('aria-expanded') !== 'true') await location.click();
  if (viewport.width > 600) {
    await expect(page.getByRole('table')).toBeVisible();
    await expect(page.locator('tbody tr[tabindex="0"]').first()).toBeVisible();
  }
  // Layout is final only once both room Collapses finish entering — before
  // that the document is still inflating and any scroll clamps near zero.
  await expect(page.locator('#database-branch-0-content.MuiCollapse-entered, #database-location-0-0-content.MuiCollapse-entered')).toHaveCount(2);
  return errors;
}

// Scroll depth inside the room regardless of implementation: the old nested
// scroller is driven directly when present, otherwise the window scrolls.
async function scrollDeepInsideTable(page) {
  const row = page.locator('tbody tr[tabindex="0"]').nth(4);
  await expect(row).toBeVisible();
  const box = await row.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let step = 0; step < 10; step += 1) await page.mouse.wheel(0, 420);
  await page.evaluate(() => {
    const scroller = [...document.querySelectorAll('.MuiTableContainer-root')]
      .find(node => node.scrollHeight - node.clientHeight > 1);
    if (scroller) scroller.scrollTop = 3000;
    else if (window.scrollY < 1200) window.scrollBy(0, 3000);
  });
  await expect.poll(() => page.evaluate(() => {
    const scroller = [...document.querySelectorAll('.MuiTableContainer-root')]
      .find(node => node.scrollHeight - node.clientHeight > 1);
    return scroller ? scroller.scrollTop : window.scrollY;
  })).toBeGreaterThan(500);
}

const tableOverflowProbe = () => {
  const nodes = [...document.querySelectorAll('.MuiTableContainer-root')];
  return nodes.map(node => ({
    vertical: node.scrollHeight - node.clientHeight,
    horizontal: node.scrollWidth - node.clientWidth,
  }));
};

async function expectNoInnerVerticalScroll(page) {
  const probes = await page.evaluate(tableOverflowProbe);
  expect(probes.length).toBeGreaterThan(0);
  for (const probe of probes) expect(probe.vertical).toBeLessThanOrEqual(1);
}

async function expectRowAtBottom(page, invNo) {
  await expect.poll(async () => page.evaluate((wanted) => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    const row = [...document.querySelectorAll('tbody tr[tabindex="0"]')]
      .find(node => node.textContent.includes(wanted));
    if (!row) return false;
    const rect = row.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < window.innerHeight;
  }, invNo)).toBe(true);
}

async function scrollWindowToBottom(page) {
  // prepare() already waited for the room Collapses, so the document height is
  // final; re-scroll inside the poll only because virtualized mounts can shift
  // it once more before settling.
  await expect.poll(async () => page.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    return window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
  })).toBe(true);
}

test('120 rows: photo filter and reset after deep scroll never leave a blank table', async ({ page }) => {
  const errors = await prepare(page, 120);
  await scrollDeepInsideTable(page);

  await page.getByLabel('Фильтр по наличию фото').click();
  await page.getByRole('menuitem', { name: 'С фото (39)' }).click();
  await expect(page.locator('tbody tr[tabindex="0"]')).toHaveCount(39);
  await expect(page.locator('tbody tr[tabindex="0"]').first()).toBeVisible();

  await page.getByTestId('list-filters-reset').click();
  // Regression: rows must actually render wherever the scroll landed — never a
  // blank window of spacers. Then back at the top the first row is reachable.
  await expect.poll(async () => page.evaluate(() => {
    const rows = [...document.querySelectorAll('tbody tr[tabindex="0"]')];
    return rows.filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < window.innerHeight && node.textContent.includes('QR-');
    }).length;
  })).toBeGreaterThan(3);

  await expectNoInnerVerticalScroll(page);

  // Real wheel over the table must move the window — the document is the only scroller.
  const before = await page.evaluate(() => window.scrollY);
  const box = await page.locator('tbody tr[tabindex="0"]').first().boundingBox();
  await page.mouse.move(box.x + box.width / 2, Math.min(Math.max(box.y + 10, 80), 700));
  await page.mouse.wheel(0, 300);
  await expect.poll(() => page.evaluate(() => window.scrollY)).not.toBe(before);

  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.locator('tbody tr[tabindex="0"]', { hasText: 'QR-0001' })).toBeInViewport();

  // Header stays pinned while the window scrolls through the room.
  await page.evaluate(() => {
    const firstRow = document.querySelector('tbody tr[tabindex="0"]');
    const table = firstRow.closest('table');
    window.scrollTo(0, table.getBoundingClientRect().top + window.scrollY + 44 * 30);
  });
  await expect.poll(() => page.evaluate(() => {
    const head = document.querySelector('thead th');
    return head ? head.getBoundingClientRect().top : -999;
  })).toBeGreaterThanOrEqual(0);

  // Last row of the room is reachable through the document scroll.
  await scrollWindowToBottom(page);
  await expect(page.locator('tbody tr[tabindex="0"]', { hasText: 'QR-0120' })).toBeInViewport();
  expect(errors).toEqual([]);
});

test('1000 rows: rapid wheel stays mounted-bounded, selection and sort survive scrolling', async ({ page }) => {
  const errors = await prepare(page, 1000);

  const firstRow = page.locator('tbody tr[tabindex="0"]').first();
  await expect(firstRow).toBeVisible();
  const box = await firstRow.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Rapid wheel burst, then a jump straight to the end of the document.
  for (let step = 0; step < 30; step += 1) await page.mouse.wheel(0, 700);
  await scrollWindowToBottom(page);
  await expectRowAtBottom(page, 'QR-1000');
  // Bounded virtualization: the DOM never mounts the full thousand, but the
  // viewport always has real content — never a blank spacer window.
  await expect.poll(() => page.locator('tbody tr[tabindex="0"]').count()).toBeLessThan(250);
  await expect.poll(async () => page.evaluate(() => {
    const rows = [...document.querySelectorAll('tbody tr[tabindex="0"]')];
    return rows.filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < window.innerHeight;
    }).length;
  })).toBeGreaterThan(3);

  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.locator('tbody tr[tabindex="0"]', { hasText: 'QR-0001' })).toBeInViewport();

  // Select the first row, scroll far away and back: the selection survives.
  const firstCheckbox = page.locator('tbody tr[tabindex="0"]', { hasText: 'QR-0001' }).getByRole('checkbox');
  await firstCheckbox.check();
  await expect(firstCheckbox).toBeChecked();
  await scrollWindowToBottom(page);
  await expectRowAtBottom(page, 'QR-1000');
  await expect.poll(() => page.locator('tbody tr[tabindex="0"]').count()).toBeLessThan(250);
  await page.evaluate(() => window.scrollTo(0, 0));
  const returningCheckbox = page.locator('tbody tr[tabindex="0"]', { hasText: 'QR-0001' }).getByRole('checkbox');
  await expect(returningCheckbox).toBeChecked();

  // Cross the windowing threshold both ways: 1000 rows -> 39 plain rows -> 1000.
  await page.getByLabel('Фильтр по наличию фото').click();
  await page.getByRole('menuitem', { name: 'С фото (39)' }).click();
  await expect(page.locator('tbody tr[tabindex="0"]')).toHaveCount(39);
  await page.getByTestId('list-filters-reset').click();
  await expect.poll(async () => page.evaluate(() => {
    const rows = [...document.querySelectorAll('tbody tr[tabindex="0"]')];
    return rows.filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < window.innerHeight;
    }).length;
  })).toBeGreaterThan(3);
  await expect.poll(() => page.locator('tbody tr[tabindex="0"]').count()).toBeLessThan(250);

  // Sorting by model really reorders (the first click only sets ascending,
  // which matches the fixture order): descending puts the thousandth row on
  // top, ascending brings the first row back — selection survives both.
  await page.evaluate(() => window.scrollTo(0, 0));
  const modelHeader = page.getByRole('columnheader').filter({ hasText: 'Модель' }).getByText('Модель');
  await modelHeader.click();
  await modelHeader.click();
  await expect(page.locator('tbody tr[tabindex="0"]').first()).toContainText('QR-1000');
  await modelHeader.click();
  await expect(page.locator('tbody tr[tabindex="0"]').first()).toContainText('QR-0001');
  const firstAfterSort = page.locator('tbody tr[tabindex="0"]', { hasText: 'QR-0001' }).first();
  await expect(firstAfterSort.getByRole('checkbox')).toBeChecked();
  await scrollWindowToBottom(page);
  await expect.poll(() => page.locator('tbody tr[tabindex="0"]').count()).toBeLessThan(250);
  await expect.poll(async () => page.evaluate(() => {
    const rows = [...document.querySelectorAll('tbody tr[tabindex="0"]')];
    return rows.filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < window.innerHeight;
    }).length;
  })).toBeGreaterThan(3);
  expect(errors).toEqual([]);
});

for (const count of [40, 100, 500]) {
  test(`${count} rows: document scroll only, last row reachable`, async ({ page }) => {
    const errors = await prepare(page, count);
    await expectNoInnerVerticalScroll(page);
    await scrollWindowToBottom(page);
    const lastInv = `QR-${String(count).padStart(4, '0')}`;
    await expect(page.locator('tbody tr[tabindex="0"]', { hasText: lastInv })).toBeInViewport();
    if (count >= 200) {
      await expect.poll(() => page.locator('tbody tr[tabindex="0"]').count()).toBeLessThan(250);
    } else {
      await expect(page.locator('tbody tr[tabindex="0"]')).toHaveCount(count);
    }
    expect(errors).toEqual([]);
  });
}

test('narrow 900px: table scrolls horizontally inside the room, never the page', async ({ page }) => {
  const errors = await prepare(page, 120, { width: 900, height: 768 });
  await expect.poll(() => page.evaluate(() => {
    const node = document.querySelector('.MuiTableContainer-root');
    return node.scrollWidth - node.clientWidth;
  })).toBeGreaterThan(10);
  const overflow = await page.evaluate(() => {
    const node = document.querySelector('.MuiTableContainer-root');
    return {
      overflowX: getComputedStyle(node).overflowX,
      pageHorizontal: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  expect(overflow.overflowX).toMatch(/auto|scroll/);
  expect(overflow.pageHorizontal).toBeLessThanOrEqual(1);

  // Mid-table: the header follows the document scroll even though the
  // horizontal scrollport re-roots CSS sticky.
  await page.evaluate(() => {
    const table = document.querySelector('table');
    window.scrollTo(0, table.getBoundingClientRect().top + window.scrollY + 44 * 40);
  });
  await expect.poll(() => page.evaluate(() => {
    const head = document.querySelector('thead th');
    return head ? head.getBoundingClientRect().top : -999;
  })).toBeGreaterThanOrEqual(0);
  const shellOffset = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;left:0;top:var(--app-shell-top-offset, 0px);visibility:hidden';
    document.querySelector('main').appendChild(probe);
    const value = probe.getBoundingClientRect().top;
    probe.remove();
    return value;
  });
  // With the integrated header and no top banner the shell offset is zero.
  expect(shellOffset).toBeGreaterThanOrEqual(0);
  await expect.poll(() => page.locator('thead th').first()
    .evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(shellOffset, 0);
  // Rows are genuinely visible underneath the pinned header position.
  await expect.poll(async () => page.evaluate(() => {
    const rows = [...document.querySelectorAll('tbody tr[tabindex="0"]')];
    return rows.filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < window.innerHeight;
    }).length;
  })).toBeGreaterThan(3);
  // The header paints above the rows it overlaps, not beneath them.
  const overlay = await page.evaluate(() => {
    const head = document.querySelector('thead th');
    const rect = head.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit ? Boolean(hit.closest('thead')) : false;
  });
  expect(overlay).toBe(true);

  // Horizontal scrolling stays inside the room and header cells keep their
  // column alignment with the body.
  const alignment = await page.evaluate(() => {
    const container = document.querySelector('.MuiTableContainer-root');
    const maxScrollLeft = container.scrollWidth - container.clientWidth;
    container.scrollLeft = maxScrollLeft;
    const headCell = document.querySelector('thead tr').children[2];
    const bodyRow = document.querySelector('tbody tr[tabindex="0"]');
    const bodyCell = bodyRow.children[2];
    return {
      maxScrollLeft,
      scrollLeft: container.scrollLeft,
      headX: headCell.getBoundingClientRect().x,
      bodyX: bodyCell.getBoundingClientRect().x,
    };
  });
  expect(alignment.maxScrollLeft).toBeGreaterThan(10);
  expect(alignment.scrollLeft).toBe(alignment.maxScrollLeft);
  expect(Math.abs(alignment.headX - alignment.bodyX)).toBeLessThan(2);

  await scrollWindowToBottom(page);
  await expect(page.locator('tbody tr[tabindex="0"]', { hasText: 'QR-0120' })).toBeInViewport();
  expect(errors).toEqual([]);
});

test('mobile 390px: card list renders and scrolls with the document', async ({ page }) => {
  const errors = await prepare(page, 60, { width: 390, height: 780 });
  await expect(page.getByText('QR-0001').first()).toBeVisible();
  await scrollWindowToBottom(page);
  await expect(page.getByText('QR-0060', { exact: false }).first()).toBeInViewport();
  expect(errors).toEqual([]);
});

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';


const {
  mockGetDirection,
  mockGetDirectionRequests,
  mockGetDirectionRequest,
  mockHasPermission,
} = vi.hoisted(() => ({
  mockGetDirection: vi.fn(),
  mockGetDirectionRequests: vi.fn(),
  mockGetDirectionRequest: vi.fn(),
  mockHasPermission: vi.fn(() => false),
}));

vi.mock('../components/layout/MainLayout', () => ({
  default: ({ children }) => <div data-testid="main-layout">{children}</div>,
}));
vi.mock('../components/layout/PageShell', () => ({
  default: ({ children }) => <div data-testid="page-shell">{children}</div>,
}));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ hasPermission: mockHasPermission }),
}));
vi.mock('../api/construction', () => ({
  constructionAPI: {
    getDirection: mockGetDirection,
    getDirectionRequests: mockGetDirectionRequests,
    getDirectionRequest: mockGetDirectionRequest,
  },
}));

vi.mock('../api/constructionWork', () => ({
  constructionWorkAPI: {
    read: vi.fn(async () => ({ as_of: '2026-09-08', items: [], sections: [], directions: [], trend: [], summary: { total: 0, completed: 0, overdue: 0, percent: null } })),
    planning: vi.fn(async () => ({
      as_of: '2026-09-08',
      items: [],
      sections: [],
      directions: [],
      trend: [],
      summary: { total: 0, completed: 0, overdue: 0, percent: null },
      week_start: '2026-09-08',
      week_end: '2026-09-14',
      week_version: 0,
      crew_version: 0,
      recorded_ids: [],
      crew_day: {},
      allocated: {},
      month_plans: {},
      month_actual: {},
      month_totals: {},
      weekly_actual: {},
      plan: { targets: [], crews: [], comment: '' },
    })),
    saveWeek: vi.fn(),
    saveSummary: vi.fn(),
    planningHistory: vi.fn(async () => ({ items: [], next_cursor: null })),
  },
}));

import ConstructionDirectionDetail from './ConstructionDirectionDetail';


const GROUP = '11111111-1111-1111-1111-111111111111';

const direction = {
  object_id: 'construction-easi',
  object_name: 'ЕАСИ — единый объект',
  group_ref: GROUP,
  group_name: 'ЕАСИ',
  managed: true,
  object_team: [
    { role_key: 'site_manager', employee_code: 'E-3', full_name: 'Тестов И.И.' },
  ],
  chief_engineer: { role_key: 'chief_project_engineer', employee_code: 'E-2', full_name: 'ГИП Г.Г.' },
  role_history: [],
};

const request = {
  request_ref: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  request_number: 'ЕАСИ-ЭС-188утим',
  group_ref: GROUP,
  warehouse_ref: '33333333-3333-3333-3333-333333333333',
  warehouse_name: 'Склад ЕАСИ',
  stage: { key: 'assigned', label: 'Назначен закупщик' },
  is_active: true,
  overdue: false,
  manager_names: ['Сидоров С.С.'],
  responsible_name: 'Петров П.П.',
  nomenclature_items: [{ name: 'Кабель', quantity: 1, unit: 'шт' }],
  progress_label: '1 позиция',
  journey: [],
};

const listResponse = {
  items: [request],
  next_cursor: null,
  has_more: false,
  total: 1,
  snapshot_id: 'snapshot-1',
  as_of: '2026-09-01T10:00:00Z',
  window_from: '2025-09-01',
  truncated: false,
  warehouse_facets: [{ ref: request.warehouse_ref, name: request.warehouse_name, count: 1, active_count: 1, history_count: 0, overdue_count: 0 }],
  buyer_facets: [{ name: 'Сидоров С.С.', count: 1 }],
  responsible_facets: [{ name: 'Петров П.П.', count: 1 }],
  summary: { total: 1, active: 1, history: 0, overdue: 0 },
  overview: {
    departments: [],
    warehouses: [],
    stages: [{ key: 'assigned', label: 'Назначен закупщик', count: 1 }],
  },
  cache: { state: 'fresh', stale: false, age_seconds: 0 },
};

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="construction-location">{location.pathname}{location.search}</output>;
}

function renderPage(initialPath = `/construction/objects/construction-easi/directions/${GROUP}`) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <ThemeProvider theme={createTheme()}>
        <LocationProbe />
        <Routes>
          <Route path="/construction/objects/:objectId/directions/:groupRef" element={<ConstructionDirectionDetail />} />
          <Route path="/construction/objects/:objectId/directions/:groupRef/requests/:requestRef" element={<ConstructionDirectionDetail />} />
        </Routes>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

describe('ConstructionDirectionDetail', () => {
  beforeEach(() => {
    mockGetDirection.mockReset();
    mockGetDirectionRequests.mockReset();
    mockGetDirectionRequest.mockReset();
    mockHasPermission.mockReturnValue(false);
    mockGetDirection.mockResolvedValue(direction);
    mockGetDirectionRequests.mockResolvedValue(listResponse);
  });

  it('shows native work overview and separate documentation readiness', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'ЕАСИ' })).toBeInTheDocument();
    expect(screen.getByText('ГИП Г.Г.')).toBeInTheDocument();
    expect(screen.getByText('Начальник участка')).toBeInTheDocument();
    expect(screen.getByText('Тестов И.И.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Заявки по этапам' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Распределение активных заявок по этапам: 1' })).toBeInTheDocument();
    expect(screen.queryByText(/Excel-данные пока не подключены/)).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Ход выполненных работ' })).toBeInTheDocument();
    expect(screen.getByText('Ход формирования исполнительной документации')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Ход работ' })).toBeInTheDocument();
    expect(screen.queryByText('Закупщики по активным заявкам')).not.toBeInTheDocument();
    expect(screen.queryByText('Ответственные за заявки')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /импорт/i })).not.toBeInTheDocument();
  });

  it('opens requests tab with stage filter from chart click', async () => {
    renderPage();
    const stageButton = await screen.findByRole('button', { name: /Открыть заявки этапа Назначен закупщик/i });
    fireEvent.click(stageButton);

    expect(await screen.findByLabelText('Этап заявки')).toBeInTheDocument();
    expect(mockGetDirectionRequests).toHaveBeenCalled();
  });

  it('keeps advanced filters collapsed until requested and preserves their values when collapsed', async () => {
    renderPage(`/construction/objects/construction-easi/directions/${GROUP}?tab=requests`);
    const toggle = await screen.findByRole('button', { name: 'Фильтры' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText('Закупщик')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Поиск')).toBeVisible();
    expect(screen.getByLabelText('Этап заявки')).toBeVisible();
    fireEvent.click(toggle);
    expect(await screen.findByLabelText('Закупщик')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Только просроченные' }));
    const activeToggle = screen.getByRole('button', { name: 'Фильтры · 1' });
    fireEvent.click(activeToggle);
    await waitFor(() => expect(screen.queryByLabelText('Закупщик')).not.toBeInTheDocument());
    expect(screen.getByTestId('construction-location')).toHaveTextContent('overdue=1');
    fireEvent.click(activeToggle);
    expect(await screen.findByRole('checkbox', { name: 'Только просроченные' })).toBeChecked();
  });

  it('opens the work tab directly from a selected request', async () => {
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query.includes('min-width:1200px'), media: query, onchange: null,
      addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
    }));
    mockGetDirectionRequest.mockResolvedValue(request);
    try {
      renderPage(`/construction/objects/construction-easi/directions/${GROUP}/requests/${request.request_ref}`);
      const workTab = await screen.findByRole('tab', { name: 'Ход работ' });
      await waitFor(() => expect(mockGetDirectionRequest).toHaveBeenCalled());
      fireEvent.click(workTab);

      expect(await screen.findByRole('heading', { name: 'Ход работ', exact: true })).toBeVisible();
      expect(screen.getByRole('tab', { name: 'Ход работ' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByRole('heading', { name: 'Ход выполненных работ' })).not.toBeInTheDocument();
    } finally {
      matchMedia.mockRestore();
    }
  });

  it('preserves all request filters when automatically selecting a request on a wide screen', async () => {
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query.includes('min-width:1200px'), media: query, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
    }));
    mockGetDirectionRequest.mockResolvedValue(request);
    const params = new URLSearchParams({ tab: 'requests', view: 'history', stage: 'assigned', buyer: 'Сидоров С.С.', responsible: 'Петров П.П.', warehouse: request.warehouse_ref, q: 'Кабель' });
    try {
      renderPage(`/construction/objects/construction-easi/directions/${GROUP}?${params.toString()}`);
      await waitFor(() => expect(screen.getByTestId('construction-location')).toHaveTextContent(`/requests/${request.request_ref}?`));
      const current = new URL(screen.getByTestId('construction-location').textContent, 'https://example.test');
      expect(Object.fromEntries(current.searchParams)).toEqual(Object.fromEntries(params));
    } finally {
      matchMedia.mockRestore();
    }
  });

  it('opens a completed request from the chosen warehouse instead of a previous active request', async () => {
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query.includes('min-width:1200px'), media: query, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    const warehouse = { ref: 'wh-history', name: 'База', count: 1, active_count: 0, history_count: 1 };
    const completed = {
      ...request, warehouse_ref: warehouse.ref, warehouse_name: warehouse.name, is_active: false,
      request_ref: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', request_number: 'База-101',
    };
    mockGetDirectionRequests.mockImplementation(async (_id, _group, { view, warehouseRef }) => ({
      ...listResponse, warehouse_facets: view === 'all' ? [warehouse] : [],
      items: warehouseRef === warehouse.ref ? [completed] : [request],
    }));
    mockGetDirectionRequest.mockResolvedValue(completed);
    try {
      renderPage(`/construction/objects/construction-easi/directions/${GROUP}?tab=supply`);
      const destination = await screen.findByRole('button', { name: 'Открыть заявки склада База' });
      expect(destination).toHaveTextContent('Активно: 0 · завершено: 1');
      fireEvent.click(destination);
      await waitFor(() => {
        const location = screen.getByTestId('construction-location');
        expect(location).toHaveTextContent('warehouse=wh-history');
        expect(location).toHaveTextContent(`/requests/${completed.request_ref}?`);
      });
      expect(mockGetDirectionRequest.mock.calls.some((call) => call[2] === request.request_ref)).toBe(false);
    } finally {
      matchMedia.mockRestore();
    }
  });

  it('keeps the warehouse filter if an earlier refresh finishes after navigation', async () => {
    renderPage(`/construction/objects/construction-easi/directions/${GROUP}?tab=supply`);
    const open = await screen.findByRole('button', { name: 'Открыть заявки склада Склад ЕАСИ' });
    let finish;
    mockGetDirection.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Обновить проект' }));
    fireEvent.click(open);
    expect(await screen.findByLabelText('Склад назначения')).toBeInTheDocument();
    await act(async () => { finish(direction); });
    expect(mockGetDirectionRequests.mock.calls.at(-1)[2].warehouseRef).toBe(request.warehouse_ref);
    expect(screen.getByTestId('construction-location')).toHaveTextContent(`warehouse=${request.warehouse_ref}`);
  });

  it('opens the selected warehouse as a filtered list of requests', async () => {
    renderPage(`/construction/objects/construction-easi/directions/${GROUP}?tab=supply`);
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть заявки склада Склад ЕАСИ' }));
    await waitFor(() => {
      const current = new URL(screen.getByTestId('construction-location').textContent, 'https://example.test');
      expect(current.searchParams.get('tab')).toBe('requests');
      expect(current.searchParams.get('view')).toBe('all');
      expect(current.searchParams.get('warehouse')).toBe(request.warehouse_ref);
    });
    expect(await screen.findByLabelText('Склад назначения')).toBeInTheDocument();
  });

  it('opens the current approver and keeps an earlier rejection in the history only', async () => {
    const approval = {
      status: 'pending', approved: 1, current_roles: ['Начальник участка'],
      steps: [
        { role: 'Руководитель проекта', state: 'approved', decision: 'Согласовано', at: '2026-12-01' },
        { role: 'Начальник участка', state: 'pending', person: '' },
      ],
    };
    const older = { ...approval, current_roles: ['Руководитель проекта'] };
    mockGetDirectionRequests.mockResolvedValue({ ...listResponse, items: [{ ...request, approval: older }] });
    mockGetDirectionRequest.mockResolvedValue({
      ...request, department_name: 'Служба ИТ', approval: {
        ...approval,
        history: [{ role: 'Руководитель проекта', decision: 'Отклонено', comment: 'Нужна спецификация' }],
      },
    });
    renderPage(`/construction/objects/construction-easi/directions/${GROUP}?tab=requests`);
    fireEvent.click(await screen.findByRole('button', { name: /Открыть заявку .*На согласовании · Руководитель проекта/ }));
    const route = await screen.findByRole('region', { name: 'Согласование заявки' });
    expect(route.querySelector('[aria-current="step"]')).toHaveTextContent('Начальник участка');
    expect(route).toHaveTextContent('Согласовано 1 из 2');
    const current = route.querySelector('[aria-current="step"]');
    expect(current).toHaveTextContent('Служба ИТ');
    expect(current).toHaveTextContent('Согласующий не определён в 1С');
    expect(screen.getAllByText('Согласующий не определён в 1С')).toHaveLength(1);
    fireEvent.click(screen.getByText('История согласования · 1'));
    expect(route.querySelector('details[open]')).toHaveTextContent('Отклонено');
    expect(screen.getByText('Нужна спецификация')).toBeVisible();
    expect(route.querySelector('[aria-current="step"]')).toHaveTextContent('Ждём решения');
    fireEvent.click(screen.getByRole('button', { name: 'К заявкам объекта' }));
    expect(await screen.findByRole('button', { name: /Открыть заявку .*На согласовании · Начальник участка/ })).toBeVisible();
  });

  it('shows the named approver instead of the department on a pending step', async () => {
    mockGetDirectionRequest.mockResolvedValue({
      ...request, department_name: 'Служба ИТ',
      approval: { status: 'pending', approved: 0, steps: [
        { role: 'Руководитель подразделения', state: 'pending', person: 'Иванова Анна Петровна' },
      ] },
    });
    renderPage(`/construction/objects/construction-easi/directions/${GROUP}/requests/${request.request_ref}?tab=requests`);
    const route = await screen.findByRole('region', { name: 'Согласование заявки' });
    expect(route.querySelector('[aria-current="step"]')).toHaveTextContent('Иванова Анна Петровна');
    expect(route).not.toHaveTextContent('Служба ИТ');
    expect(route).not.toHaveTextContent('Согласующий не определён в 1С');
  });

  it('does not report an unknown approver when only the summary loaded', async () => {
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query.includes('min-width:1200px'), media: query, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    try {
      const approval = { status: 'pending', approved: 0, current_roles: ['ГИП'], steps: [{ role: 'ГИП', state: 'pending' }] };
      mockGetDirectionRequests.mockResolvedValue({ ...listResponse, items: [{ ...request, approval }] });
      mockGetDirectionRequest.mockRejectedValue(new Error('Ошибка загрузки карточки'));
      renderPage(`/construction/objects/construction-easi/directions/${GROUP}/requests/${request.request_ref}?tab=requests`);
      const route = await screen.findByRole('region', { name: 'Согласование заявки' });
      expect(route).toHaveTextContent('Ждём решения');
      expect(route).not.toHaveTextContent('Согласующий не определён в 1С');
    } finally {
      matchMedia.mockRestore();
    }
  });

  it('retains the live approval when a direct link resolves before the request list', async () => {
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query.includes('min-width:1200px'), media: query, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    try {
      let release;
      const slowList = new Promise(resolve => { release = resolve; });
      mockGetDirectionRequests.mockImplementation((_id, _group, opts) =>
        opts.limit === 1 ? Promise.resolve(listResponse) : slowList);
      mockGetDirectionRequest.mockResolvedValue({
        ...request, approval: { status: 'rejected', approved: 0, steps: [
          { role: 'ГИП', state: 'rejected', decision: 'Отклонено', comment: 'Уточнить объём' },
        ] },
      });
      renderPage(`/construction/objects/construction-easi/directions/${GROUP}/requests/${request.request_ref}?tab=requests`);
      expect(await screen.findByText('Уточнить объём')).toBeVisible();
      await act(async () => { release({
        ...listResponse, items: [{ ...request, approval: { status: 'pending', current_roles: ['ГИП'] } }],
      }); });
      expect(await screen.findByRole('button', { name: /Открыть заявку .*Отклонено · ГИП/ })).toBeVisible();
    } finally {
      matchMedia.mockRestore();
    }
  });

  it('keeps the selected warehouse visible while its filtered result is empty', async () => {
    mockGetDirectionRequests.mockImplementation(async (_id, _group, opts) => (
      opts.limit === 1 ? listResponse : { ...listResponse, items: [], warehouse_facets: [] }
    ));
    renderPage(`/construction/objects/construction-easi/directions/${GROUP}?tab=supply`);
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть заявки склада Склад ЕАСИ' }));
    await screen.findByRole('heading', { name: 'Заявки не найдены' });
    expect(screen.getByRole('combobox', { name: /Склад назначения/ })).toHaveTextContent('Склад ЕАСИ');
  });

  it('selects only from the latest list when reopening requests on a wide screen', async () => {
    const match = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: query.includes('min-width:1200px'), media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    }));
    try {
      const next = { ...request, request_ref: 'cccccccc-cccc-cccc-cccc-cccccccccccc', request_number: 'Новая-22' };
      mockGetDirectionRequest.mockResolvedValueOnce(request).mockResolvedValue(next);
      renderPage(`/construction/objects/construction-easi/directions/${GROUP}?tab=requests`);
      await waitFor(() => expect(mockGetDirectionRequest).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('tab', { name: 'Структура' }));
      const pending = Promise.withResolvers();
      mockGetDirectionRequests.mockReturnValueOnce(pending.promise);
      fireEvent.click(screen.getByRole('tab', { name: 'Заявки' }));
      await act(async () => { pending.resolve({ ...listResponse, items: [next] }); });
      await waitFor(() => expect(mockGetDirectionRequest.mock.calls.map(call => call[2])).toEqual([
        request.request_ref, next.request_ref,
      ]));
      expect(screen.getByTestId('construction-location')).toHaveTextContent('/requests/' + next.request_ref);
    } finally {
      match.mockRestore();
    }
  });

  it('does not reload hidden requests or let their late errors disable the active section', async () => {
    const slow = Promise.withResolvers();
    mockGetDirectionRequests.mockImplementation((_id, _group, opts) =>
      opts.limit === 25 ? slow.promise : Promise.resolve(listResponse));
    renderPage(`/construction/objects/construction-easi/directions/${GROUP}?tab=requests`);
    await screen.findByRole('heading', { name: 'ЕАСИ' });
    fireEvent.click(screen.getByRole('tab', { name: 'Структура' }));
    const refresh = screen.getByRole('button', { name: 'Обновить проект' });
    expect(refresh).toBeEnabled();
    await act(async () => { slow.reject(new Error('Устаревший ответ')); });
    await act(async () => { fireEvent.click(refresh); });
    expect(screen.queryByText('Устаревший ответ')).toBeNull();
    expect(mockGetDirectionRequests).toHaveBeenCalledTimes(1);
    expect(mockGetDirection).toHaveBeenCalledTimes(2);
    mockGetDirectionRequests.mockResolvedValue(listResponse);
    fireEvent.click(screen.getByRole('tab', { name: 'Заявки' }));
    await screen.findByRole('button', { name: /Открыть заявку/ });
    fireEvent.click(screen.getByRole('button', { name: 'Обновить проект' }));
    await waitFor(() => expect(mockGetDirectionRequests.mock.calls.at(-1)[2]).toMatchObject({
      refresh: true, limit: 25, view: 'active',
    }));
    expect(mockGetDirectionRequests).toHaveBeenCalledTimes(3);
  });

  it('loads requests with buyer and responsible filters from URL', async () => {
    renderPage(
      `/construction/objects/construction-easi/directions/${GROUP}?tab=requests&buyer=${encodeURIComponent('Сидоров С.С.')}&responsible=${encodeURIComponent('Петров П.П.')}`,
    );

    await waitFor(() => {
      expect(mockGetDirectionRequests.mock.calls.some((call) => (
        call[2]?.buyer === 'Сидоров С.С.' && call[2]?.responsible === 'Петров П.П.'
      ))).toBe(true);
    });
    expect(await screen.findByLabelText('Закупщик')).toBeInTheDocument();
    expect(screen.getByLabelText('Ответственный за заявку')).toBeInTheDocument();
  });
});

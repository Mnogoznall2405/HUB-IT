import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';


const {
  mockGetObject,
  mockGetObjectRequests,
  mockGetObjectRequest,
  mockHasPermission,
} = vi.hoisted(() => ({
  mockGetObject: vi.fn(),
  mockGetObjectRequests: vi.fn(),
  mockGetObjectRequest: vi.fn(),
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
    getManagement: vi.fn(),
    updateManagedObject: vi.fn(),
    getObject: mockGetObject,
    getObjectRequests: mockGetObjectRequests,
    getObjectRequest: mockGetObjectRequest,
  },
}));

vi.mock('../api/hubTasks', () => ({ default: { getTasks: vi.fn() } }));
import hubTasksAPI from '../api/hubTasks';
import { constructionAPI } from '../api/construction';
import ConstructionObjectDetail from './ConstructionObjectDetail';


const object = {
  id: 'construction-easi',
  name: 'ЕАСИ — единый объект',
  managed: true,
  groups: [
    {
      group_ref: '11111111-1111-1111-1111-111111111111',
      group_name: 'ЕАСИ',
      chief_engineer: { employee_code: 'E-2', full_name: 'ГИП Г.Г.' },
    },
    {
      group_ref: '22222222-2222-2222-2222-222222222222',
      group_name: 'ЕАСИ доп.',
      handed_over: true,
    },
  ],
  team: [
    {
      role_key: 'project_lead',
      employee_code: 'E-1',
      full_name: 'Иванов Иван Иванович',
      position: 'Руководитель проекта',
      department: 'Управление проектами',
    },
  ],
  role_history: [],
};

const listResponse = {
  items: [],
  next_cursor: null,
  has_more: false,
  total: 0,
  snapshot_id: 'snapshot-1',
  as_of: '2026-09-01T10:00:00Z',
  window_from: '2025-09-01',
  truncated: false,
  direction_stats: [
    { group_ref: '11111111-1111-1111-1111-111111111111', group_name: 'ЕАСИ', active: 3, overdue: 1 },
    { group_ref: '22222222-2222-2222-2222-222222222222', group_name: 'ЕАСИ доп.', active: 0, overdue: 0 },
  ],
  summary: { total: 3, active: 3, history: 0, overdue: 1 },
  overview: { departments: [], warehouses: [], stages: [] },
  cache: { state: 'fresh', stale: false, age_seconds: 0 },
};

function renderPage(initialPath = '/construction/objects/construction-easi') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <ThemeProvider theme={createTheme()}>
        <Link to="/construction/objects/other">Другая площадка</Link>
        <Routes>
          <Route path="/construction/objects/:objectId" element={<ConstructionObjectDetail />} />
          <Route path="/construction/objects/:objectId/requests/:requestRef" element={<ConstructionObjectDetail />} />
        </Routes>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

describe('ConstructionObjectDetail', () => {
  beforeEach(() => {
    mockGetObject.mockReset();
    mockGetObjectRequests.mockReset();
    mockGetObjectRequest.mockReset();
    mockHasPermission.mockReset();
    mockHasPermission.mockReturnValue(false);
    mockGetObject.mockResolvedValue(object);
    mockGetObjectRequests.mockResolvedValue(listResponse);
  });

  it('opens the site task list, filters it and links the original Hub task', async () => {
    mockHasPermission.mockImplementation(key => key === 'tasks.read');
    hubTasksAPI.getTasks.mockResolvedValue({ items: [
      { id: 'a', title: 'Проверить поставку', project_id: 'bsbf:' + object.groups[0].group_ref,
        status: 'in_progress', assignee_full_name: 'Петров А.', is_overdue: true },
      { id: 'b', title: 'Сверить акт', project_id: 'bsbf:' + object.groups[1].group_ref, status: 'done' },
    ], total: 2 });
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: 'Задачи' }));
    expect(await screen.findByRole('link', { name: /Проверить поставку.*Петров/ })).toHaveAttribute('href', '/tasks?task=a');
    expect(screen.queryByText('Сверить акт')).toBeNull();
    expect(screen.queryByText('Поставить задачу')).toBeNull();
    fireEvent.click(screen.getByText('Выполнены · 1'));
    expect(screen.getByText('Сверить акт')).toBeInTheDocument();
    expect(screen.queryByText('Проверить поставку')).toBeNull();
  });

  it('shows direction cards including empty direction and does not invent zero readiness', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'ЕАСИ — единый объект' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Проект ЕАСИ$/ })).toHaveAttribute(
      'href',
      '/construction/objects/construction-easi/directions/11111111-1111-1111-1111-111111111111',
    );
    expect(screen.getByRole('link', { name: /Проект ЕАСИ доп\./ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Проект ЕАСИ$/ })).toHaveTextContent('ГИП Г.Г.');
    expect(screen.getByRole('link', { name: /Проект ЕАСИ доп/ })).toHaveTextContent('Сдан');
    expect(screen.getByRole('link', { name: /Проект ЕАСИ доп/ })).not.toHaveTextContent('ГИП Г.Г.');
    expect(screen.getByText('Активных: 3')).toBeInTheDocument();
    expect(screen.getByText('Активных: 0')).toBeInTheDocument();
    expect(screen.queryByText(/готовност/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Закупщики по активным заявкам')).not.toBeInTheDocument();
  });

  it('keeps projects but never reports a false zero for a truncated snapshot', async () => {
    mockGetObjectRequests.mockResolvedValue({ ...listResponse, truncated: true });
    renderPage();
    expect(await screen.findByText(/Сводка неполная/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Проект ЕАСИ доп\./ })).toBeVisible();
    expect(screen.queryByText('Активных: 0')).not.toBeInTheDocument();
  });

  it('keeps HUB structure when 1C counters fail', async () => {
    mockGetObjectRequests.mockRejectedValue({ response: { data: { detail: '1С недоступна' } } });
    renderPage();

    expect(await screen.findByRole('link', { name: /Проект ЕАСИ$/ })).toBeInTheDocument();
    expect(screen.getAllByText(/Счётчики заявок временно недоступны/).length).toBeGreaterThan(0);
    expect(screen.queryByText('Активных: 0')).not.toBeInTheDocument();
  });

  it('shows a saved team even when leaving the project counters before they finish', async () => {
    const slow = Promise.withResolvers();
    const updated = { ...object, team: [{ ...object.team[0], full_name: 'Новый руководитель' }] };
    mockHasPermission.mockImplementation(key => key === 'construction.write');
    mockGetObject.mockResolvedValueOnce(object).mockResolvedValue(updated);
    mockGetObjectRequests.mockResolvedValueOnce(listResponse).mockReturnValueOnce(slow.promise);
    constructionAPI.getManagement.mockResolvedValue({ objects: [object], employees: [] });
    constructionAPI.updateManagedObject.mockResolvedValue(updated);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Настройки площадки' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Сдан · ЕАСИ доп/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить команду' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Структура' }));
    expect(await screen.findByText('Новый руководитель')).toBeVisible();
    await act(async () => { slow.resolve(listResponse); });
    expect(mockGetObject).toHaveBeenCalledTimes(2);
  });

  it('never restores an older site after its interrupted manual refresh', async () => {
    const slow = Promise.withResolvers();
    const other = { ...object, id: 'other', name: 'Вторая площадка' };
    mockGetObject.mockImplementation(async id => id === other.id ? other : object);
    mockGetObjectRequests.mockResolvedValueOnce(listResponse).mockReturnValueOnce(slow.promise);
    renderPage();
    await screen.findByText('Активных: 3');
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(mockGetObjectRequests).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByText('Другая площадка'));
    await screen.findByRole('heading', { name: other.name });
    await act(async () => { slow.resolve(listResponse); });
    expect(screen.getByRole('heading', { name: other.name })).toBeVisible();
    expect(mockGetObject.mock.calls.map(([id]) => id)).toEqual([object.id, other.id]);
  });

  it('redirects legacy request URL to the request direction', async () => {
    mockGetObjectRequest.mockResolvedValue({
      request_ref: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      group_ref: '22222222-2222-2222-2222-222222222222',
    });
    renderPage('/construction/objects/construction-easi/requests/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');

    await waitFor(() => {
      expect(mockGetObjectRequest).toHaveBeenCalled();
    });
  });
});

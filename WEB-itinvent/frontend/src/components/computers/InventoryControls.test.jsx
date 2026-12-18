import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ComputerDiagnostics from './ComputerDiagnostics';
import FleetHealthDialog from './FleetHealthDialog';
import SoftwareStandard from './SoftwareStandard';
import { computersFleetAPI } from '../../api/computersFleet';
import { scanInstallPackagesAPI } from '../../api/scanInstallPackages';

vi.mock('../../api/computersFleet', () => ({
  computersFleetAPI: {
    getCompliance: vi.fn(),
    getHealth: vi.fn(),
    getAutomation: vi.fn(),
    setAutomation: vi.fn(),
    requestRefresh: vi.fn(),
  },
}));
vi.mock('../../api/scanInstallPackages', () => ({
  scanInstallPackagesAPI: { getPackages: vi.fn() },
}));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('Inventory controls', () => {
  it('invalidates an in-flight compliance response as soon as filters change', async () => {
    let finish;
    computersFleetAPI.getCompliance.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<SoftwareStandard scope="selected" canCatalog={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Проверить стандарт' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Точное название программы' }), { target: { value: 'Fixture' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Минимальная версия' }), { target: { value: '1.0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Проверить версии' }));
    await waitFor(() => expect(computersFleetAPI.getCompliance).toHaveBeenCalledTimes(1));
    const signal = computersFleetAPI.getCompliance.mock.calls[0][0].signal;
    fireEvent.change(screen.getByRole('textbox', { name: 'Филиал (точное название, необязательно)' }), { target: { value: 'Тюмень' } });
    expect(signal.aborted).toBe(true);
    await act(async () => {
      finish({ total: 1, items: [{ hostname: 'OLD-RESULT', status: 'compliant' }] });
      await Promise.resolve();
    });
    expect(screen.queryByText(/OLD-RESULT/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Проверить версии' })).toBeEnabled();
    computersFleetAPI.getCompliance.mockResolvedValueOnce({ total: 1, items: [{ hostname: 'NEW-RESULT', status: 'constructor' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Проверить версии' }));
    expect(await screen.findByText(/NEW-RESULT.*Нет данных/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Минимальная версия' }), { target: { value: '2.0' } });
    expect(screen.queryByText(/NEW-RESULT/)).not.toBeInTheDocument();
  });

  it('allows an administrator to confirm an available changed assignment', async () => {
    computersFleetAPI.getAutomation.mockResolvedValue({ enabled: true, available: true, needs_review: true });
    computersFleetAPI.setAutomation.mockResolvedValue({ enabled: true, available: true, needs_review: false });
    render(<MemoryRouter><ComputerDiagnostics pc={{ mac_address: 'AA-BB-CC-00-00-01' }} scope="selected" admin onRefresh={vi.fn()} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Автозадачи' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить привязку' }));
    await waitFor(() => expect(computersFleetAPI.setAutomation).toHaveBeenCalledWith('AA-BB-CC-00-00-01', 'selected', true, expect.any(AbortSignal)));
  });

  it('does not reconfirm an unavailable assignment but permits disabling it', async () => {
    computersFleetAPI.getAutomation.mockResolvedValue({ enabled: true, available: false, needs_review: true });
    computersFleetAPI.setAutomation.mockResolvedValue({ enabled: false, available: false });
    render(<MemoryRouter><ComputerDiagnostics pc={{ mac_address: 'AA-BB-CC-00-00-01' }} scope="selected" admin onRefresh={vi.fn()} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Автозадачи' }));
    const toggle = await screen.findByRole('checkbox', { name: 'Автозадачи по диску и памяти' });
    expect(screen.getByRole('button', { name: 'Применить' })).toBeDisabled();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Применить' }));
    await waitFor(() => expect(computersFleetAPI.setAutomation).toHaveBeenCalledWith('AA-BB-CC-00-00-01', 'selected', false, expect.any(AbortSignal)));
  });

  it('shows Windows statuses without claiming network connectivity and lazily renders history', () => {
    const pc = {
      mac_address: 'AA-BB-CC-00-00-01',
      diagnostics: { disk_forecast: { days_left: 10, gb_per_day: 1, days_observed: 8 } },
      hardware_passport: {
        batteries: [{ name: 'Battery', status: 2 }],
        printers: [{ name: 'Printer A', offline: true, status: 3 }, { name: 'Printer B', offline: false, status: 2 }],
      },
      recent_changes: [{ change_types: ['system'] }],
      resource_history: [{ at: 1710100000, free_gb: 12 }],
    };
    render(<MemoryRouter><ComputerDiagnostics pc={pc} scope="selected" onRefresh={vi.fn()} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Оборудование', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Принтеры', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Учёт и изменения', exact: true }));
    const printerA = screen.getByText('Printer A').closest('li');
    const printerB = screen.getByText('Printer B').closest('li');
    expect(printerA).not.toBeNull();
    expect(printerB).not.toBeNull();
    expect(within(printerA).getByText(/автономный режим.*готов/)).toBeInTheDocument();
    expect(within(printerB).getByText(/неизвестно/)).toBeInTheDocument();
    expect(within(printerB).queryByText(/в сети/)).not.toBeInTheDocument();
    expect(screen.getByText('Battery')).toBeInTheDocument();
    expect(screen.getByText(/питание от сети/)).toBeInTheDocument();
    expect(screen.getByText(/дней наблюдений: 8/)).toBeInTheDocument();
    expect(screen.getByText(/конфигурация ПК/)).toBeInTheDocument();
    expect(screen.queryByRole('cell', { name: '12' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'История ресурсов', exact: true }));
    expect(screen.getByRole('cell', { name: '12' })).toBeInTheDocument();
  });

  it('loads a bounded fleet and excludes current agents from rollout filtering', async () => {
    computersFleetAPI.getHealth.mockResolvedValue({
      problems: [], rollout: { target: '1.4.30', channels: { current: 1 }, items: [] },
    });
    render(<FleetHealthDialog open scope="selected" onClose={vi.fn()} />);
    const heading = await screen.findByRole('button', { name: /Подготовка обновления/ });
    expect(computersFleetAPI.getHealth).toHaveBeenCalledWith(expect.objectContaining({ scope: 'selected', limit: 2000 }));
    fireEvent.click(heading);
    expect(screen.getByText('По выбранному каналу нет строк.')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Канал обновления' }));
    expect(screen.queryByRole('option', { name: 'Актуальные' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Миграция Python' })).toBeInTheDocument();
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import EquipmentTab, { calcRowHeight } from './EquipmentTab';

const widths = {
  ip: { w: 135 },
  mac: { w: 160 },
  name: { w: 200 },
  fio: { w: 200 },
};

const makePorts = (count) => Array.from({ length: count }, (_, index) => ({
  id: index + 1,
  patch_panel_port: `PP-${index + 1}`,
  device_code: 'SW-01',
  port_name: `p${index + 1}`,
  location_code: 'Офис',
  vlan_raw: '10',
  endpoint_ip_raw: '10.0.0.1',
  endpoint_mac_raw: 'AA:BB:CC:00:00:01',
  endpoint_name_raw: '',
  fio: '',
}));

const equipmentProps = (ports) => ({
  isMobile: false,
  canEdit: false,
  isBranchWidePortSearch: false,
  selectedBranch: null,
  devices: [],
  devicePortCounts: new Map(),
  selectedDeviceId: null,
  selectedDevice: null,
  matchedDeviceIds: new Set(),
  matchedDevicePortCount: new Map(),
  portSearch: '',
  setPortSearch: vi.fn(),
  displayedPorts: ports,
  branchPortLoading: false,
  editingPortId: null,
  portDraft: {},
  portSaving: false,
  socketAutocompleteOpen: false,
  setSocketAutocompleteOpen: vi.fn(),
  socketAutocompleteOptions: [],
  socketKey: (value) => String(value || '').trim().toLowerCase(),
  openCreateDeviceDialog: vi.fn(),
  openEditDeviceDialog: vi.fn(),
  setSelectedDeviceId: vi.fn(),
  setDeviceChipRef: vi.fn(),
  handlePortRowClick: vi.fn(),
  startEditPort: vi.fn(),
  cancelEditPort: vi.fn(),
  updatePortDraftField: vi.fn(),
  savePortEdit: vi.fn(),
  setSelectedSocketId: vi.fn(),
});

const bodyRows = (container) => Array.from(container.querySelectorAll('tbody tr'))
  .filter((row) => row.querySelectorAll('td').length > 1);
const bottomSpacerHeight = (container) => {
  const rows = Array.from(container.querySelectorAll('tbody tr'));
  const cell = rows[rows.length - 1]?.querySelector('td');
  return Number.parseFloat((cell ? window.getComputedStyle(cell).height : '') || '0');
};
const scrollable = (container) => container.querySelector('.MuiTableContainer-root');

beforeEach(() => {
  window.localStorage.clear();
  window.matchMedia = vi.fn().mockImplementation((query) => ({
    matches: !query.includes('max-width'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
});

describe('equipment table row height and virtualization', () => {
  it('calculates row height only from rendered copyable columns', () => {
    const port = {
      endpoint_ip_raw: '10.10.10.10 10.10.10.11 10.10.10.12 10.10.10.13 10.10.10.14',
      endpoint_mac_raw: 'AA:BB:CC:00:00:01',
      endpoint_name_raw: 'HOST-1',
      fio: 'Иванов И. И.',
    };
    const withIp = calcRowHeight(port, widths, 'comfortable', ['ip', 'mac', 'name', 'fio']);
    const withoutIp = calcRowHeight(port, widths, 'comfortable', ['mac', 'name', 'fio']);
    const compactWithoutIp = calcRowHeight(port, widths, 'compact', ['mac', 'name', 'fio']);

    expect(withoutIp).toBeLessThan(withIp);
    expect(compactWithoutIp).toBeLessThan(withoutIp);
    expect(calcRowHeight(port, widths, 'comfortable', ['port', 'pp'])).toBe(48);
  });

  it.each([120, 500, 1000])('virtualizes %i ports instead of mounting every row', (count) => {
    const { container, unmount } = render(<EquipmentTab {...equipmentProps(makePorts(count))} />);
    const renderedRows = bodyRows(container).length;

    expect(renderedRows).toBeGreaterThan(8);
    expect(renderedRows).toBeLessThan(count);
    expect(screen.getByText('p1')).toBeInTheDocument();
    unmount();
  });

  it('keeps the correct tail rows reachable after scrolling a 1000-port table', async () => {
    const { container } = render(<EquipmentTab {...equipmentProps(makePorts(1000))} />);
    const scroller = scrollable(container);
    expect(scroller).toBeTruthy();

    Object.defineProperty(scroller, 'scrollTop', { value: 100000, writable: true, configurable: true });
    fireEvent.scroll(scroller);

    await waitFor(() => expect(screen.getByText('p1000')).toBeInTheDocument());
    expect(screen.queryByText('p1')).not.toBeInTheDocument();
  });

  it('recomputes virtual heights after hiding a column and changing density', async () => {
    const ports = makePorts(120);
    ports[119] = {
      ...ports[119],
      endpoint_ip_raw: Array.from({ length: 24 }, (_, index) => `10.10.10.${index + 1}`).join(' '),
    };
    const { container } = render(<EquipmentTab {...equipmentProps(ports)} />);
    const initialHeight = bottomSpacerHeight(container);
    expect(initialHeight).toBeGreaterThan(4500);

    fireEvent.click(screen.getByRole('button', { name: 'Настроить видимость столбцов' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'IP-адрес' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    const withoutIpHeight = bottomSpacerHeight(container);
    expect(withoutIpHeight).toBeLessThan(initialHeight);

    fireEvent.click(screen.getByRole('button', { name: 'Компактная' }));
    const compactHeight = bottomSpacerHeight(container);
    expect(compactHeight).toBeLessThan(withoutIpHeight);

    const scroller = scrollable(container);
    Object.defineProperty(scroller, 'scrollTop', { value: 100000, writable: true, configurable: true });
    fireEvent.scroll(scroller);
    await waitFor(() => expect(screen.getByText('p120')).toBeInTheDocument());
  });
});

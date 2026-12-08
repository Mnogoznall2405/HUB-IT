import { describe, expect, it } from 'vitest';
import { buildUnifiedSearchOptions } from './UnifiedNetworkSearch';

const sockets = [
  { id: 1, socket_code: '1/01', fio: 'Петров Б. Г.', device_code: 'ASW-P19-1', port_name: 'Gi1/0/1', endpoint_ip_raw: '10.103.21.21' },
  { id: 2, socket_code: '1/02', fio: 'Сидоров В. Ж.', device_code: 'ASW-P19-1', port_name: 'Gi1/0/2', endpoint_ip_raw: '10.103.21.22' },
];

const allBranchPorts = [
  { id: 11, device_id: 100, device_code: 'ASW-P19-1', port_name: 'Gi1/0/1', patch_panel_port: '1/01', fio: 'Петров Б. Г.', endpoint_ip_raw: '10.103.21.21', endpoint_mac_raw: '02:10:800:00:01:07' },
  { id: 12, device_id: 100, device_code: 'ASW-P19-1', port_name: 'Gi1/0/2', patch_panel_port: '1/02', endpoint_name_raw: 'TMN-HR-1002' },
];

const devices = [
  { id: 100, device_code: 'ASW-P19-1', device_type: 'switch', ip_address: '10.103.0.11' },
  { id: 101, device_code: 'ASW-P19-2', device_type: 'switch' },
];

describe('buildUnifiedSearchOptions', () => {
  it('returns no options below the minimum query length', () => {
    expect(buildUnifiedSearchOptions({ query: 'п', allBranchPorts, sockets, devices })).toEqual([]);
    expect(buildUnifiedSearchOptions({ query: '', allBranchPorts, sockets, devices })).toEqual([]);
  });

  it('finds a socket and a port by employee name', () => {
    const options = buildUnifiedSearchOptions({ query: 'петров', allBranchPorts, sockets, devices });
    const kinds = options.map((option) => option.kind);
    expect(kinds).toContain('socket');
    expect(kinds).toContain('port');
    const socketOption = options.find((option) => option.kind === 'socket');
    expect(socketOption.objectId).toBe(1);
    expect(socketOption.primary).toBe('1/01');
  });

  it('finds a port by endpoint ip and keeps socket results ordered first', () => {
    const options = buildUnifiedSearchOptions({ query: '10.103.21.21', allBranchPorts, sockets, devices });
    expect(options.length).toBeGreaterThan(0);
    expect(options[0].kind).toBe('socket');
    expect(options.some((option) => option.kind === 'port' && option.objectId === 11)).toBe(true);
  });

  it('finds a device by device code', () => {
    const options = buildUnifiedSearchOptions({ query: 'asw-p19-2', allBranchPorts, sockets, devices });
    expect(options.some((option) => option.kind === 'device' && option.objectId === 101)).toBe(true);
  });

  it('matches mac addresses case-insensitively', () => {
    const options = buildUnifiedSearchOptions({ query: '02:10:800', allBranchPorts, sockets, devices });
    expect(options.some((option) => option.kind === 'port' && option.objectId === 11)).toBe(true);
  });

  it('limits results per group', () => {
    const manySockets = Array.from({ length: 20 }, (_, index) => ({
      id: index + 1,
      socket_code: `9/${index}`,
      fio: 'Иванов',
    }));
    const options = buildUnifiedSearchOptions({ query: 'иванов', allBranchPorts: [], sockets: manySockets, devices: [] });
    expect(options.filter((option) => option.kind === 'socket').length).toBeLessThanOrEqual(6);
  });
});

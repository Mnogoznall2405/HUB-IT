import apiClient from './client';
import { getHubAbsences } from './hubApi';

jest.mock('./client', () => ({ __esModule: true, default: { get: jest.fn() } }));

it('keeps the dashboard ZUP priority without dropping namesakes within the same source', async () => {
  const zup = [
    { id: 'zup:1', display_name: 'Павлов Иван', department: 'Отдел продаж' },
    { id: 'zup:2', display_name: 'Павлов Иван', department: 'Логистика' },
  ];
  const manual = { id: 8, display_name: 'Соколова Ольга' };
  jest.mocked(apiClient.get).mockResolvedValueOnce({
    data: { zup_items: zup, items: [{ id: 7, display_name: ' павлов ИВАН ' }, manual] },
  });
  const { signal } = new AbortController();
  await expect(getHubAbsences('2026-12-27', signal)).resolves.toEqual([...zup, manual]);
  expect(apiClient.get).toHaveBeenCalledWith('/hub/absences', { params: { on: '2026-12-27', limit: 500 }, signal });
});

import { act, renderHook } from '@testing-library/react-native';
import apiClient from '../../api/client';
import { showNativeToast } from '../../components/nativeToast';
import { useThreadSearch } from './useThreadSearch';

jest.mock('../../api/client', () => ({ __esModule: true, default: { get: jest.fn() } }));
jest.mock('../../components/nativeToast', () => ({ showNativeToast: jest.fn() }));

const get = jest.mocked(apiClient.get);
const hit = (n: number) => ({ id: 'm' + n, conversation_id: 'thread', body: 'результат ' + n });
const firstPage = {
  data: { items: Array.from({ length: 20 }, (_, i) => hit(i + 1)), has_more: true, total_count: 22 },
};

async function setup() {
  const view = await renderHook(() => useThreadSearch({
    conversationId: 'thread', userId: 7, offlineMode: false,
    mountedRef: { current: true }, accumulatedMessagesRef: { current: [] }, messages: [],
  }));
  await act(async () => {
    view.result.current.setSearchOpen(true);
    view.result.current.setSearchQuery(' результат ');
  });
  get.mockResolvedValueOnce(firstPage);
  await act(async () => { await view.result.current.runSearch(new Date(2026, 2, 29)); });
  return view.result;
}

beforeEach(() => { jest.clearAllMocks(); });

it('retries the same day and query after a failure, focusing the first new hit once at the page boundary', async () => {
  const result = await setup();
  const focus = jest.fn();
  await act(async () => { result.current.setResultIndex(19); });
  expect(get).toHaveBeenCalledTimes(1);
  expect(result.current.totalCount).toBe(22);
  get.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { await result.current.loadMore(focus); });
  expect(showNativeToast).toHaveBeenCalled();
  expect(result.current.resultIndex).toBe(19);
  expect(result.current.searchResults).toHaveLength(20);
  expect(focus).not.toHaveBeenCalled();
  get.mockResolvedValueOnce({ data: { items: [hit(20), hit(21), hit(22)], has_more: false, total_count: null } });
  await act(async () => { await Promise.all([result.current.loadMore(focus), result.current.loadMore(focus)]); });
  expect(get).toHaveBeenCalledTimes(3);
  const firstParams = get.mock.calls[0][1]?.params;
  expect(firstParams).toMatchObject({ q: 'результат', created_from: expect.any(String), created_to: expect.any(String) });
  expect(get.mock.calls[2][1]?.params).toEqual(Object.assign({}, firstParams, { before_message_id: 'm20' }));
  expect(focus).toHaveBeenCalledTimes(1);
  expect(focus).toHaveBeenCalledWith(expect.objectContaining({ id: 'm21' }), 20);
  expect(result.current.searchResults).toHaveLength(22);
  expect(result.current.hasMore).toBe(false);
});

it('ignores a late next page after clearing the day and running a different search', async () => {
  const result = await setup();
  const focus = jest.fn();
  let release!: () => void;
  get.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ data: { items: [hit(21)], has_more: true } });
  }));
  let pending!: Promise<void>;
  await act(async () => { pending = result.current.loadMore(focus); });
  await act(async () => { result.current.clearDay(); });
  get.mockResolvedValueOnce({ data: { items: [hit(90)], has_more: false } });
  await act(async () => { await result.current.runSearch(); });
  await act(async () => { release(); await pending; });
  expect(result.current.searchResults.map(item => item.id)).toEqual(['m90']);
  expect(result.current.hasMore).toBe(false);
  expect(focus).not.toHaveBeenCalled();
});

it('keeps already loaded hits if the server returns a repeated cursor', async () => {
  const result = await setup();
  get.mockResolvedValueOnce(firstPage);
  await act(async () => { await result.current.loadMore(); });
  expect(showNativeToast).toHaveBeenCalled();
  expect(result.current.searchResults).toHaveLength(20);
  expect(result.current.searching).toBe(false);
});

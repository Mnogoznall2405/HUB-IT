import { getConversationPage, getMessagesPage } from '../api/chatApi';
import { getTasksPage } from '../api/taskApi';
import type { ChatConversationPage } from '../api/types';
import { readNativeCollectionSnapshot, writeNativeCollectionSnapshot, writeNativeSnapshot } from '../cache/nativeSnapshotCache';
import { scheduleNativeChatThreadSnapshotWrite } from '../chat/nativeChatThreadHistory';
import { recordNativeOfflineCoverageSuccess, recordNativeOfflineCoverageFailure } from './nativeOfflineCoverage';
import { prepareNativeOfflineData, type PreparationOptions } from './nativeOfflinePreparation';
let mockGeneration = 0;
jest.mock('../auth/tokenStore', () => ({ ...jest.requireActual('../auth/tokenStore'), getSessionGeneration: () => mockGeneration }));
jest.mock('../api/taskApi', () => ({ getTasksPage: jest.fn() }));
jest.mock('../api/chatApi', () => ({
  getConversationPage: jest.fn(),
  listChatFolders: jest.fn(async () => ({ items: [] })),
  getMessagesPage: jest.fn(async () => ({ items: [] })),
}));
jest.mock('../chat/nativeChatThreadHistory', () => ({
  getNativeChatThreadHistoryGeneration: () => 1,
  scheduleNativeChatThreadSnapshotWrite: jest.fn(),
}));
jest.mock('../cache/nativeSnapshotCache', () => ({
  ...jest.requireActual('../cache/nativeSnapshotCache'),
  readNativeCollectionSnapshot: jest.fn(async () => null),
  readNativeSnapshot: jest.fn(async () => null),
  writeNativeSnapshot: jest.fn(async () => true),
  writeNativeCollectionSnapshot: jest.fn(async () => true),
}));
jest.mock('./nativeOfflineCoverage', () => ({ recordNativeOfflineCoverageSuccess: jest.fn(async () => true), recordNativeOfflineCoverageFailure: jest.fn(async () => true) }));
jest.mock('../diagnostics/diagnostics', () => ({ recordSnapshotFailure: jest.fn(async () => undefined) }));
const options: PreparationOptions = { userId: 17, isAdmin: false, dashboard:false, feed:false,tasks:true,mail:false,docflow:false,addressBook:false,database:false,myFiles:false,companyStructure:false };
const api = jest.mocked(getTasksPage);
const write = jest.mocked(writeNativeCollectionSnapshot);
function pages(total: number, failAt = -1) {
 api.mockImplementation(async (request) => {
  const offset = request?.offset || 0;
  if(offset === failAt) throw new Error('network unavailable');
  return { items:Array.from({length:Math.min(200,total-offset)},(_,i)=>({id:String(offset+i+1)})),offset,limit:200,total } as Awaited<ReturnType<typeof getTasksPage>>;
 });
}
function lengths() { return write.mock.calls.map(call => (call[3] as {page:{items:unknown[]}}).page.items.length); }
beforeEach(()=>{ jest.clearAllMocks(); mockGeneration++; write.mockResolvedValue(true); });
it('writes geometric checkpoints and the last page',async()=>{
 pages(2000); await prepareNativeOfflineData(options);
 expect(lengths()).toEqual([200,400,800,1600,2000]);
 expect(api).toHaveBeenCalledTimes(10);
 expect(recordNativeOfflineCoverageSuccess).toHaveBeenCalledWith(17,'tasks',expect.objectContaining({loaded:2000,status:'complete'}));
});
it('flushes every successfully fetched page before reporting network failure',async()=>{
 pages(2000,600); const result=await prepareNativeOfflineData(options);
 expect(lengths()).toEqual([200,400,600]);
 expect(result.failedModules).toHaveLength(1);
 expect(recordNativeOfflineCoverageFailure).toHaveBeenCalled();
});
it('reports only persisted coverage if a checkpoint cannot be stored',async()=>{
 pages(2000); write.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
 await prepareNativeOfflineData(options);
 expect(lengths()).toEqual([200,400,800]);
 expect(recordNativeOfflineCoverageSuccess).toHaveBeenCalledWith(17,'tasks',expect.objectContaining({loaded:400,status:'partial'}));
});
it('retains initial storage failure semantics',async()=>{
 pages(1000); write.mockResolvedValueOnce(false);
 const result=await prepareNativeOfflineData(options);
 expect(result.failedModules).toHaveLength(1); expect(api).toHaveBeenCalledTimes(1);
});
it('shares concurrent identical preparations but preserves caller progress',async()=>{
 pages(1000); const a=jest.fn(),b=jest.fn();
 await Promise.all([prepareNativeOfflineData(options,a),prepareNativeOfflineData(options,b)]);
 expect(api).toHaveBeenCalledTimes(5); expect(lengths()).toEqual([200,400,800,1000]);
 expect(a).toHaveBeenLastCalledWith(expect.objectContaining({status:'completed'}));
 expect(b).toHaveBeenLastCalledWith(expect.objectContaining({status:'completed'}));
});
it('does not share preparations with different access scopes',async()=>{
 pages(200); await Promise.all([prepareNativeOfflineData(options),prepareNativeOfflineData({...options,isAdmin:true})]);
 expect(api).toHaveBeenCalledTimes(2);
});
it('lets a manual preparation finish when the joined automatic pass is cancelled', async () => {
  pages(200);
  const controller = new AbortController();
  const automatic = prepareNativeOfflineData({ ...options, signal: controller.signal });
  const manual = prepareNativeOfflineData(options);
  controller.abort();
  await automatic;
  expect((await manual).failedModules).toEqual([]);
  expect(lengths()).toEqual([200]);
  expect(recordNativeOfflineCoverageFailure).not.toHaveBeenCalled();
});
it('does not write or fetch later pages after session invalidation',async()=>{
 pages(1000); const implementation=api.getMockImplementation()!;
 api.mockImplementationOnce(async request=>{const page=await implementation(request); mockGeneration++; return page;});
 const result=await prepareNativeOfflineData(options);
 expect(write).not.toHaveBeenCalled(); expect(api).toHaveBeenCalledTimes(1);
 expect(recordNativeOfflineCoverageFailure).not.toHaveBeenCalled(); expect(recordNativeOfflineCoverageSuccess).not.toHaveBeenCalled();
 expect(result.failedModules).toHaveLength(1);
});

describe('manual Chat preparation', () => {
  const chat = { ...options, tasks: false, chat: true };
  const fetchPage = jest.mocked(getConversationPage);
  const read = jest.mocked(readNativeCollectionSnapshot);
  const writes = () => write.mock.calls.map(call => call[3] as ChatConversationPage);
  function page(offset: number, next: string | null): ChatConversationPage {
    return {
      items: Array.from({ length: 200 }, (_, i) => ({ id: String(offset + i), title: 'fresh' })),
      has_more: next !== null,
      next_cursor: next,
    };
  }
  beforeEach(() => {
    read.mockResolvedValue(null);
    fetchPage.mockImplementation(async request => {
      const offset = Number(request?.cursor || 0);
      return page(offset, offset < 1800 ? String(offset + 200) : null);
    });
  });

  it.each([false, true])('bounds writes for 2000 chats (complete cache: %s)', async complete => {
    if (complete) read.mockResolvedValue({
      savedAt: 10,
      data: { items: Array.from({ length: 2000 }, (_, i) => ({ id: String(i) })), has_more: false, next_cursor: null },
    });
    await prepareNativeOfflineData(chat);
    expect(fetchPage).toHaveBeenCalledTimes(10);
    const snapshots = writes();
    const written = snapshots.reduce((n, snapshot) => n + snapshot.items.length, 0);
    expect(written).toBeLessThanOrEqual(complete ? 4000 : 5000);
    if (complete) expect(snapshots.every(snapshot => !snapshot.has_more && snapshot.items.length === 2000)).toBe(true);
    const last = snapshots[snapshots.length - 1];
    expect(last.items).toHaveLength(2000);
    expect(last.items[1999]).toEqual({ id: '1999', title: 'fresh' });
    expect(recordNativeOfflineCoverageSuccess).toHaveBeenCalledWith(17, 'chat', expect.objectContaining({
      loaded: 2000, status: 'complete',
    }));
  });

  it('flushes pending updates into the complete catalog on network failure', async () => {
    read.mockResolvedValue({ savedAt: 10, data: page(1000, null) });
    fetchPage.mockResolvedValueOnce(page(0, 'a')).mockResolvedValueOnce(page(200, 'b'))
      .mockResolvedValueOnce(page(400, 'c')).mockRejectedValueOnce(new Error('offline'));
    expect((await prepareNativeOfflineData(chat)).failedModules).toEqual(['Chat']);
    const last = writes().pop()!;
    expect(last.has_more).toBe(false);
    expect(last.items).toHaveLength(800);
    expect(last.items.map(item => item.id)).toEqual(expect.arrayContaining(['599', '1199']));
    expect(recordNativeOfflineCoverageSuccess).not.toHaveBeenCalled();
  });

  it('flushes unique items as partial when the cursor loops', async () => {
    fetchPage.mockResolvedValueOnce(page(0, 'a')).mockResolvedValueOnce(page(200, 'b'))
      .mockResolvedValueOnce(page(399, 'a'));
    await prepareNativeOfflineData(chat);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(writes().pop()!.items).toHaveLength(599);
    expect(recordNativeOfflineCoverageSuccess).toHaveBeenCalledWith(17, 'chat', expect.objectContaining({
      loaded: 599, status: 'partial',
    }));
  });

  it('stops on initial storage failure and reports only persisted items after a later refusal', async () => {
    write.mockResolvedValueOnce(false);
    expect((await prepareNativeOfflineData(chat)).failedModules).toEqual(['Chat']);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(recordNativeOfflineCoverageSuccess).not.toHaveBeenCalled();

    write.mockClear().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await prepareNativeOfflineData(chat);
    expect(write).toHaveBeenCalledTimes(2);
    expect(recordNativeOfflineCoverageSuccess).toHaveBeenCalledWith(17, 'chat', expect.objectContaining({
      loaded: 200, status: 'partial', total: null,
    }));
  });

  it('does not count a refused final flush or retry a throwing checkpoint', async () => {
    fetchPage.mockResolvedValueOnce(page(0, 'a')).mockResolvedValueOnce(page(200, 'b'))
      .mockResolvedValueOnce(page(400, null));
    write.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await prepareNativeOfflineData(chat);
    expect(recordNativeOfflineCoverageSuccess).toHaveBeenCalledWith(17, 'chat', expect.objectContaining({
      loaded: 400, status: 'partial', total: null,
    }));
    write.mockClear().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('storage'));
    expect((await prepareNativeOfflineData(chat)).failedModules).toEqual(['Chat']);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('does not flush a pending page or start threads after a session change', async () => {
    fetchPage.mockResolvedValueOnce(page(0, 'a')).mockResolvedValueOnce(page(200, 'b'))
      .mockResolvedValueOnce(page(400, 'c')).mockImplementationOnce(async () => {
        mockGeneration++;
        throw new Error('offline');
      });
    await prepareNativeOfflineData(chat);
    expect(writes().pop()!.items).toHaveLength(400);
    expect(getMessagesPage).not.toHaveBeenCalled();
    expect(recordNativeOfflineCoverageFailure).not.toHaveBeenCalled();
  });

  it('discards a late first page including folders', async () => {
    fetchPage.mockImplementationOnce(async () => { mockGeneration++; return page(0, null); });
    await prepareNativeOfflineData(chat);
    expect(writeNativeSnapshot).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('guards the serialized merge and thread write after asynchronous reads', async () => {
    read.mockImplementationOnce(async () => { mockGeneration++; return null; });
    await prepareNativeOfflineData(chat);
    expect(write).not.toHaveBeenCalled();
    expect(fetchPage).toHaveBeenCalledTimes(1);

    fetchPage.mockResolvedValueOnce(page(0, null));
    jest.mocked(getMessagesPage).mockImplementationOnce(async () => {
      mockGeneration++;
      return {
        items: [], has_more: false, has_older: false, has_newer: false, cursor_invalid: false,
        older_cursor_message_id: null, newer_cursor_message_id: null,
        viewer_last_read_message_id: null, viewer_last_read_at: null,
      };
    });
    await prepareNativeOfflineData(chat);
    expect(getMessagesPage).toHaveBeenCalledTimes(1);
    expect(scheduleNativeChatThreadSnapshotWrite).not.toHaveBeenCalled();
    expect(recordNativeOfflineCoverageSuccess).not.toHaveBeenCalled();
  });
});

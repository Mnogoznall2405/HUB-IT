import * as SecureStore from 'expo-secure-store';
import * as chatApi from '../api/chatApi';
import * as mailApi from '../api/mailApi';
import {
  clearOfflineCommandQueue,
  drainOfflineCommandQueue,
  getOfflineCommandCount,
  markConversationReadResilient,
  markMailMessageReadResilient,
  queueConversationRead,
  queueMailMessageRead,
} from './offlineCommandQueue';

jest.mock('../api/chatApi', () => ({
  markConversationRead: jest.fn(async () => undefined),
}));

jest.mock('../api/mailApi', () => ({
  markMailMessageRead: jest.fn(async () => undefined),
}));

function networkError() {
  return { isAxiosError: true, code: 'ERR_NETWORK', config: {}, message: 'offline' };
}

describe('offline command queue', () => {
  beforeEach(async () => {
    await clearOfflineCommandQueue();
    (chatApi.markConversationRead as jest.Mock).mockReset().mockResolvedValue(undefined);
    (mailApi.markMailMessageRead as jest.Mock).mockReset().mockResolvedValue(undefined);
  });

  it('rejects an enqueue on a failed storage read without overwriting earlier commands', async () => {
    await queueConversationRead(7, 'old', '1');
    const failure = new Error('storage unavailable');
    jest.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(failure);
    (mailApi.markMailMessageRead as jest.Mock).mockRejectedValueOnce(networkError());

    await expect(markMailMessageReadResilient(7, 'mailbox', '2')).rejects.toBe(failure);
    await expect(drainOfflineCommandQueue(7)).resolves.toBe(0);
    expect(chatApi.markConversationRead).toHaveBeenCalledWith('old', '1');
    expect(mailApi.markMailMessageRead).toHaveBeenCalledTimes(1);
  });

  it('keeps count and drain safe while storage is unavailable', async () => {
    await queueConversationRead(7, 'old', '1');
    const failure = new Error('storage unavailable');
    jest.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(failure);
    await expect(getOfflineCommandCount(7)).resolves.toBe(0);
    jest.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(failure);
    await expect(drainOfflineCommandQueue(7)).resolves.toBe(1);
    expect(chatApi.markConversationRead).not.toHaveBeenCalled();
    await expect(drainOfflineCommandQueue(7)).resolves.toBe(0);
    expect(chatApi.markConversationRead).toHaveBeenCalledWith('old', '1');
  });

  it('stops without deleting the queue if storage cannot be reread after dispatch', async () => {
    await queueConversationRead(7, 'first', '1');
    await queueConversationRead(7, 'next', '2');
    (chatApi.markConversationRead as jest.Mock).mockImplementationOnce(async () => {
      jest.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('storage unavailable'));
    });

    await expect(drainOfflineCommandQueue(7)).resolves.toBe(2);
    expect(chatApi.markConversationRead).toHaveBeenCalledTimes(1);
    await expect(drainOfflineCommandQueue(7)).resolves.toBe(0);
    expect(chatApi.markConversationRead).toHaveBeenNthCalledWith(2, 'first', '1');
    expect(chatApi.markConversationRead).toHaveBeenNthCalledWith(3, 'next', '2');
  });

  it('stops a canceled drain and retries the same command before the rest', async () => {
    await queueConversationRead(7, 'first', '1');
    await queueConversationRead(7, 'next', '2');
    (chatApi.markConversationRead as jest.Mock).mockRejectedValueOnce({
      isAxiosError: true, code: 'ERR_CANCELED',
    });

    await expect(drainOfflineCommandQueue(7)).resolves.toBe(2);
    expect(chatApi.markConversationRead).toHaveBeenCalledTimes(1);
    await expect(drainOfflineCommandQueue(7)).resolves.toBe(0);
    expect(chatApi.markConversationRead).toHaveBeenNthCalledWith(2, 'first', '1');
    expect(chatApi.markConversationRead).toHaveBeenNthCalledWith(3, 'next', '2');
  });

  it('preserves concurrent enqueues and additions made during a drain', async () => {
    await Promise.all([queueConversationRead(7, 'a', '1'), queueConversationRead(7, 'b', '2')]);
    expect(await getOfflineCommandCount(7)).toBe(2);
    let finish!: () => void;
    let started = false;
    (chatApi.markConversationRead as jest.Mock).mockImplementationOnce(() => {
      started = true;
      return new Promise<void>(resolve => { finish = resolve; });
    });
    const drain = drainOfflineCommandQueue(7);
    for (let i = 0; i < 50 && !started; i++) await Promise.resolve();
    expect(started).toBe(true);
    await queueConversationRead(7, 'c', '3');
    finish();
    await drain;
    expect(await getOfflineCommandCount(7)).toBe(1);
    await drainOfflineCommandQueue(7);
    expect(chatApi.markConversationRead).toHaveBeenLastCalledWith('c', '3');
  });

  it('does not restore a drained command after clearing and isolates another user drain', async () => {
    await queueConversationRead(7, 'old', '1');
    await queueConversationRead(8, 'other', '2');
    let fail!: (error: unknown) => void;
    let started = false;
    (chatApi.markConversationRead as jest.Mock).mockImplementationOnce(() => {
      started = true;
      return new Promise((_, reject) => { fail = reject; });
    });
    const drain = drainOfflineCommandQueue(7);
    for (let i = 0; i < 50 && !started; i++) await Promise.resolve();
    expect(started).toBe(true);
    await drainOfflineCommandQueue(8);
    expect(chatApi.markConversationRead).toHaveBeenCalledWith('other', '2');
    await clearOfflineCommandQueue();
    await queueConversationRead(8, 'new', '3');
    fail(networkError());
    await drain;
    expect(await getOfflineCommandCount(7)).toBe(0);
    expect(await getOfflineCommandCount(8)).toBe(1);
  });

  it('queues only retryable idempotent read markers and deduplicates exact commands', async () => {
    (chatApi.markConversationRead as jest.Mock).mockRejectedValue(networkError());

    await expect(markConversationReadResilient(7, 'conversation-1', 'message-1')).resolves.toBe('queued');
    await queueConversationRead(7, 'conversation-1', 'message-1');

    expect(await getOfflineCommandCount(7)).toBe(1);
    expect(await getOfflineCommandCount(8)).toBe(0);
  });

  it('replays queued read markers and removes successful commands', async () => {
    await queueConversationRead(7, 'conversation-1', 'message-1');
    await queueConversationRead(7, 'conversation-1', 'message-2');

    await expect(drainOfflineCommandQueue(7)).resolves.toBe(0);

    expect(chatApi.markConversationRead).toHaveBeenNthCalledWith(1, 'conversation-1', 'message-1');
    expect(chatApi.markConversationRead).toHaveBeenNthCalledWith(2, 'conversation-1', 'message-2');
    expect(await getOfflineCommandCount(7)).toBe(0);
  });

  it('keeps the current and following commands when connectivity is still unavailable', async () => {
    await queueConversationRead(7, 'conversation-1', 'message-1');
    await queueConversationRead(7, 'conversation-2', 'message-2');
    (chatApi.markConversationRead as jest.Mock).mockRejectedValue(networkError());

    await expect(drainOfflineCommandQueue(7)).resolves.toBe(2);
    expect(chatApi.markConversationRead).toHaveBeenCalledTimes(1);
  });

  it('replays queued mail read markers through the mail endpoint', async () => {
    await queueMailMessageRead(7, 'mailbox-2', 'message-7');

    await expect(drainOfflineCommandQueue(7)).resolves.toBe(0);

    expect(mailApi.markMailMessageRead).toHaveBeenCalledWith('message-7', 'mailbox-2');
    expect(chatApi.markConversationRead).not.toHaveBeenCalled();
    expect(await getOfflineCommandCount(7)).toBe(0);
  });

  it('queues a mail read marker only on retryable failures and allows an empty mailbox', async () => {
    (mailApi.markMailMessageRead as jest.Mock).mockRejectedValue(networkError());

    await expect(markMailMessageReadResilient(7, '', 'message-8')).resolves.toBe('queued');
    expect(await getOfflineCommandCount(7)).toBe(1);

    (mailApi.markMailMessageRead as jest.Mock).mockRejectedValue({
      isAxiosError: true,
      config: {},
      response: { status: 403 },
    });
    await expect(markMailMessageReadResilient(7, 'mailbox-2', 'message-9')).rejects.toMatchObject({
      response: { status: 403 },
    });
    expect(await getOfflineCommandCount(7)).toBe(1);
  });

  it('does not turn definitive server errors into false offline success', async () => {
    (chatApi.markConversationRead as jest.Mock).mockRejectedValue({
      isAxiosError: true,
      config: {},
      response: { status: 403 },
    });

    await expect(markConversationReadResilient(7, 'conversation-1', 'message-1')).rejects.toMatchObject({
      response: { status: 403 },
    });
    expect(await getOfflineCommandCount(7)).toBe(0);
  });
});

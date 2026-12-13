import * as chatApi from '../api/chatApi';
import {
  clearPendingChatReplies,
  drainPendingChatReplies,
  getPendingChatReplyCount,
  queuePendingChatReply,
  retryPendingChatReply,
} from './pendingNotificationReplies';

jest.mock('../api/chatApi', () => ({
  sendTextMessage: jest.fn(async () => ({ id: 'message-sent' })),
  markConversationRead: jest.fn(async () => undefined),
}));

function item() {
  return {
    id: 'android-reply:abc',
    userId: 7,
    conversationId: 'conversation-1',
    messageId: 'message-1',
    body: 'Ответ без потери текста',
    notificationId: 'chat:msg:message-1',
    route: '/chat?conversation=conversation-1',
  };
}

function networkError() {
  return { isAxiosError: true, code: 'ERR_NETWORK', config: {}, message: 'offline' };
}

describe('pending notification replies', () => {
  it('keeps an interrupted quick reply for retry with its original client id', async () => {
    await queuePendingChatReply(item());
    jest.mocked(chatApi.sendTextMessage).mockRejectedValueOnce({ code: 'ERR_CANCELED', isAxiosError: true });
    await expect(drainPendingChatReplies(7)).resolves.toMatchObject({ remaining: 1, discarded: [] });
    await expect(drainPendingChatReplies(7)).resolves.toMatchObject({ remaining: 0, sent: [expect.objectContaining({ id: item().id })] });
    expect(chatApi.sendTextMessage).toHaveBeenLastCalledWith(item().conversationId, item().body, expect.objectContaining({ clientMessageId: item().id }));
  });

  it('preserves concurrent enqueues', async () => {
    await Promise.all([
      queuePendingChatReply({ ...item(), id: 'one' }),
      queuePendingChatReply({ ...item(), id: 'two' }),
    ]);
    expect(await getPendingChatReplyCount(7)).toBe(2);
  });

  it.each(['drain', 'retry'] as const)('preserves replies queued during %s', async (mode) => {
    await queuePendingChatReply(item());
    let finish!: () => void;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    (chatApi.sendTextMessage as jest.Mock).mockImplementationOnce(() => {
      started();
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    const work = mode === 'drain' ? drainPendingChatReplies(7) : retryPendingChatReply(item().id, 7);
    await sending;
    await queuePendingChatReply({ ...item(), id: 'later' });
    finish();
    await work;
    expect(await getPendingChatReplyCount(7)).toBe(1);
  });

  it('shares an in-flight send between retry and drain', async () => {
    await queuePendingChatReply(item());
    let finish!: () => void;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    (chatApi.sendTextMessage as jest.Mock).mockImplementationOnce(() => {
      started();
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    const drain = drainPendingChatReplies(7);
    await sending;
    const retry = retryPendingChatReply(item().id, 7);
    finish();
    await Promise.all([drain, retry]);
    expect(chatApi.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'network failure'])('ignores late %s after clearing and requeuing', async (outcome) => {
    await queuePendingChatReply(item());
    let finish!: () => void;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    (chatApi.sendTextMessage as jest.Mock).mockImplementationOnce(() => {
      started();
      return new Promise<void>((resolve, reject) => {
        finish = () => outcome === 'success' ? resolve() : reject(networkError());
      });
    });
    const drain = drainPendingChatReplies(7);
    await sending;
    await clearPendingChatReplies();
    await queuePendingChatReply(item());
    finish();
    await drain;
    expect(await getPendingChatReplyCount(7)).toBe(1);
    expect((await queuePendingChatReply(item())).attempts).toBe(0);
    expect(chatApi.markConversationRead).not.toHaveBeenCalled();
  });

  beforeEach(async () => {
    await clearPendingChatReplies();
    (chatApi.sendTextMessage as jest.Mock).mockReset().mockResolvedValue({ id: 'message-sent' });
    (chatApi.markConversationRead as jest.Mock).mockReset().mockResolvedValue(undefined);
  });

  it('deduplicates the same idempotent quick reply', async () => {
    await queuePendingChatReply(item());
    await queuePendingChatReply(item());

    expect(await getPendingChatReplyCount(7)).toBe(1);
  });

  it('keeps reply text while the network is unavailable', async () => {
    await queuePendingChatReply(item());
    (chatApi.sendTextMessage as jest.Mock).mockRejectedValue(networkError());

    await expect(retryPendingChatReply(item().id, 7)).resolves.toMatchObject({ status: 'pending' });
    expect(await getPendingChatReplyCount(7)).toBe(1);
  });

  it('replays a reply with the original client message id and clears it', async () => {
    await queuePendingChatReply(item());

    await expect(drainPendingChatReplies(7)).resolves.toMatchObject({ remaining: 0 });
    expect(chatApi.sendTextMessage).toHaveBeenCalledWith(
      'conversation-1',
      'Ответ без потери текста',
      { clientMessageId: 'android-reply:abc', replyToMessageId: 'message-1' },
    );
    expect(await getPendingChatReplyCount(7)).toBe(0);
  });

  it('discards a definitive forbidden reply instead of retrying forever', async () => {
    await queuePendingChatReply(item());
    (chatApi.sendTextMessage as jest.Mock).mockRejectedValue({
      isAxiosError: true,
      config: {},
      response: { status: 403 },
    });

    await expect(retryPendingChatReply(item().id, 7)).resolves.toMatchObject({ status: 'discarded' });
    expect(await getPendingChatReplyCount(7)).toBe(0);
  });

  it('rejects the eleventh quick reply instead of silently dropping the oldest', async () => {
    for (let index = 0; index < 10; index += 1) {
      await queuePendingChatReply({ ...item(), id: `reply-${index}`, body: `body-${index}` });
    }

    await expect(queuePendingChatReply({ ...item(), id: 'overflow', body: 'newest body' }))
      .rejects.toThrow('Очередь быстрых ответов заполнена');

    // The stored ten stay intact — nothing was evicted and nothing was saved.
    expect(await getPendingChatReplyCount(7)).toBe(10);
    const oldest = await queuePendingChatReply({ ...item(), id: 'reply-0', body: 'body-0' });
    expect(oldest.body).toBe('body-0');
    expect(await getPendingChatReplyCount(7)).toBe(10);
  });
});

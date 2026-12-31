import * as Notifications from 'expo-notifications';
import type { NotificationResponse } from 'expo-notifications';
import * as chatApi from '../api/chatApi';
import * as mailApi from '../api/mailApi';
import * as tokenStore from '../auth/tokenStore';
import { reconcileNativeBadge } from './notificationBadge';
import { clearPendingChatReplies, getPendingChatReplyCount, queuePendingChatReply } from './pendingNotificationReplies';
import { HUBIT_CHAT_REPLY_ACTION, HUBIT_MAIL_MARK_READ_ACTION, HUBIT_MAIL_REPLY_ACTION } from './nativePush';
import { clearMailQuickReplyDrafts, createMailQuickReplyDraftSession } from '../mail/mailQuickReplyDrafts';
import { clearOfflineCommandQueue, getOfflineCommandCount } from '../offline/offlineCommandQueue';
import { clearAllNativeChatDrafts, getNativeChatDraft, setNativeChatDraft } from '../chat/chatDrafts';
import { handleNotificationBackgroundTask } from './notificationBackgroundTask';

jest.mock('../api/chatApi', () => ({
  sendTextMessage: jest.fn(),
  markConversationRead: jest.fn(async () => undefined),
}));
jest.mock('../api/mailApi', () => ({
  markMailMessageRead: jest.fn(async () => undefined),
  getMailMessage: jest.fn(),
  sendMailMessage: jest.fn(),
}));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: jest.fn(async () => 'a'.repeat(64)),
}));
jest.mock('./notificationBadge', () => ({
  reconcileNativeBadge: jest.fn(async () => 0),
}));

function response(): NotificationResponse {
  return {
    actionIdentifier: HUBIT_CHAT_REPLY_ACTION,
    userText: 'Ответ из уведомления',
    notification: {
      request: {
        identifier: 'chat:msg:message-7',
        content: {
          data: {
            route: '/chat?conversation=conversation-2&message=message-7',
            conversation_id: 'conversation-2',
            message_id: 'message-7',
            recipient_user_id: '7',
          },
        },
      },
    },
  } as unknown as NotificationResponse;
}

describe('notification background action task', () => {
  beforeEach(() => {
    jest.spyOn(tokenStore, 'getSessionUserId').mockResolvedValue(7);
    (chatApi.sendTextMessage as jest.Mock).mockReset().mockResolvedValue({ id: 'sent-1' });
    (chatApi.markConversationRead as jest.Mock).mockReset().mockResolvedValue(undefined);
    jest.mocked(reconcileNativeBadge).mockReset().mockResolvedValue(0);
    jest.mocked(Notifications.dismissNotificationAsync).mockReset().mockResolvedValue(undefined);
    jest.mocked(Notifications.scheduleNotificationAsync).mockReset().mockResolvedValue('feedback');
    jest.mocked(Notifications.clearLastNotificationResponseAsync).mockReset().mockResolvedValue(undefined);
    (mailApi.markMailMessageRead as jest.Mock).mockReset().mockResolvedValue(undefined);
  });

  describe('mail inline reply', () => {
    const draft = () => createMailQuickReplyDraftSession({
      userId: 7, mailboxId: 'box', entityId: 'm', kind: 'message',
    });
    function mailReply() {
      const action = response();
      action.actionIdentifier = HUBIT_MAIL_REPLY_ACTION;
      action.notification.request.identifier = 'mail:m';
      action.notification.request.content.data = {
        channel: 'mail', recipient_user_id: '7', mailbox_id: 'box', message_id: 'm',
        sender: 'wrong@example.org', route: '/mail?message=m&mailbox_id=box',
      };
      return action;
    }
    beforeEach(async () => {
      await clearMailQuickReplyDrafts();
      jest.mocked(mailApi.getMailMessage).mockResolvedValue({
        id: 'm', mailbox_id: 'box',
        compose_context: { reply: { to: ['reply@example.org'], subject: 'Re: Вопрос' } },
      });
      jest.mocked(mailApi.sendMailMessage).mockResolvedValue({});
    });

    it('coalesces concurrent callbacks and uses the server reply target and original mailbox', async () => {
      await Promise.all([handleNotificationBackgroundTask(mailReply()), handleNotificationBackgroundTask(mailReply())]);
      expect(mailApi.sendMailMessage).toHaveBeenCalledTimes(1);
      expect(mailApi.sendMailMessage).toHaveBeenCalledWith(expect.objectContaining({
        fromMailboxId: 'box', replyToMessageId: 'm', to: ['reply@example.org'],
        body: expect.stringContaining('Ответ из уведомления'),
      }), expect.objectContaining({ idempotencyKey: expect.any(String) }));
      expect(await draft().read()).toBe('');
      expect(await draft().readPendingKey()).toBe('');
      expect(chatApi.sendTextMessage).not.toHaveBeenCalled();
    });

    it('keeps an uncertain send in the source message and never sends it automatically again', async () => {
      jest.mocked(mailApi.sendMailMessage).mockRejectedValueOnce(new Error('timeout'));
      await handleNotificationBackgroundTask(mailReply());
      await handleNotificationBackgroundTask(mailReply());
      expect(await draft().read()).toBe('Ответ из уведомления');
      expect(await draft().readPendingKey()).toBeTruthy();
      expect(mailApi.sendMailMessage).toHaveBeenCalledTimes(1);
      expect(await getPendingChatReplyCount(7)).toBe(0);
    });

    it('preserves another draft and rejects mismatched accounts and mailboxes', async () => {
      const wrong = mailReply();
      wrong.notification.request.content.data = { ...wrong.notification.request.content.data, recipient_user_id: '8' };
      await handleNotificationBackgroundTask(wrong);
      expect(mailApi.getMailMessage).not.toHaveBeenCalled();
      jest.mocked(mailApi.getMailMessage).mockResolvedValueOnce({ id: 'm', mailbox_id: 'other' });
      await handleNotificationBackgroundTask(mailReply());
      const editor = draft();
      expect(await editor.read()).toBe('Ответ из уведомления');
      await editor.write('Другой черновик');
      await handleNotificationBackgroundTask(mailReply());
      expect(mailApi.sendMailMessage).not.toHaveBeenCalled();
      expect(await draft().read()).toBe('Другой черновик');
    });

    it('does not send to the display sender when the server reply address is blank', async () => {
      jest.mocked(mailApi.getMailMessage).mockResolvedValueOnce({
        id: 'm', mailbox_id: 'box', sender_email: 'other@example.org', compose_context: { reply: { to: [''] } },
      });
      await handleNotificationBackgroundTask(mailReply());
      expect(mailApi.sendMailMessage).not.toHaveBeenCalled();
      expect(await draft().read()).toBe('Ответ из уведомления');
    });

    it('leaves an editable reply when offline before loading the sender', async () => {
      jest.mocked(mailApi.getMailMessage).mockRejectedValueOnce(new Error('offline'));
      await handleNotificationBackgroundTask(mailReply());
      expect(await draft().read()).toBe('Ответ из уведомления');
      expect(await draft().readPendingKey()).toBe('');
      expect(mailApi.sendMailMessage).not.toHaveBeenCalled();
    });

    it('stops a reply if the user changes while the source is loading', async () => {
      jest.mocked(tokenStore.getSessionUserId).mockResolvedValueOnce(7).mockResolvedValueOnce(8);
      await handleNotificationBackgroundTask(mailReply());
      expect(mailApi.sendMailMessage).not.toHaveBeenCalled();
      expect(await draft().readPendingKey()).toBe('');
    });
  });

  it('sends one chat reply when the foreground listener and background task overlap', async () => {
    await Promise.all([handleNotificationBackgroundTask(response()), handleNotificationBackgroundTask(response())]);
    expect(chatApi.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(chatApi.markConversationRead).toHaveBeenCalledTimes(1);
  });

  it('sends a quick reply without opening the app and shows delivery state', async () => {
    await expect(handleNotificationBackgroundTask(response())).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.NewData,
    );
    expect(chatApi.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Ответ отправлен' }),
      }),
    );
  });

  it('skips the «sending» update for a fast reply and removes the confirmation shortly after it is posted', async () => {
    await handleNotificationBackgroundTask(response());

    const titles = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls
      .map(([request]) => (request.content as { title?: string }).title);
    expect(titles).toEqual(['Ответ отправлен']);
    expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('chat:msg:message-7');
  });

  it('marks the conversation read in parallel with the reply, not after it', async () => {
    let resolveSend: (value: { id: string }) => void = () => undefined;
    (chatApi.sendTextMessage as jest.Mock).mockImplementationOnce(
      () => new Promise<{ id: string }>((resolve) => { resolveSend = resolve; }),
    );
    const task = handleNotificationBackgroundTask(response());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chatApi.markConversationRead).toHaveBeenCalledTimes(1);
    resolveSend({ id: 'sent-1' });
    await task;
  });

  it('returns after delivery when badge reconciliation stalls', async () => {
    jest.mocked(reconcileNativeBadge).mockImplementationOnce(
      () => new Promise<number | null>(() => undefined),
    );

    const result = await Promise.race([
      handleNotificationBackgroundTask(response()).then(() => 'completed'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 2_500)),
    ]);

    expect(result).toBe('completed');
  });

  it('returns after delivery when clearing the native response stalls', async () => {
    jest.mocked(Notifications.clearLastNotificationResponseAsync).mockImplementationOnce(
      () => new Promise<void>(() => undefined),
    );

    const result = await Promise.race([
      handleNotificationBackgroundTask(response()).then(() => 'completed'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 2_500)),
    ]);

    expect(result).toBe('completed');
  });

  it('updates RemoteInput under the same identifier before waiting for the chat request', async () => {
    let resolveSend: ((value: { id: string }) => void) | undefined;
    (chatApi.sendTextMessage as jest.Mock).mockImplementationOnce(
      () => new Promise<{ id: string }>((resolve) => {
        resolveSend = resolve;
      }),
    );

    const task = handleNotificationBackgroundTask(response());
    // A fast send never posts «Отправка…»; a slow one does, after the short delay.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    expect(Notifications.dismissNotificationAsync).not.toHaveBeenCalledWith('chat:msg:message-7');
    expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        identifier: 'chat:msg:message-7',
        content: expect.objectContaining({ title: 'Отправка ответа…' }),
      }),
    );

    resolveSend?.({ id: 'sent-1' });
    await expect(task).resolves.toBe(Notifications.BackgroundNotificationTaskResult.NewData);
  });

  it('stops a stalled quick reply and saves it for retry instead of leaving Android pending', async () => {
    jest.useFakeTimers();
    try {
      (chatApi.sendTextMessage as jest.Mock).mockImplementationOnce(
        () => new Promise(() => undefined),
      );

      const task = handleNotificationBackgroundTask(response());
      await jest.advanceTimersByTimeAsync(8_000);

      await expect(task).resolves.toBe(Notifications.BackgroundNotificationTaskResult.NewData);
      expect(await getPendingChatReplyCount(7)).toBe(1);
      expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.objectContaining({ title: 'Ответ сохранён' }),
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('stores the exact reply and exposes retry state when offline', async () => {
    (chatApi.sendTextMessage as jest.Mock).mockRejectedValue({
      isAxiosError: true,
      code: 'ERR_NETWORK',
      config: {},
    });

    await expect(handleNotificationBackgroundTask(response())).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.NewData,
    );
    expect(await getPendingChatReplyCount(7)).toBe(1);
    expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Ответ сохранён' }),
      }),
    );
  });

  it('appends a definitively rejected quick reply to an existing draft (MB-10)', async () => {
    await clearAllNativeChatDrafts();
    await setNativeChatDraft(7, 'conversation-2', 'Черновик в приложении');
    (chatApi.sendTextMessage as jest.Mock).mockRejectedValueOnce({
      isAxiosError: true,
      config: {},
      response: { status: 403, headers: { 'content-type': 'application/json' }, data: {} },
    });

    await expect(handleNotificationBackgroundTask(response())).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.Failed,
    );
    expect(await getNativeChatDraft(7, 'conversation-2')).toBe('Черновик в приложении\n\nОтвет из уведомления');
    await clearAllNativeChatDrafts();
  });

  it('salvages a new quick reply into the draft when the pending queue is full', async () => {
    await clearAllNativeChatDrafts();
    for (let index = 0; index < 10; index += 1) {
      await queuePendingChatReply({
        id: `queued-${index}`,
        userId: 7,
        conversationId: 'conversation-1',
        messageId: 'message-1',
        body: `queued body ${index}`,
        notificationId: '',
        route: '/chat',
      });
    }
    (chatApi.sendTextMessage as jest.Mock).mockRejectedValue({
      isAxiosError: true,
      code: 'ERR_NETWORK',
      config: {},
    });

    await expect(handleNotificationBackgroundTask(response())).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.Failed,
    );

    // The new body is salvaged into the draft and ends with a terminal notice;
    // the stored ten replies are not evicted to make room.
    expect(await getPendingChatReplyCount(7)).toBe(10);
    expect(await getNativeChatDraft(7, 'conversation-2')).toBe('Ответ из уведомления');
    expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Ответ не отправлен' }),
      }),
    );
    await clearPendingChatReplies();
    await clearAllNativeChatDrafts();
  });

  it('does not execute a notification left by another signed-in user', async () => {
    jest.spyOn(tokenStore, 'getSessionUserId').mockResolvedValueOnce(8);

    await expect(handleNotificationBackgroundTask(response())).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.Failed,
    );
    expect(chatApi.sendTextMessage).not.toHaveBeenCalled();
    expect(Notifications.clearLastNotificationResponseAsync).toHaveBeenCalledTimes(1);
  });

  it.each(['android', 'ios'])('marks a mailbox-scoped message read for the intended account on %s', async platform => {
    const mailResponse = response();
    mailResponse.actionIdentifier = HUBIT_MAIL_MARK_READ_ACTION;
    mailResponse.notification.request.identifier = 'mail:message-7';
    const data = {
      route: '/mail?folder=inbox&message=message-7&mailbox_id=mailbox-2',
      message_id: 'message-7',
      mailbox_id: 'mailbox-2',
      recipient_user_id: '7',
    };
    if (platform === 'ios') {
      delete mailResponse.notification.request.content.data;
      mailResponse.notification.request.trigger = { type: 'push', payload: data };
    } else {
      mailResponse.notification.request.content.data = data;
    }

    jest.mocked(tokenStore.getSessionUserId).mockResolvedValueOnce(8);
    await expect(handleNotificationBackgroundTask(mailResponse)).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.Failed,
    );
    expect(mailApi.markMailMessageRead).not.toHaveBeenCalled();

    await expect(handleNotificationBackgroundTask(mailResponse)).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.NewData,
    );
    expect(mailApi.markMailMessageRead).toHaveBeenCalledWith('message-7', 'mailbox-2');
    expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('mail:message-7');
  });

  it('queues the mail mark-read and dismisses the notification on retryable failure', async () => {
    await clearOfflineCommandQueue();
    (mailApi.markMailMessageRead as jest.Mock).mockRejectedValueOnce({
      isAxiosError: true,
      code: 'ERR_NETWORK',
      config: {},
    });
    const mailResponse = response();
    mailResponse.actionIdentifier = HUBIT_MAIL_MARK_READ_ACTION;
    mailResponse.notification.request.identifier = 'mail:message-offline';
    mailResponse.notification.request.content.data = {
      route: '/mail?message=message-offline&mailbox_id=mailbox-2',
      message_id: 'message-offline',
      mailbox_id: 'mailbox-2',
      recipient_user_id: '7',
    };

    await expect(handleNotificationBackgroundTask(mailResponse)).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.NewData,
    );
    expect(await getOfflineCommandCount(7)).toBe(1);
    expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('mail:message-offline');
    expect(await getPendingChatReplyCount(7)).toBe(0);
    await clearOfflineCommandQueue();
  });

  it('fails the mail mark-read on a definitive error without queueing it', async () => {
    await clearOfflineCommandQueue();
    (mailApi.markMailMessageRead as jest.Mock).mockRejectedValueOnce({
      isAxiosError: true,
      config: {},
      response: { status: 403 },
    });
    const mailResponse = response();
    mailResponse.actionIdentifier = HUBIT_MAIL_MARK_READ_ACTION;
    mailResponse.notification.request.identifier = 'mail:message-denied';
    mailResponse.notification.request.content.data = {
      route: '/mail?message=message-denied&mailbox_id=mailbox-2',
      message_id: 'message-denied',
      mailbox_id: 'mailbox-2',
      recipient_user_id: '7',
    };

    await expect(handleNotificationBackgroundTask(mailResponse)).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.Failed,
    );
    expect(await getOfflineCommandCount(7)).toBe(0);
    expect(Notifications.dismissNotificationAsync).not.toHaveBeenCalledWith('mail:message-denied');
    await clearOfflineCommandQueue();
  });
});

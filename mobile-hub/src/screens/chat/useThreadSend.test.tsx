import { act, renderHook } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';
import { useThreadComposerState } from './useThreadComposerState';
import { useThreadSend } from './useThreadSend';
import type { ChatMessage, HubUser } from '../../api/types';
import { mergeMessages } from '../../chat/chatState';
import { clearNativeChatDraft, getNativeChatDraft, setNativeChatDraft } from '../../chat/chatDrafts';
import type { NativePickedFile } from '../../files/nativeFilePicker';

jest.mock('../../chat/chatSocket', () => ({
  chatSocket: { sendTyping: jest.fn(), on: jest.fn(() => () => {}) },
}));

const user = { id: 7, username: 'user-7', full_name: 'Пользователь' } as HubUser;

type FakeOutbox = { queue: jest.Mock };

function useHarness(outbox: FakeOutbox) {
  const sendScope = React.useMemo(() => Symbol('send-scope'), []);
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const composer = useThreadComposerState({
    conversationId: 'chat-a',
    userId: 7,
    canWrite: true,
    offlineMode: false,
    sendScope,
    messages,
  });
  const mountedRef = React.useRef(true);
  const messageEnterMotionsRef = React.useRef(new Map());
  const knownMessageIdsRef = React.useRef(new Set<string>());
  const pendingAttachmentUploadsRef = React.useRef(new Map());
  const uploadControllersRef = React.useRef(new Map<string, AbortController>());
  const send = useThreadSend({
    conversationId: 'chat-a',
    user,
    canWrite: true,
    offlineMode: false,
    isCurrentSendScope: () => true,
    mountedRef,
    outbox: outbox as never,
    requestBottomAnchor: () => {},
    setMessages,
    messageEnterMotionsRef,
    knownMessageIdsRef,
    pendingAttachmentUploadsRef: pendingAttachmentUploadsRef as never,
    uploadControllersRef,
    setAttachmentTransfers: () => {},
    composer,
  });
  return { composer, send, messages };
}

const photo: NativePickedFile = {
  uri: 'file:///drafts/photo.jpg',
  name: 'photo.jpg',
  mimeType: 'image/jpeg',
  size: 100,
  source: 'gallery',
};

describe('text queue rejection', () => {
  const quoted: ChatMessage = { id: 'quoted', conversation_id: 'chat-a', sender_user_id: 8, body_text: 'Вопрос' };

  it('retries from the alert without replacing the next draft or leaving a failed bubble after ACK', async () => {
    let rejectQueue!: (error: Error) => void;
    const queue = jest.fn(async (message: ChatMessage) => ({ message }));
    queue.mockImplementationOnce(() => new Promise<never>((_, reject) => { rejectQueue = reject; }));
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const view = await renderHook(() => useHarness({ queue }));
    try {
      await act(async () => {
        view.result.current.composer.startReply(quoted);
        view.result.current.composer.setText('Ответ');
      });
      let sending!: Promise<void>;
      await act(async () => { sending = view.result.current.send.sendMessage(); });
      expect(view.result.current.composer.text).toBe('');
      await act(async () => { view.result.current.composer.setText('Следующий черновик'); });
      await act(async () => {
        rejectQueue(new Error('Storage down'));
        await sending;
      });
      expect(view.result.current.messages).toMatchObject([{ local_status: 'failed' }]);

      const retry = alert.mock.calls[0]?.[2]?.find((button) => button.text === 'Повторить');
      await act(async () => { retry?.onPress?.(); });
      expect(queue).toHaveBeenCalledTimes(2);
      const original = queue.mock.calls[0][0];
      const retried = queue.mock.calls[1][0];
      expect(retried.client_message_id).toBe(original.client_message_id);
      expect(view.result.current.composer.text).toBe('Следующий черновик');
      expect(view.result.current.messages).toMatchObject([{
        id: original.id, local_status: 'sending', body_text: 'Ответ', reply_preview: { id: quoted.id },
      }]);
      const ack = { ...retried, id: 'server-id', local_status: undefined };
      expect(mergeMessages(view.result.current.messages, ack, user.id)).toEqual([ack]);
    } finally {
      alert.mockRestore();
      await view.unmount();
    }
  });

  it.each(['unchanged', 'retyped', 'reply removed'])('resends a restored draft: %s', async (change) => {
    const queue = jest.fn(async (message: ChatMessage) => ({ message }));
    queue.mockRejectedValueOnce(new Error('Storage down'));
    const view = await renderHook(() => useHarness({ queue }));
    try {
      await act(async () => {
        view.result.current.composer.startReply(quoted);
        view.result.current.composer.setText('Ответ');
      });
      await act(async () => { await view.result.current.send.sendMessage(); });
      expect(view.result.current.composer.text).toBe('Ответ');
      expect(view.result.current.composer.composerMode?.message.id).toBe(quoted.id);
      await act(async () => {
        if (change === 'retyped') {
          view.result.current.composer.setText('');
          view.result.current.composer.setText('Ответ');
        }
        if (change === 'reply removed') view.result.current.composer.cancelComposerMode();
      });
      await act(async () => { await view.result.current.send.sendMessage(); });
      expect(queue).toHaveBeenCalledTimes(2);
      const original = queue.mock.calls[0][0];
      const next = queue.mock.calls[1][0];
      if (change === 'unchanged') {
        expect(next.client_message_id).toBe(original.client_message_id);
        expect(view.result.current.messages).toMatchObject([{ id: original.id, local_status: 'sending' }]);
      } else {
        expect(next.client_message_id).not.toBe(original.client_message_id);
        expect(view.result.current.messages).toHaveLength(2);
      }
    } finally {
      await view.unmount();
    }
  });
});

// AUD-9: a double tap on a non-text send must not create a duplicate message.
it('retries a poll after a queue failure without sending its JSON as a plain message', async () => {
  const queue = jest.fn(async (message: ChatMessage) => ({ message })).mockRejectedValueOnce(new Error('Storage unavailable'));
  const view = await renderHook(() => useHarness({ queue }));
  await act(async () => { await view.result.current.send.sendPoll('Вопрос', ['Да', 'Нет']); });
  const [failed] = view.result.current.messages;
  expect(failed).toMatchObject({ kind: 'poll', local_status: 'failed' });
  await act(async () => { view.result.current.send.retryPendingMessage(failed); });
  expect(queue).toHaveBeenCalledTimes(2);
  expect(queue.mock.calls[1][0]).toMatchObject({
    kind: 'poll', client_message_id: failed.client_message_id, body_text: failed.body_text,
  });
  expect(view.result.current.messages).toHaveLength(1);
});

it('ignores a second poll send while the first is in flight', async () => {
  let release!: (value: unknown) => void;
  const queue = jest.fn((_message: { client_message_id?: string }) => (
    new Promise((resolve) => { release = resolve; })
  ));
  const view = await renderHook(() => useHarness({ queue }));
  try {
    await act(async () => {
      const first = view.result.current.send.sendPoll('Вопрос', ['Да', 'Нет']);
      const second = view.result.current.send.sendPoll('Вопрос', ['Да', 'Нет']);
      release({ message: { local_status: 'failed' } });
      await Promise.all([first, second]);
    });
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0]?.[0]?.client_message_id).toBeTruthy();
  } finally {
    await view.unmount();
  }
});

it('keeps a newer saved draft after an earlier attachment finishes queuing', async () => {
  let release!: () => void;
  const queue = jest.fn(async (message: ChatMessage, upload: unknown) => {
    await new Promise<void>(resolve => { release = resolve; });
    return { message, upload };
  });
  const view = await renderHook(() => useHarness({ queue }));
  try {
    await act(async () => { view.result.current.composer.setAttachmentDraftFiles([photo]); });
    let sending!: Promise<boolean>;
    await act(async () => { sending = view.result.current.send.sendAttachmentDraft(); });
    await act(async () => { view.result.current.composer.setText('Следующее сообщение'); });
    await setNativeChatDraft(7, 'chat-a', view.result.current.composer.text);
    await act(async () => { release(); await sending; });
    await view.unmount();
    expect(await getNativeChatDraft(7, 'chat-a')).toBe('Следующее сообщение');
  } finally {
    await clearNativeChatDraft(7, 'chat-a');
  }
});

// AUD-1: after a queue rejection the restored composer draft keeps the same
// client_message_id — a retry must not create a duplicate bubble/message.
it('reuses the same client_message_id when a failed attachment draft send is retried', async () => {
  const queue = jest.fn(async (_message: { client_message_id?: string }) => ({ message: { local_status: 'failed' } }));
  queue.mockRejectedValueOnce(new Error('Storage down'));
  const view = await renderHook(() => useHarness({ queue }));
  try {
    await act(async () => {
      view.result.current.composer.setAttachmentDraftFiles([photo]);
    });
    // The idempotency key is created when the files enter the composer draft.
    view.result.current.send.attachmentDraftClientMessageIdRef.current = 'draft-id-1';
    await act(async () => {
      await view.result.current.send.sendAttachmentDraft();
    });
    expect(queue).toHaveBeenCalledTimes(1);
    // The failure restored the files together with the original id.
    expect(view.result.current.send.attachmentDraftClientMessageIdRef.current).toBe('draft-id-1');
    await act(async () => {
      await view.result.current.send.sendAttachmentDraft();
    });
    expect(queue).toHaveBeenCalledTimes(2);
    expect(queue.mock.calls.map(([message]) => message.client_message_id)).toEqual(['draft-id-1', 'draft-id-1']);
  } finally {
    await view.unmount();
  }
});

// Files shared from another app are confirmed first: a draft, never an instant send.
describe('files shared into the chat', () => {
  const pdf: NativePickedFile = {
    uri: 'file:///share/report.pdf', name: 'report.pdf', mimeType: 'application/pdf', size: 500, source: 'document',
  };

  it('puts a shared document in the draft without sending it', async () => {
    const queue = jest.fn();
    const view = await renderHook(() => useHarness({ queue }));
    try {
      await act(async () => { view.result.current.send.openSharedFiles([pdf]); });
      expect(view.result.current.composer.attachmentDraftFiles).toEqual([pdf]);
      expect(view.result.current.composer.imageEditorFile).toBeNull();
      expect(queue).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it('opens the album editor when every shared file is a photo', async () => {
    const view = await renderHook(() => useHarness({ queue: jest.fn() }));
    try {
      await act(async () => { view.result.current.send.openSharedFiles([photo, { ...photo, uri: 'file:///drafts/second.jpg' }]); });
      expect(view.result.current.composer.attachmentDraftFiles).toHaveLength(2);
      expect(view.result.current.composer.imageEditorFile?.uri).toBe(photo.uri);
    } finally {
      await view.unmount();
    }
  });
});

import * as SecureStore from 'expo-secure-store';
import { Directory, File, Paths } from 'expo-file-system';
jest.mock('expo-crypto', () => ({ ...jest.requireActual('expo-crypto'), randomUUID: () => 'synthetic-draft-file' }));
import {
  clearAllNativeChatDrafts,
  clearNativeChatDraft,
  getNativeChatDraft,
  getNativeChatDraftState,
  listNativeChatDraftPreviews,
  setNativeChatDraft,
} from './chatDrafts';
import { createNativeChatOutbox } from './nativeChatOutbox';

it.each([
  { text: { synthetic: 'private text' } }, { userId: '7' }, { conversationId: ['chat-a'] },
  { updatedAt: 'broken' }, { updatedAt: null },
])('preserves malformed draft fields instead of coercing or silently dropping them: %j', async (damage) => {
  await clearAllNativeChatDrafts();
  const key = 'hubit_native_chat_drafts_v1';
  const raw = JSON.stringify([{ userId: 7, conversationId: 'chat-a', text: 'Исходный текст', updatedAt: Date.now(), ...damage }]);
  await SecureStore.setItemAsync(key, raw);
  await expect(setNativeChatDraft(7, 'chat-b', 'Другой черновик')).rejects.toThrow('Не удалось прочитать черновики');
  expect(await SecureStore.getItemAsync(key)).toBe(raw);
  await clearAllNativeChatDrafts();
});

it.each([
  { mode: { type: 'edit' } },
  { mode: { type: 'reply', message: { id: 'm', conversation_id: 'other' } } },
  { files: 'invalid' },
  { files: [null] },
  { beforeEditText: { private: 'synthetic' } },
])('rejects damaged draft context without overwriting stored data: %j', async (context) => {
  await clearAllNativeChatDrafts();
  const key = 'hubit_native_chat_drafts_v1';
  const raw = JSON.stringify([{ userId: 7, conversationId: 'chat-a', text: 'Сохранённый текст', updatedAt: Date.now(), context }]);
  await SecureStore.setItemAsync(key, raw);
  await expect(getNativeChatDraftState(7, 'chat-a')).rejects.toThrow('Не удалось прочитать черновики');
  await expect(setNativeChatDraft(7, 'chat-b', 'Новый')).rejects.toThrow();
  expect(await SecureStore.getItemAsync(key)).toBe(raw);
  await clearAllNativeChatDrafts();
});

it('keeps drafts isolated by user and conversation and never sends them', async () => {
  await setNativeChatDraft(7, 'chat-a', 'Первый черновик');
  await setNativeChatDraft(7, 'chat-b', 'Второй черновик');
  await setNativeChatDraft(8, 'chat-a', 'Другой пользователь');

  expect(await getNativeChatDraft(7, 'chat-a')).toBe('Первый черновик');
  expect(await getNativeChatDraft(7, 'chat-b')).toBe('Второй черновик');
  expect(await getNativeChatDraft(8, 'chat-a')).toBe('Другой пользователь');
});

it('rejects an invalid new context before replacing a valid draft', async () => {
  await clearAllNativeChatDrafts();
  await setNativeChatDraft(7, 'chat-a', 'Исходный текст');
  await expect(setNativeChatDraft(7, 'chat-a', 'Новый текст', {
    mode: { type: 'reply', message: { id: 'm', conversation_id: 'chat-b', sender_user_id: 7 } },
  })).rejects.toThrow('повреждён контекст');
  expect(await getNativeChatDraft(7, 'chat-a')).toBe('Исходный текст');
});

it('does not expose the malformed JSON content in a storage error', async () => {
  const key = 'hubit_native_chat_drafts_v1';
  const raw = '{"synthetic-private-draft": broken';
  await SecureStore.setItemAsync(key, raw);
  await expect(getNativeChatDraft(7, 'chat-a')).rejects.toThrow(/^Не удалось прочитать черновики$/);
  expect(await SecureStore.getItemAsync(key)).toBe(raw);
  await clearAllNativeChatDrafts();
});

it('lists one-line draft previews for the inbox, scoped to the user', async () => {
  await clearAllNativeChatDrafts();
  await setNativeChatDraft(7, 'chat-a', '  Первая\nстрока\nчерновика ');
  await setNativeChatDraft(7, 'chat-b', 'Второй черновик');
  await setNativeChatDraft(8, 'chat-a', 'Чужой пользователь');
  const previews = await listNativeChatDraftPreviews(7);
  expect(previews.get('chat-a')).toBe('Первая строка черновика');
  expect(previews.get('chat-b')).toBe('Второй черновик');
  expect(previews.has('chat-c')).toBe(false);
  await clearAllNativeChatDrafts();
});

it('clears a sent draft and all drafts on logout', async () => {
  await setNativeChatDraft(7, 'chat-a', 'Черновик');
  await clearNativeChatDraft(7, 'chat-a');
  expect(await getNativeChatDraft(7, 'chat-a')).toBe('');

  await setNativeChatDraft(7, 'chat-a', 'Новый черновик');
  await clearAllNativeChatDrafts();
  expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('hubit_native_chat_drafts_v1');
  expect(await getNativeChatDraft(7, 'chat-a')).toBe('');
});

it('rejects oversized text without truncating or replacing the saved draft', async () => {
  await clearAllNativeChatDrafts();
  await setNativeChatDraft(7, 'chat-a', 'Сохранённый текст');
  await expect(setNativeChatDraft(7, 'chat-a', 'я'.repeat(10_001))).rejects.toThrow();
  expect(await getNativeChatDraft(7, 'chat-a')).toBe('Сохранённый текст');
});

it('rejects a new conversation over capacity without silently evicting another draft', async () => {
  await clearAllNativeChatDrafts();
  for (let index = 0; index < 20; index += 1) {
    await setNativeChatDraft(7, `chat-${index}`, `Черновик ${index}`);
  }
  await expect(setNativeChatDraft(7, 'overflow', 'Новый')).rejects.toThrow();
  for (let index = 0; index < 20; index += 1) {
    expect(await getNativeChatDraft(7, `chat-${index}`)).toBe(`Черновик ${index}`);
  }
  await clearNativeChatDraft(7, 'chat-0');
  await setNativeChatDraft(7, 'overflow', 'Повтор');
  expect(await getNativeChatDraft(7, 'overflow')).toBe('Повтор');
});

it('rejects the total text quota without losing another conversation', async () => {
  await clearAllNativeChatDrafts();
  for (let index = 0; index < 6; index += 1) {
    await setNativeChatDraft(7, `large-${index}`, 'ю'.repeat(10_000));
  }
  await setNativeChatDraft(7, 'last', 'я'.repeat(4_000));
  await expect(setNativeChatDraft(7, 'last', 'я'.repeat(4_001))).rejects.toThrow();
  expect(await getNativeChatDraft(7, 'last')).toBe('я'.repeat(4_000));
  for (let index = 0; index < 6; index += 1) {
    expect(await getNativeChatDraft(7, `large-${index}`)).toBe('ю'.repeat(10_000));
  }
});

it('preserves concurrent changes in different conversations and a queued clear', async () => {
  await clearAllNativeChatDrafts();
  await Promise.all([
    setNativeChatDraft(7, 'chat-a', 'Первый'),
    setNativeChatDraft(7, 'chat-b', 'Второй'),
    setNativeChatDraft(7, 'chat-a', 'Последняя версия'),
    clearNativeChatDraft(7, 'chat-b'),
    setNativeChatDraft(8, 'chat-a', 'Другой пользователь'),
  ]);
  expect(await getNativeChatDraft(7, 'chat-a')).toBe('Последняя версия');
  expect(await getNativeChatDraft(7, 'chat-b')).toBe('');
  expect(await getNativeChatDraft(8, 'chat-a')).toBe('Другой пользователь');
});

it('does not overwrite existing drafts when secure storage cannot be read', async () => {
  await clearAllNativeChatDrafts();
  await setNativeChatDraft(7, 'chat-a', 'Сохранённый');
  (SecureStore.getItemAsync as jest.Mock).mockRejectedValueOnce(new Error('Storage unavailable'));
  await expect(setNativeChatDraft(7, 'chat-b', 'Новый')).rejects.toThrow();
  expect(await getNativeChatDraft(7, 'chat-a')).toBe('Сохранённый');
  await setNativeChatDraft(7, 'chat-b', 'Повтор');
  expect(await getNativeChatDraft(7, 'chat-b')).toBe('Повтор');
});

it('finishes pending saves before logout clears the drafts', async () => {
  const write = setNativeChatDraft(7, 'chat-a', 'Перед выходом');
  const clear = clearAllNativeChatDrafts();
  await Promise.all([write, clear]);
  expect(await getNativeChatDraft(7, 'chat-a')).toBe('');
});

it('restores reply, edit context and attachment references without requiring body text', async () => {
  await clearAllNativeChatDrafts();
  const source = new File(Paths.cache, 'synthetic-photo.jpg');
  source.write('synthetic image bytes');
  const context = {
    mode: { type: 'edit' as const, message: { id: 'm1', conversation_id: 'chat-a', sender_user_id: 7, body_text: 'До изменения' } },
    beforeEditText: 'Мой обычный черновик',
    files: [{ uri: source.uri, name: 'Фото.jpg', mimeType: 'image/jpeg', size: source.size, source: 'gallery' as const }],
  };
  await setNativeChatDraft(7, 'chat-a', '', context);
  source.delete();
  const restored = await getNativeChatDraftState(7, 'chat-a');
  expect(restored).toMatchObject({ text: '', context: { mode: context.mode, beforeEditText: context.beforeEditText } });
  expect(await new File(restored!.context!.files![0].uri).text()).toBe('synthetic image bytes');
  await clearNativeChatDraft(7, 'chat-a');
  expect(await getNativeChatDraftState(7, 'chat-a')).toBeNull();
});

it('keeps the previous draft when durable attachment copy fails asynchronously', async () => {
  await clearAllNativeChatDrafts();
  await setNativeChatDraft(7, 'chat-a', 'Сохранённый текст');
  const source = new File(Paths.cache, 'draft-copy-fail');
  source.write('Новое вложение');
  const copySpy = jest.spyOn(File.prototype, 'copy').mockImplementation(() => (
    Promise.reject(new Error('synthetic copy failure'))
  ));
  try {
    await expect(setNativeChatDraft(7, 'chat-a', 'Новый текст', {
      files: [{
        uri: source.uri,
        name: 'Файл.txt',
        mimeType: 'text/plain',
        size: source.size,
        source: 'document',
      }],
    })).rejects.toThrow('Не удалось сохранить вложение на устройстве');
    expect(await getNativeChatDraft(7, 'chat-a')).toBe('Сохранённый текст');
    expect(source.exists).toBe(true);
  } finally {
    copySpy.mockRestore();
  }
});

it.each(['next draft', ''])('a slow attachment copy cannot undo a newer draft or clear: %s', async (latest) => {
  await clearAllNativeChatDrafts();
  const source = new File(Paths.cache, 'draft-late-copy');
  source.write('attachment');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const copy = File.prototype.copy;
  const delayed = jest.spyOn(File.prototype, 'copy').mockImplementationOnce(function (this: File, destination) {
    return gate.then(() => copy.call(this, destination));
  });
  try {
    const older = setNativeChatDraft(7, 'chat-a', 'Caption', {
      files: [{ uri: source.uri, name: 'file.txt', mimeType: 'text/plain', size: source.size, source: 'document' }],
    });
    await setNativeChatDraft(7, 'chat-a', latest);
    release();
    await older;
    expect(await getNativeChatDraft(7, 'chat-a')).toBe(latest);
    expect((await getNativeChatDraftState(7, 'chat-a'))?.context?.files).toBeUndefined();
  } finally {
    release();
    delayed.mockRestore();
    await clearAllNativeChatDrafts();
  }
});

it('does not block outbox writes behind a long draft attachment copy', async () => {
  const source = new File(Paths.cache, 'draft-slow-copy');
  source.write('Тяжёлое вложение');
  const file = {
    uri: source.uri,
    name: 'file.bin',
    mimeType: 'application/octet-stream',
    size: source.size,
    source: 'document' as const,
  };
  let releaseCopy!: () => void;
  const gate = new Promise<void>((resolve) => { releaseCopy = resolve; });
  const originalCopy = File.prototype.copy;
  const copySpy = jest.spyOn(File.prototype, 'copy').mockImplementation(function (this: File, destination) {
    return gate.then(() => originalCopy.call(this, destination));
  });
  try {
    // The copy is still running when the draft write is issued…
    const draftWrite = setNativeChatDraft(7, 'chat-z', 'Черновик', { files: [file] });
    const message = {
      id: 'pending:m9', client_message_id: 'm9', conversation_id: 'chat-z',
      sender_user_id: 7, body_text: 'Срочно',
    };
    // …but an outbox write must not queue behind the file IO.
    await expect(createNativeChatOutbox(7, 'chat-z').queue(message)).resolves.toMatchObject({
      message: expect.objectContaining({ client_message_id: 'm9' }),
    });
    releaseCopy();
    await draftWrite;
    expect(await getNativeChatDraft(7, 'chat-z')).toBe('Черновик');
    await clearNativeChatDraft(7, 'chat-z');
  } finally {
    copySpy.mockRestore();
  }
});

it('does not resurrect a draft whose file copy finished after logout cleared storage', async () => {
  await clearAllNativeChatDrafts();
  const source = new File(Paths.cache, 'draft-logout-copy');
  source.write('Скрытые байты черновика');
  const picked = {
    uri: source.uri,
    name: 'Файл.txt',
    mimeType: 'text/plain',
    size: source.size,
    source: 'document' as const,
  };
  let releaseCopy!: () => void;
  const gate = new Promise<void>((resolve) => { releaseCopy = resolve; });
  const originalCopy = File.prototype.copy;
  const copySpy = jest.spyOn(File.prototype, 'copy').mockImplementation(function (this: File, destination) {
    return gate.then(async () => {
      // Logout may have removed the draft directory while the copy waited;
      // a racing native copy can still land, so recreate the parent it needs.
      new Directory(destination.uri.slice(0, destination.uri.lastIndexOf('/')))
        .create({ intermediates: true, idempotent: true });
      await originalCopy.call(this, destination);
    });
  });
  // expo-crypto is mocked to a constant above, so the durable copy uri is deterministic.
  const durableCopy = new File(
    new Directory(new Directory(Paths.document, 'hubit-chat-draft-files'), '7'),
    'synthetic-draft-file',
  );
  try {
    const write = setNativeChatDraft(7, 'chat-a', 'old', { files: [picked] });
    await Promise.resolve();
    await Promise.resolve();
    expect(copySpy).toHaveBeenCalled();
    // Logout while the durable copy is still in flight.
    await clearAllNativeChatDrafts();
    expect(await SecureStore.getItemAsync('hubit_native_chat_drafts_v1')).toBeNull();
    releaseCopy();
    await expect(write).rejects.toThrow('Сеанс сохранения черновика завершён');
    expect(await getNativeChatDraftState(7, 'chat-a')).toBeNull();
    expect(await SecureStore.getItemAsync('hubit_native_chat_drafts_v1')).toBeNull();
    // A late successful copy must not remain as an unreferenced app-private file.
    expect(durableCopy.exists).toBe(false);
  } finally {
    copySpy.mockRestore();
    if (source.exists) source.delete();
  }
});

it('does not replace a saved draft when metadata write fails after a successful copy', async () => {
  await clearAllNativeChatDrafts();
  await setNativeChatDraft(7, 'chat-a', 'Прежний черновик');
  const source = new File(Paths.cache, 'draft-meta-fail');
  source.write('Новые байты');
  jest.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('Storage unavailable'));
  await expect(setNativeChatDraft(7, 'chat-a', 'Новый текст', {
    files: [{
      uri: source.uri,
      name: 'Файл.txt',
      mimeType: 'text/plain',
      size: source.size,
      source: 'document',
    }],
  })).rejects.toThrow('Storage unavailable');
  expect(await getNativeChatDraft(7, 'chat-a')).toBe('Прежний черновик');
});

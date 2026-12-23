import { act, renderHook } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';
import { AppState } from 'react-native';
import { clearMailQuickReplyDrafts, createMailQuickReplyDraftSession } from './mailQuickReplyDrafts';
import { useMailQuickReplyDraft } from './useMailQuickReplyDraft';

const scope = { userId: 1, mailboxId: 'box', kind: 'message' as const, entityId: 'message' };
const values = new Map<string, string>();
beforeEach(async () => {
  jest.mocked(SecureStore.getItemAsync).mockReset();
  jest.mocked(SecureStore.setItemAsync).mockReset();
  jest.mocked(SecureStore.deleteItemAsync).mockReset();
  jest.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => values.get(key) ?? null);
  jest.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => { values.set(key, value); });
  jest.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => { values.delete(key); });
  await clearMailQuickReplyDrafts();
});
afterEach(() => { jest.restoreAllMocks(); });

it('persists the last of 30 rapid edits in a single storage round trip', async () => {
  const session = createMailQuickReplyDraftSession(scope);
  await Promise.all(Array.from({ length: 30 }, (_, i) => session.write('я'.repeat(i + 1))));
  expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);
  expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
  expect(await createMailQuickReplyDraftSession(scope).read()).toBe('я'.repeat(30));
});

it('batches separate keystrokes even on fast storage and flushes on background and unmount', async () => {
  jest.useFakeTimers();
  try {
    const listener = jest.spyOn(AppState, 'addEventListener');
    const view = await renderHook(useMailQuickReplyDraft, { initialProps: scope });
    const change = listener.mock.calls.find(([type]) => type === 'change')?.[1];
    for (let i = 1; i <= 30; i++) {
      await act(async () => {
        jest.advanceTimersByTime(50);
        view.result.current.setText('a'.repeat(i));
      });
    }
    await act(async () => { jest.advanceTimersByTime(500); });
    expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(2);
    expect(view.result.current.saved).toBe(true);
    const restored = createMailQuickReplyDraftSession(scope);
    expect(await restored.read()).toBe('a'.repeat(30));
    await act(async () => { view.result.current.setText('background'); });
    await act(async () => { change?.('background'); });
    expect(await restored.read()).toBe('background');
    await act(async () => { view.result.current.setText('leaving'); });
    await view.unmount();
    expect(await restored.read()).toBe('leaving');
  } finally {
    jest.useRealTimers();
  }
});

it('protects a notification reply from a stale open editor until restored', async () => {
  const editor = createMailQuickReplyDraftSession(scope);
  expect(await editor.read()).toBe('');
  await createMailQuickReplyDraftSession(scope).reserveNotificationReply('from drawer', 'notification-1');
  await expect(createMailQuickReplyDraftSession(scope).write('unseen')).rejects.toThrow();
  await expect(editor.write('new')).rejects.toThrow();
  await expect(editor.prepareSend('new', {}, () => 'editor-key')).rejects.toThrow();
  expect(await editor.read()).toBe('from drawer');
  await editor.write('updated');
  expect(await createMailQuickReplyDraftSession(scope).read()).toBe('updated');
});

it('restores a notification draft on foreground in an empty open editor', async () => {
  const listener = jest.spyOn(AppState, 'addEventListener');
  const view = await renderHook(useMailQuickReplyDraft, { initialProps: scope });
  const change = listener.mock.calls.find(([type]) => type === 'change')?.[1];
  await createMailQuickReplyDraftSession(scope).reserveNotificationReply('from drawer', 'notification-2');
  await act(async () => { change?.('active'); });
  expect(view.result.current.text).toBe('from drawer');
});

it('reports failure for the latest merged edit until a subsequent save succeeds', async () => {
  const { result } = await renderHook(useMailQuickReplyDraft, { initialProps: scope });
  jest.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('Synthetic failure'));
  await act(async () => {
    result.current.setText('О');
    result.current.setText('Ответ');
  });
  expect(result.current.text).toBe('Ответ');
  expect(result.current.saved).toBe(false);
  expect(result.current.storageError).toContain('Ответ не сохранён');
  await act(async () => { result.current.setText('Ответ!'); });
  expect(result.current.saved).toBe(true);
  expect(result.current.storageError).toBe('');
});

it('flushes the latest deferred edit before a send and never restores it after success', async () => {
  jest.useFakeTimers();
  try {
    const view = await renderHook(useMailQuickReplyDraft, { initialProps: scope });
    await act(async () => { view.result.current.setText('short'); });
    await act(async () => { view.result.current.setText('full reply'); });
    const restored = createMailQuickReplyDraftSession(scope);
    await act(async () => {
      await view.result.current.prepareSend({ body: 'full reply' }, () => 'synthetic-key');
    });
    expect(await restored.read()).toBe('full reply');
    expect(await restored.readPendingKey()).toBe('synthetic-key');
    await act(async () => { await view.result.current.completeSend('synthetic-key'); });
    await act(async () => { jest.advanceTimersByTime(3000); });
    await view.unmount();
    expect(await restored.read()).toBe('');
  } finally {
    jest.useRealTimers();
  }
});

it('finishes a slow write and the latest edit for the original owner after switching users', async () => {
  const view = await renderHook(useMailQuickReplyDraft, { initialProps: scope });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  jest.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (key, value) => {
    await blocked;
    values.set(key, value);
  });
  await act(async () => { view.result.current.setText('О'); });
  expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
  await act(async () => {
    for (const letter of 'твет') view.result.current.setText((text) => text + letter);
  });
  expect(view.result.current.text).toBe('Ответ');
  expect(view.result.current.saved).toBe(false);
  await view.rerender({ ...scope, userId: 2 });
  expect(view.result.current.text).toBe('');
  await act(async () => { release(); });
  expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(2);
  expect(view.result.current.ready).toBe(true);
  expect(view.result.current.text).toBe('');
  await view.unmount();
  expect(await createMailQuickReplyDraftSession(scope).read()).toBe('Ответ');
});

it('keeps edits on opposite sides of transfer and send operations separate', async () => {
  const session = createMailQuickReplyDraftSession(scope);
  const [, , transferred, , attempt] = await Promise.all([
    session.write('Передано'),
    session.clearIfText('Передано'),
    session.read(),
    session.write('Новый ответ'),
    session.prepareSend('Новый ответ', { body: 'Новый ответ' }, () => 'synthetic-key'),
    expect(session.write('Поздняя правка')).rejects.toThrow('Сначала проверьте'),
  ]);
  expect(transferred).toBe('');
  expect(await session.read()).toBe('Новый ответ');
  expect(await session.readPendingKey()).toBe(attempt.key);
});

it('restores a pending attempt with the same key and rejects changed recipients or content', async () => {
  const payload = { to: ['synthetic@example.invalid'], body: 'Ответ на кириллице' };
  const first = await createMailQuickReplyDraftSession(scope).prepareSend('Ответ', payload, () => 'synthetic-key-001');
  expect(first.retry).toBeFalsy();
  const restored = createMailQuickReplyDraftSession(scope);
  expect(await restored.readPendingKey()).toBeTruthy();
  expect(await restored.read()).toBe('Ответ');
  expect(await restored.prepareSend('Ответ', payload, () => 'must-not-use')).toEqual({ key: first.key, retry: true });
  await expect(restored.prepareSend('Ответ', { ...payload, to: ['other@example.invalid'] }, () => 'new-key')).rejects.toThrow('Состав ответа изменился');
  await expect(restored.write('Изменённый ответ')).rejects.toThrow('Сначала проверьте');
  await expect(restored.clearIfText('Ответ')).rejects.toThrow('Сначала проверьте');
});

it('does not acknowledge preparation when secure storage fails', async () => {
  const session = createMailQuickReplyDraftSession(scope);
  await session.write('Сохранённый ответ');
  jest.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('Synthetic failure'));
  await expect(session.prepareSend('Сохранённый ответ', { body: 'body' }, () => 'synthetic-key')).rejects.toThrow();
  expect(await session.readPendingKey()).toBeFalsy();
  expect(await session.read()).toBe('Сохранённый ответ');
});

it('persists sent status without depending on deletion and does not revive its text', async () => {
  const session = createMailQuickReplyDraftSession(scope);
  const attempt = await session.prepareSend('Отправлено', { body: 'text' }, () => 'synthetic-key');
  jest.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('Synthetic delete failure'));
  await session.completeSend(attempt.key);
  expect([...values.values()].join('')).not.toContain('Отправлено');
  const restored = createMailQuickReplyDraftSession(scope);
  expect(await restored.read()).toBe('');
  expect(await restored.readPendingKey()).toBeFalsy();
  await restored.write('Новый ответ');
  expect(await restored.read()).toBe('Новый ответ');
});

it('rejects a stale retry confirmation after the user resolves the attempt', async () => {
  const session = createMailQuickReplyDraftSession(scope);
  const attempt = await session.prepareSend('Ответ', { body: 'text' }, () => 'synthetic-key');
  await session.resolvePending(false, attempt.key);
  expect(await session.read()).toBe('Ответ');
  await expect(session.prepareSend('Ответ', { body: 'text' }, () => 'new-key-001', attempt.key)).rejects.toThrow('уже завершена');
  const next = await session.prepareSend('Ответ', { body: 'text' }, () => 'new-key-001');
  await session.completeSend(attempt.key);
  expect(await session.readPendingKey()).toBeTruthy();
  await session.completeSend(next.key);
  expect(await session.readPendingKey()).toBeFalsy();
});

it('serializes parallel preparations and stores large text without duplicating the payload', async () => {
  const text = 'я'.repeat(150_000);
  const session = createMailQuickReplyDraftSession(scope);
  const attempts = await Promise.all([
    session.prepareSend(text, { body: text }, () => 'synthetic-key-001'),
    session.prepareSend(text, { body: text }, () => 'synthetic-key-002'),
  ]);
  expect(attempts).toEqual([{ key: 'synthetic-key-001', retry: false }, { key: 'synthetic-key-001', retry: true }]);
  expect(await session.read()).toBe(text);
  await session.resolvePending(true, 'synthetic-key-001');
  expect(await session.read()).toBe('');
});

it('restores Cyrillic text in a new session and isolates users, mailboxes and entity kinds', async () => {
  await createMailQuickReplyDraftSession(scope).write('Кириллица\nНовая строка');
  expect(await createMailQuickReplyDraftSession(scope).read()).toBe('Кириллица\nНовая строка');
  for (const other of [{ ...scope, userId: 2 }, { ...scope, mailboxId: 'other' }, { ...scope, kind: 'conversation' as const }]) {
    expect(await createMailQuickReplyDraftSession(other).read()).toBe('');
  }
});

it('serializes independent writes and removes only the cleared draft', async () => {
  const first = createMailQuickReplyDraftSession(scope);
  const second = createMailQuickReplyDraftSession({ ...scope, entityId: 'second' });
  await Promise.all([first.write('Первый'), second.write('Второй')]);
  await first.write('');
  expect(await second.read()).toBe('Второй');
  expect(await first.read()).toBe('');
});

it('does not erase newer source edits after an older transfer is saved', async () => {
  const session = createMailQuickReplyDraftSession(scope);
  await session.write('Передано');
  await session.write('Новая правка');
  await session.clearIfText('Передано');
  expect(await session.read()).toBe('Новая правка');
  await session.clearIfText('Новая правка');
  expect(await session.read()).toBe('');
});

it('does not replace good data when reading fails or a new write exceeds the budget', async () => {
  const session = createMailQuickReplyDraftSession(scope);
  await session.write('Сохранено');
  jest.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('Synthetic storage failure'));
  await expect(session.write('Новая версия')).rejects.toThrow();
  await expect(session.write('я'.repeat(262_144))).rejects.toThrow('Недостаточно места');
  expect(await session.read()).toBe('Сохранено');
});

it('invalidates old writers before clearing, so a late callback cannot restore a logged-out draft', async () => {
  const session = createMailQuickReplyDraftSession(scope);
  await session.write('Прежний пользователь');
  const pending = session.write('Поздняя запись');
  const clear = clearMailQuickReplyDrafts();
  await expect(pending).rejects.toThrow('Сессия черновика завершена');
  await clear;
  await expect(session.write('Ещё позже')).rejects.toThrow();
  expect(await createMailQuickReplyDraftSession(scope).read()).toBe('');
});

import { act, render, renderHook, waitFor } from '@testing-library/react-native';
import { createElement, type PropsWithChildren } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { getEquipment, type EquipmentPhotoFile, type EquipmentRecord } from '../api/databaseApi';
import type { InventoryQrPayload } from './nativeDatabaseModel';
import {
  EquipmentPhotoQueueContext,
  useEquipmentPhotoQueueState,
} from './EquipmentPhotoQueue';
import {
  bindPendingPhotoItem,
  loadPendingPhotos,
  persistPendingPhoto,
  removePendingPhoto,
} from './pendingPhotoStore';
import { useNativeScanPhotoSession } from './useNativeScanPhotoSession';

jest.mock('./pendingPhotoStore', () => ({
  loadPendingPhotos: jest.fn(async () => []),
  // Дисковая копия по умолчанию удаётся: снимок «сохранён» в проверенный файл.
  persistPendingPhoto: jest.fn(async (entry: { id: string; file: { uri: string; name: string; mimeType: string } }) => ({
    ...entry,
    file: { ...entry.file, uri: `file:///durable-${entry.id}.jpg` },
  })),
  removePendingPhoto: jest.fn(async () => undefined),
  bindPendingPhotoItem: jest.fn(async () => undefined),
}));

jest.mock('../api/databaseApi', () => ({
  getEquipment: jest.fn(async () => { throw new Error('unexpected getEquipment'); }),
}));

const record = (invNo: string, id: number | null, extra: Partial<EquipmentRecord> = {}): EquipmentRecord => ({
  id,
  inv_no: invNo,
  type_name: 'Системный блок',
  model_name: `Model ${invNo}`,
  ...extra,
} as EquipmentRecord);

const qr = (invNo: string, databaseId = 'main'): InventoryQrPayload => ({
  kind: 'equipment',
  inventoryNumber: invNo,
  databaseId,
});

const shot = (name: string): EquipmentPhotoFile => ({ uri: `file:///${name}`, name, mimeType: 'image/jpeg' });

type SetupOptions = {
  upload?: jest.Mock;
  resolve?: jest.Mock;
  offlineMode?: boolean;
  userId?: number;
};

async function setup(overrides: SetupOptions = {}) {
  const upload = overrides.upload || jest.fn(async () => 1);
  const resolve = overrides.resolve || jest.fn(async (invNo: string) => record(invNo, invNo === 'A' ? 101 : 202));
  const userId = overrides.userId ?? 15;
  const initialOffline = overrides.offlineMode ?? false;
  // Провайдер в тесте — настоящее состояние очереди с подменённой только отправкой:
  // проверяем именно конечный автомат, а не его макет. RNTL не прокидывает пропсы
  // rerender в обёртку, поэтому сеть/владелец меняются через общий control.
  const control = { offline: initialOffline, owner: userId, serverOk: true };
  const wrapper = ({ children }: PropsWithChildren) => createElement(
    QueueHarness,
    { owner: control.owner, offline: control.offline, serverOk: control.serverOk, upload },
    children,
  );
  const hook = await renderHook(
    ({ offline }: { offline?: boolean }) => useNativeScanPhotoSession({
      databaseId: 'main',
      offlineMode: offline ?? initialOffline,
      resolveEquipment: resolve,
    }),
    { wrapper, initialProps: { offline: initialOffline } },
  );
  return { upload, resolve, hook, control };
}

function QueueHarness({ owner, offline, serverOk, upload, children }: PropsWithChildren<{
  owner: number; offline: boolean; serverOk?: boolean; upload: jest.Mock;
}>) {
  const queue = useEquipmentPhotoQueueState(owner, offline, upload as never, serverOk);
  return createElement(EquipmentPhotoQueueContext.Provider, { value: queue }, children);
}

describe('useNativeScanPhotoSession + EquipmentPhotoQueue', () => {
  beforeEach(() => {
    (persistPendingPhoto as jest.Mock).mockClear();
    (removePendingPhoto as jest.Mock).mockClear();
    (loadPendingPhotos as jest.Mock).mockClear();
    (bindPendingPhotoItem as jest.Mock).mockClear();
    (getEquipment as jest.Mock).mockClear();
  });

  it('uploads a burst sequentially to the scanned item and counts it per item', async () => {
    const order: string[] = [];
    let release: (() => void) | null = null;
    const upload = jest.fn(async (_itemId: number, file: EquipmentPhotoFile) => {
      order.push(`start:${file.name}`);
      if (file.name === 'a1.jpg') await new Promise<void>((resolve) => { release = resolve; });
      order.push(`end:${file.name}`);
      return 1;
    });
    const { hook } = await setup({ upload });
    const { result } = hook;

    await act(async () => { result.current.start(); });
    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => {
      result.current.enqueue(shot('a1.jpg'));
      result.current.enqueue(shot('a2.jpg'));
    });

    // Второй кадр ждёт первый: FILE_NO на сервере — MAX+1, параллельно нельзя.
    expect(order).toEqual(['start:a1.jpg']);
    expect(result.current.pendingCount).toBe(2);

    await act(async () => { release?.(); });
    await waitFor(() => expect(result.current.uploadedCount).toBe(2));
    expect(order).toEqual(['start:a1.jpg', 'end:a1.jpg', 'start:a2.jpg', 'end:a2.jpg']);
    expect(upload).toHaveBeenNthCalledWith(1, 101, expect.objectContaining({ name: 'a1.jpg' }), 'main', expect.anything());
    expect(result.current.pendingCount).toBe(0);
  });

  it('keeps the shot with the item that was targeted when the shutter was pressed', async () => {
    const { upload, hook } = await setup();
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    const targetAtShot = result.current.target;
    await act(async () => { await result.current.selectTarget(qr('B')); });
    expect(result.current.target?.invNo).toBe('B');

    await act(async () => { result.current.enqueue(shot('late.jpg'), targetAtShot); });
    await waitFor(() => expect(upload).toHaveBeenCalledWith(101, expect.anything(), 'main', expect.anything()));
    expect(result.current.uploadedCount).toBe(0); // счётчик показывает только текущую технику (B)
  });

  it('ignores a slow resolve that finished after another item was scanned', async () => {
    let finishSlow: ((value: EquipmentRecord) => void) | null = null;
    const resolve = jest.fn((invNo: string) => (invNo === 'A'
      ? new Promise<EquipmentRecord>((done) => { finishSlow = done; })
      : Promise.resolve(record(invNo, 202))));
    const { hook } = await setup({ resolve });
    const { result } = hook;

    let slow: Promise<unknown> | null = null;
    await act(async () => { slow = result.current.selectTarget(qr('A')); });
    await act(async () => { await result.current.selectTarget(qr('B')); });
    await act(async () => { finishSlow?.(record('A', 101)); await slow; });

    expect(result.current.target?.invNo).toBe('B');
  });

  it('keeps failed shots for retry and reports them separately', async () => {
    const upload = jest.fn()
      .mockRejectedValueOnce(new Error('Нет связи'))
      .mockResolvedValue(1);
    const { hook } = await setup({ upload });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('a1.jpg')); });
    await waitFor(() => expect(result.current.failedCount).toBe(1));
    expect(result.current.uploadedCount).toBe(0);
    expect(result.current.totalFailed).toBe(1);

    await act(async () => { result.current.retryFailed(); });
    await waitFor(() => expect(result.current.uploadedCount).toBe(1));
    expect(result.current.failedCount).toBe(0);
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it('clears the target on unknown items and refuses consumables; online requires a real id', async () => {
    const resolve = jest.fn(async (invNo: string) => (invNo === 'NONE' ? null : record(invNo, null)));
    const online = (await setup({ resolve })).hook;

    let outcome: { kind: string } | null = null;
    await act(async () => { outcome = await online.result.current.selectTarget(qr('A')); });
    // Онлайн запись без id — не цель: выдумывать идентификатор нельзя.
    expect(outcome).toEqual({ kind: 'missing', invNo: 'A' });
    expect(online.result.current.target).toBeNull();

    await act(async () => { outcome = await online.result.current.selectTarget(qr('NONE')); });
    expect(outcome).toEqual({ kind: 'missing', invNo: 'NONE' });

    await act(async () => {
      outcome = await online.result.current.selectTarget({
        kind: 'consumable', itemId: 5, inventoryNumber: '', databaseId: 'main',
      });
    });
    expect(outcome).toEqual({ kind: 'consumable' });
  });

  it('offline scan of a cached row without id selects a deferred target and never guesses an id', async () => {
    const resolve = jest.fn(async (invNo: string) => record(invNo, null, { serial_no: 'SN-1' }));
    const { hook } = await setup({ resolve, offlineMode: true });
    const { result } = hook;

    let outcome: { kind: string } | null = null;
    await act(async () => { outcome = await result.current.selectTarget(qr('A')); });
    expect(outcome).toMatchObject({ kind: 'selected' });
    expect(result.current.target).toMatchObject({
      invNo: 'A', itemId: 0, resolveOnReconnect: true, serialNo: 'SN-1',
    });

  });

  it('offline: enqueue saves to disk without any network and uploads with the stable key after reconnect', async () => {
    const upload = jest.fn(async () => 7);
    const resolve = jest.fn(async (invNo: string) => record(invNo, 101));
    const { hook, control } = await setup({ upload, resolve, offlineMode: true });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('off.jpg')); });
    // Пока нет сети — ни одной попытки отправки, снимок ждёт на диске.
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(upload).not.toHaveBeenCalled();
    expect(persistPendingPhoto).toHaveBeenCalledWith(expect.objectContaining({ itemId: 101, invNo: 'A' }));
    expect(result.current.pendingCount).toBe(1);

    // Сеть вернулась: тот же снимок уходит со стабильным ключом.
    control.offline = false;
    await act(async () => { hook.rerender({ offline: false }); });
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    const pendingId = (persistPendingPhoto as jest.Mock).mock.calls.at(-1)[0].id;
    expect(upload).toHaveBeenCalledWith(101, expect.objectContaining({ uploadKey: pendingId }), 'main', expect.objectContaining({ signal: expect.anything() }));
    await waitFor(() => expect(result.current.uploadedCount).toBe(1));
  });

  it('scanner closes but the provider keeps pumping the queue', async () => {
    // Сканер — отдельный потомок провайдера: его размонтирование не останавливает насос.
    const upload = jest.fn(async () => 1);
    let scan!: ReturnType<typeof useNativeScanPhotoSession>;
    function Scanner() {
      scan = useNativeScanPhotoSession({ databaseId: 'main', offlineMode: true, resolveEquipment: async () => record('A', 101) });
      return null;
    }
    const tree = (offline: boolean, open: boolean) => createElement(
      QueueHarness,
      { owner: 15, offline, upload },
      open ? createElement(Scanner) : null,
    );
    const view = await render(tree(true, true));
    await act(async () => { await scan.selectTarget(qr('A')); });
    await act(async () => { scan.enqueue(shot('a1.jpg')); });

    // Сканер закрыт (размонтирован), сети всё ещё нет: снимок ждёт, ничего не уходит.
    await view.rerender(tree(true, false));
    expect(upload).not.toHaveBeenCalled();

    // Сеть вернулась уже без сканера: провайдер сам доводит снимок до сервера.
    await view.rerender(tree(false, false));
    await waitFor(() => expect(removePendingPhoto).toHaveBeenCalledTimes(1));
    expect(upload).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('after an app restart uploads the shots that never left the device and then forgets them', async () => {
    (loadPendingPhotos as jest.Mock).mockResolvedValueOnce([
      { id: 'ph-1', userId: 15, itemId: 101, databaseId: 'main', invNo: 'A', file: shot('lost.jpg') },
    ]);
    const { upload, hook } = await setup();
    const { result } = hook;

    // Ключ загрузки — id записи на диске, а не путь к копии: повтор после перезапуска не создаст дубль.
    await waitFor(() => expect(upload).toHaveBeenCalledWith(101, expect.objectContaining({ name: 'lost.jpg', uploadKey: 'ph-1' }), 'main', expect.anything()));
    await waitFor(() => expect(removePendingPhoto).toHaveBeenCalledWith('ph-1'));
    expect(result.current.totalPending).toBe(0);
  });

  it('restores offline without a single request', async () => {
    (loadPendingPhotos as jest.Mock).mockResolvedValueOnce([
      { id: 'ph-1', userId: 15, itemId: 101, databaseId: 'main', invNo: 'A', file: shot('lost.jpg') },
    ]);
    const { upload, hook } = await setup({ offlineMode: true });
    const { result } = hook;

    await waitFor(() => expect(result.current.totalPending).toBe(1));
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(upload).not.toHaveBeenCalled();
    expect(getEquipment).not.toHaveBeenCalled();
  });

  it('deferred id: restores, resolves online, binds on disk before the first POST and uploads', async () => {
    const calls: string[] = [];
    (bindPendingPhotoItem as jest.Mock).mockImplementation(async () => { calls.push('bind'); });
    (loadPendingPhotos as jest.Mock).mockResolvedValueOnce([
      {
        id: 'ph-def', userId: 15, itemId: 0, databaseId: 'main', invNo: 'A',
        serialNo: 'SN-1', resolveOnReconnect: true, file: shot('deferred.jpg'),
      },
    ]);
    (getEquipment as jest.Mock).mockResolvedValue(record('A', 555, { serial_no: 'SN-1' }));
    const upload = jest.fn(async () => { calls.push('upload'); return 3; });
    const { hook, control } = await setup({ upload, offlineMode: true });
    const { result } = hook;

    await waitFor(() => expect(result.current.totalPending).toBe(1));
    expect(getEquipment).not.toHaveBeenCalled();

    control.offline = false;
    await act(async () => { hook.rerender({ offline: false }); });
    await waitFor(() => expect(upload).toHaveBeenCalledWith(555, expect.objectContaining({ uploadKey: 'ph-def' }), 'main', expect.anything()));
    expect(getEquipment).toHaveBeenCalledWith('A', 'main');
    expect(bindPendingPhotoItem).toHaveBeenCalledWith(15, 'ph-def', 555);
    // Связывание на диске строго раньше первого POST.
    expect(calls).toEqual(['bind', 'upload']);
    await waitFor(() => expect(removePendingPhoto).toHaveBeenCalledWith('ph-def'));
  });

  it('deferred id: mismatched serial or database never uploads and stays failed', async () => {
    (loadPendingPhotos as jest.Mock).mockResolvedValueOnce([
      {
        id: 'ph-def', userId: 15, itemId: 0, databaseId: 'main', invNo: 'A',
        serialNo: 'SN-1', resolveOnReconnect: true, file: shot('deferred.jpg'),
      },
    ]);
    (getEquipment as jest.Mock).mockResolvedValue(record('A', 555, { serial_no: 'OTHER' }));
    const upload = jest.fn(async () => 1);
    const { hook, control } = await setup({ upload, offlineMode: true });
    const { result } = hook;

    await waitFor(() => expect(result.current.totalPending).toBe(1));
    control.offline = false;
    await act(async () => { hook.rerender({ offline: false }); });
    await waitFor(() => expect(result.current.totalFailed).toBe(1));
    expect(upload).not.toHaveBeenCalled();
    expect(bindPendingPhotoItem).not.toHaveBeenCalled();
    expect(removePendingPhoto).not.toHaveBeenCalled();
  });

  it('disk failure is honest: no queued status, localized error, retry re-persists the same id', async () => {
    (persistPendingPhoto as jest.Mock).mockResolvedValueOnce(null);
    const upload = jest.fn(async () => 1);
    const { hook } = await setup({ upload });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('a1.jpg')); });
    await waitFor(() => expect(result.current.failedCount).toBe(1));
    expect(result.current.lastError).toContain('Не сохранено на устройстве');
    expect(upload).not.toHaveBeenCalled();

    const firstId = (persistPendingPhoto as jest.Mock).mock.calls.at(-1)[0].id;
    await act(async () => { result.current.retryFailed(); });
    await waitFor(() => expect((persistPendingPhoto as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(2));
    expect((persistPendingPhoto as jest.Mock).mock.calls.at(-1)[0].id).toBe(firstId);
    await waitFor(() => expect(upload).toHaveBeenCalled());
  });

  it('retry is scoped to the matching equipment only', async () => {
    const upload = jest.fn(async (_id: number, file: EquipmentPhotoFile) => {
      const first = upload.mock.calls.filter(([, f]) => (f as EquipmentPhotoFile).name === file.name).length === 1;
      if (file.name.includes('fail') && first) throw new Error('Network Error');
      return 1;
    });
    const { hook } = await setup({ upload });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('fail-a.jpg')); });
    await waitFor(() => expect(result.current.failedCount).toBe(1));
    const targetA = result.current.target;
    await act(async () => { await result.current.selectTarget(qr('B')); });
    await act(async () => { result.current.enqueue(shot('fail-b.jpg')); });
    await waitFor(() => expect(result.current.failedCount).toBe(1));
    expect(result.current.totalFailed).toBe(2);

    const callsBefore = upload.mock.calls.length;
    // Повтор по B трогает только снимок B.
    await act(async () => { result.current.retryFailed(); });
    await waitFor(() => expect(upload.mock.calls.length).toBeGreaterThan(callsBefore));
    expect(result.current.totalFailed).toBe(1);
    expect(targetA).not.toBeNull();
  });

  it('same inv number in different databases stays a different target', async () => {
    const upload = jest.fn(async () => 1);
    const { hook } = await setup({ upload });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A', 'main')); });
    expect(result.current.target?.databaseId).toBe('main');
    // Тот же инв. номер из другой базы — другая техника: запрос идёт заново.
    await act(async () => { await result.current.selectTarget(qr('A', 'spb')); });
    expect(result.current.target?.databaseId).toBe('spb');
  });

  it('keeps a disk copy of every shot until it reaches the server', async () => {
    let release: (() => void) | null = null;
    const upload = jest.fn(async () => { await new Promise<void>((resolve) => { release = resolve; }); return 1; });
    const { hook } = await setup({ upload });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('a1.jpg')); });
    expect(persistPendingPhoto).toHaveBeenCalledWith(expect.objectContaining({ itemId: 101, invNo: 'A' }));
    expect(removePendingPhoto).not.toHaveBeenCalled();

    await act(async () => { release?.(); });
    await waitFor(() => expect(removePendingPhoto).toHaveBeenCalledTimes(1));
  });

  it('does not treat a zero file_no as success: copy stays and the shot is failed', async () => {
    const upload = jest.fn(async () => 0);
    const { hook } = await setup({ upload });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('a1.jpg')); });
    await waitFor(() => expect(result.current.failedCount).toBe(1));
    expect(removePendingPhoto).not.toHaveBeenCalled();
    expect(result.current.uploadedCount).toBe(0);
  });

  it('asks the store only for the signed-in user and does not restore without one', async () => {
    const { upload, hook } = await setup();
    void hook;
    await waitFor(() => expect(loadPendingPhotos).toHaveBeenCalledWith(15));
    expect(upload).not.toHaveBeenCalled();
  });

  it('drops the disk copy of a failed shot only when the user discards it', async () => {
    const upload = jest.fn(async () => { throw new Error('Network Error'); });
    const { hook } = await setup({ upload });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('a1.jpg')); });
    await waitFor(() => expect(result.current.failedCount).toBe(1));
    expect(removePendingPhoto).not.toHaveBeenCalled();

    await act(async () => { result.current.discardFailed(); });
    await waitFor(() => expect(removePendingPhoto).toHaveBeenCalledTimes(1));
  });

  it('owner change aborts the upload and never sends under the new owner', async () => {
    let aborted = false;
    const upload = jest.fn((_id: number, _file: EquipmentPhotoFile, _db: string | undefined, options: { signal?: AbortSignal }) => new Promise<number>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    }));
    const { hook, control } = await setup({ upload: upload as unknown as jest.Mock });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('a1.jpg')); });
    await waitFor(() => expect(upload).toHaveBeenCalled());

    // Смена владельца: отправка прерывается, снимок не уходит под чужой учёткой.
    control.owner = 77;
    await act(async () => { hook.rerender({ offline: false }); });
    expect(aborted).toBe(true);
    await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('connection drop aborts the active upload and returns it to the queue without failure', async () => {
    let rejectUpload: ((e: Error) => void) | null = null;
    const upload = jest.fn((_id: number, _file: EquipmentPhotoFile, _db: string | undefined, options: { signal?: AbortSignal }) => new Promise<number>((resolve, reject) => {
      rejectUpload = reject;
      options.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      void resolve;
    }));
    const { hook, control } = await setup({ upload });
    const { result } = hook;

    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('a1.jpg')); });
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));

    // Связь упала посреди загрузки: отмена — не ошибка, снимок ждёт сети.
    control.offline = true;
    await act(async () => { hook.rerender({ offline: true }); });
    await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    expect(result.current.failedCount).toBe(0);
    expect(result.current.pendingCount).toBe(1);
    void rejectUpload;
  });

    it('deferred lookup 404 fails permanently without spinning and the next job still uploads', async () => {
    const notFound = Object.assign(new Error('Request failed with status code 404'), { response: { status: 404 } });
    (loadPendingPhotos as jest.Mock).mockResolvedValueOnce([
      {
        id: 'ph-404', userId: 15, itemId: 0, databaseId: 'main', invNo: 'GHOST',
        serialNo: 'SN-X', resolveOnReconnect: true, file: shot('ghost.jpg'),
      },
      {
        id: 'ph-ok', userId: 15, itemId: 202, databaseId: 'main', invNo: 'B',
        file: shot('ok.jpg'),
      },
    ]);
    (getEquipment as jest.Mock).mockRejectedValue(notFound);
    const upload = jest.fn(async () => 5);
    const { hook, control } = await setup({ upload, offlineMode: true });
    const { result } = hook;

    await waitFor(() => expect(result.current.totalPending).toBe(2));
    control.offline = false;
    await act(async () => { hook.rerender({ offline: false }); });

    // 404 — окончательный отказ: снимок помечен, копия не удалена, повторов нет.
    await waitFor(() => expect(result.current.totalFailed).toBe(1));
    // Следующий снимок не зарезан зависшим первым: ушёл сразу после него.
    await waitFor(() => expect(upload).toHaveBeenCalledWith(202, expect.objectContaining({ uploadKey: 'ph-ok' }), 'main', expect.anything()));
    // Насос не крутится на зависшем снимке: после первой попытки новых поисков нет.
    const lookups = (getEquipment as jest.Mock).mock.calls.length;
    expect(lookups).toBe(1);
    await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    expect((getEquipment as jest.Mock).mock.calls.length).toBe(lookups);
    expect(removePendingPhoto).not.toHaveBeenCalledWith('ph-404');
  });

  it('deferred lookup with a network error retries on the next online edge instead of spinning', async () => {
    (loadPendingPhotos as jest.Mock).mockResolvedValueOnce([
      {
        id: 'ph-net', userId: 15, itemId: 0, databaseId: 'main', invNo: 'A',
        serialNo: 'SN-1', resolveOnReconnect: true, file: shot('net.jpg'),
      },
    ]);
    (getEquipment as jest.Mock)
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValue(record('A', 555, { serial_no: 'SN-1' }));
    const upload = jest.fn(async () => 7);
    const { hook, control } = await setup({ upload, offlineMode: true });
    const { result } = hook;

    await waitFor(() => expect(result.current.totalPending).toBe(1));
    control.offline = false;
    await act(async () => { hook.rerender({ offline: false }); });
    // Сбой связи при поиске — не окончательный: снимок ждёт следующего окна сети.
    await waitFor(() => expect(result.current.totalFailed).toBe(1));
    expect(upload).not.toHaveBeenCalled();
    const lookups = (getEquipment as jest.Mock).mock.calls.length;
    await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    expect((getEquipment as jest.Mock).mock.calls.length).toBe(lookups);

    // Сеть мигнула и вернулась: автоповтор достаёт снимок и доводит до сервера.
    control.offline = true;
    await act(async () => { hook.rerender({ offline: true }); });
    control.offline = false;
    await act(async () => { hook.rerender({ offline: false }); });
    await waitFor(() => expect(upload).toHaveBeenCalledWith(555, expect.objectContaining({ uploadKey: 'ph-net' }), 'main', expect.anything()));
  });

  it('a queue callback captured before the owner change cannot enqueue, retry or discard after it', async () => {
    const upload = jest.fn(async () => 1);
    const { hook, control } = await setup({ upload });
    const { result } = hook;
    const target = { invNo: 'A', databaseId: 'main', itemId: 101, title: 'A' };
    const staleEnqueue = result.current.enqueue;
    const staleRetry = result.current.retryFailed;
    const staleDiscard = result.current.discardFailed;

    // Владелец сменился: старые замыкания не должны ничего ставить в новую очередь.
    control.owner = 22;
    await act(async () => { hook.rerender({ offline: false }); });

    let accepted = true;
    await act(async () => {
      accepted = staleEnqueue(shot('stale.jpg'), target);
      staleRetry(target);
      staleDiscard(target);
    });
    expect(accepted).toBe(false);
    expect(result.current.totalPending).toBe(0);
    expect(persistPendingPhoto).not.toHaveBeenCalled();
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  });

  it('a restored shot with a missing file never uploads, even on manual retry, but can be discarded', async () => {
    (loadPendingPhotos as jest.Mock).mockResolvedValueOnce([
      {
        id: 'ph-broken', userId: 15, itemId: 101, databaseId: 'main', invNo: 'A',
        file: shot('gone.jpg'), unavailable: true,
      },
    ]);
    const upload = jest.fn(async () => 1);
    const { hook } = await setup({ upload });
    const { result } = hook;

    // Цель выбрана, чтобы область ошибок совпадала с восстановленным снимком.
    await act(async () => { await result.current.selectTarget(qr('A')); });
    // Восстановление честно показывает постоянную ошибку вместо молчаливого исчезновения.
    await waitFor(() => expect(result.current.totalFailed).toBe(1));
    expect(result.current.lastError).toContain('отсутствует или повреждён');
    expect(upload).not.toHaveBeenCalled();

    // Ручной повтор не воскрешает битый файл: отправлять нечего.
    await act(async () => { result.current.retryFailed({ invNo: 'A', databaseId: 'main', itemId: 101, title: 'A' }); });
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(upload).not.toHaveBeenCalled();
    expect(result.current.totalFailed).toBe(1);

    // Отбросить можно: запись уходит с диска, снимок исчезает из очереди.
    await act(async () => { result.current.discardFailed({ invNo: 'A', databaseId: 'main', itemId: 101, title: 'A' }); });
    expect(result.current.totalFailed).toBe(0);
    await waitFor(() => expect(removePendingPhoto).toHaveBeenCalledWith('ph-broken'));
  });

describe('automatic retry', () => {
  it('resumes a single photo when reconnection precedes the upload abort rejection', async () => {
    let rejectUpload!: (error: Error) => void;
    const upload = jest.fn()
      .mockImplementationOnce(() => new Promise<number>((_, reject) => { rejectUpload = reject; }))
      .mockResolvedValue(1);
    const { hook, control } = await setup({ upload });
    const { result } = hook;
    await act(async () => { await result.current.selectTarget(qr('A')); });
    await act(async () => { result.current.enqueue(shot('interrupted.jpg')); });
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    control.offline = true;
    await act(async () => { hook.rerender({ offline: true }); });
    expect(upload.mock.calls[0][3].signal.aborted).toBe(true);
    control.offline = false;
    await act(async () => { hook.rerender({ offline: false }); });
    expect(upload).toHaveBeenCalledTimes(1);
    await act(async () => { rejectUpload(new Error('aborted')); });
    await waitFor(() => expect(result.current.uploadedCount).toBe(1));
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[1][1].uploadKey).toBe(upload.mock.calls[0][1].uploadKey);
  });

    it.each(['network', 'server'])('retries only transient photo failures after %s recovery', async (source) => {
      const upload = jest.fn(async (_itemId: number, file: EquipmentPhotoFile) => {
        if (file.name === 'bad.jpg') throw Object.assign(new Error('Unprocessable'), { response: { status: 422 } });
        if (upload.mock.calls.filter(([, f]) => (f as EquipmentPhotoFile).name === file.name).length === 1) throw new Error('Network Error');
        return 1;
      });
      const { hook, control } = await setup({ upload: upload as unknown as jest.Mock });
      const { result } = hook;

      await act(async () => { await result.current.selectTarget(qr('A')); });
      await act(async () => {
        result.current.enqueue(shot('net.jpg'));
        result.current.enqueue(shot('bad.jpg'));
      });
      await waitFor(() => expect(result.current.failedCount).toBe(2));

      control.offline = source === 'network';
      control.serverOk = source !== 'server';
      await act(async () => { hook.rerender({ offline: control.offline }); });
      expect(upload).toHaveBeenCalledTimes(2);
      control.offline = false;
      control.serverOk = true;
      await act(async () => { hook.rerender({ offline: false }); });

      await waitFor(() => expect(result.current.uploadedCount).toBe(1));
      expect(result.current.failedCount).toBe(1);
      expect(upload).toHaveBeenCalledTimes(3);
      expect(upload.mock.calls[2][1].uploadKey).toBe(upload.mock.calls[0][1].uploadKey);
      expect(upload.mock.calls.filter(([, f]) => (f as EquipmentPhotoFile).name === 'bad.jpg')).toHaveLength(1);
    });

    it('resends a shot that failed on a hung connection when the app returns to the foreground', async () => {
      let stateListener: ((state: AppStateStatus) => void) | undefined;
      jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
        stateListener = listener;
        return { remove: jest.fn() };
      });
      const upload = jest.fn()
        .mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }))
        .mockResolvedValue(1);
      const { hook } = await setup({ upload });
      const { result } = hook;

      await act(async () => { await result.current.selectTarget(qr('A')); });
      await act(async () => { result.current.enqueue(shot('a1.jpg')); });
      await waitFor(() => expect(result.current.failedCount).toBe(1));

      await act(async () => { stateListener?.('active'); });
      await waitFor(() => expect(result.current.uploadedCount).toBe(1));
      jest.restoreAllMocks();
    });
  });
});

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { AppState } from 'react-native';
import { getEquipment, type EquipmentPhotoFile } from '../api/databaseApi';
import { formatApiError } from '../api/formatError';
import { useAuth, useServerCheck } from '../auth/AuthContext';
import { logChatDevice } from '../diagnostics/chatDeviceLog';
import { isNativeOfflineReadOnly } from '../offline/nativeOfflinePolicy';
import { matchesEquipmentRecord } from './nativeDatabaseSnapshot';
import {
  bindPendingPhotoItem,
  loadPendingPhotos,
  persistPendingPhoto,
  removePendingPhoto,
} from './pendingPhotoStore';
import {
  isPermanentFailure,
  LegacyUploadRequired,
  PermanentUploadError,
  uploadPhotoResumable,
} from './resumablePhotoUpload';
import type { ScanPhotoTarget } from './useNativeScanPhotoSession';

// Единая очередь фото оборудования: живёт у корня приложения, поэтому снимки
// догружаются после закрытия сканера и карточки, а дисковые копии — после перезапуска.

export type EquipmentPhotoJobStatus = 'saving' | 'queued' | 'uploading' | 'failed';

export type EquipmentPhotoJob = {
  id: number;
  ownerId: number;
  invNo: string;
  itemId: number;
  databaseId: string;
  serialNo?: string;
  resolveOnReconnect?: boolean;
  file: EquipmentPhotoFile;
  status: EquipmentPhotoJobStatus;
  error: string;
  permanent?: boolean;
  /** Снимок не удалось записать на устройство: повтор сперва сохраняет его снова. */
  diskError?: boolean;
  /** Копия на диске пропала или повреждена: отправлять нечего, только отбросить. */
  unavailable?: boolean;
  pendingId?: string;
};

export type EquipmentPhotoQueue = {
  userId: number;
  jobs: EquipmentPhotoJob[];
  doneByTarget: Record<string, number>;
  enqueue: (file: EquipmentPhotoFile, target: ScanPhotoTarget) => boolean;
  retryFailed: (target: ScanPhotoTarget) => void;
  discardFailed: (target: ScanPhotoTarget) => void;
};

export const normalizeEquipmentInvNo = (value: string) => String(value || '').trim().toLocaleUpperCase('ru-RU');

// Счётчики и повторы группируются по базе и инвентарному номеру: внутри базы
// инвентарный номер однозначен, а id техники может быть ещё неизвестен (офлайн-каталог).
export function equipmentPhotoTargetKey(databaseId: string, invNo: string): string {
  return JSON.stringify([String(databaseId || '').trim(), normalizeEquipmentInvNo(invNo)]);
}

const DISK_ERROR_TEXT = 'Не сохранено на устройстве. Проверьте свободное место и повторите.';
const CHANGED_ERROR_TEXT = 'Данные техники изменились. Проверьте карточку.';

// Экспортирован для тестовых обёрток: приложение использует только провайдер ниже.
export const EquipmentPhotoQueueContext = createContext<EquipmentPhotoQueue | null>(null);
const QueueContext = EquipmentPhotoQueueContext;

// null вне провайдера: без очереди офлайн-снимок нельзя молча «отправить» — он пропадёт.
export function useEquipmentPhotoQueue(): EquipmentPhotoQueue | null {
  return useContext(QueueContext);
}

export function useEquipmentPhotoQueueState(
  userId: number,
  offlineMode: boolean,
  uploadPhoto: typeof uploadPhotoResumable,
  serverOk?: boolean,
): EquipmentPhotoQueue {
  const [jobs, setJobs] = useState<EquipmentPhotoJob[]>([]);
  const [doneByTarget, setDoneByTarget] = useState<Record<string, number>>({});

  const jobsRef = useRef<EquipmentPhotoJob[]>([]);
  const pumpingRef = useRef(false);
  const wakeRequestedRef = useRef(false);
  const idRef = useRef(0);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const offlineModeRef = useRef(offlineMode);
  const userIdRef = useRef(userId);
  const uploadRef = useRef(uploadPhoto);
  const persistRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const abortRef = useRef<AbortController | null>(null);

  offlineModeRef.current = offlineMode;
  userIdRef.current = userId;
  useEffect(() => { uploadRef.current = uploadPhoto; }, [uploadPhoto]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      abortRef.current?.abort();
    };
  }, []);

  const commitJobs = useCallback((next: EquipmentPhotoJob[]) => {
    jobsRef.current = next;
    if (mountedRef.current) setJobs(next);
  }, []);

  const patchJob = useCallback((id: number, patch: Partial<EquipmentPhotoJob>) => {
    commitJobs(jobsRef.current.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));
  }, [commitJobs]);

  // Снимок дошёл до сервера (или отброшен явно): копию на диске можно удалить.
  const forgetPending = useCallback((pendingId?: string) => {
    if (!pendingId) return;
    const writing = persistRef.current.get(pendingId) || Promise.resolve();
    persistRef.current.delete(pendingId);
    void writing.then(() => removePendingPhoto(pendingId)).catch(() => undefined);
  }, []);

  const failJob = useCallback((id: number, error: string, permanent: boolean, extra: Partial<EquipmentPhotoJob> = {}) => {
    patchJob(id, { status: 'failed', error, permanent, ...extra });
  }, [patchJob]);

  // Дисковое сохранение: статус 'saving' до тех пор, пока копия не проверена.
  // Только после этого снимок считается поставленным в очередь.
  const persistJob = useCallback(async (jobId: number, generation: number) => {
    const job = jobsRef.current.find((entry) => entry.id === jobId);
    if (!job || !job.pendingId) return;
    const writing = persistPendingPhoto({
      id: job.pendingId,
      userId: job.ownerId,
      itemId: job.itemId,
      databaseId: job.databaseId,
      invNo: job.invNo,
      serialNo: job.serialNo,
      resolveOnReconnect: job.resolveOnReconnect,
      file: job.file,
    });
    persistRef.current.set(job.pendingId, writing);
    const stored = await writing;
    if (!mountedRef.current || generation !== generationRef.current) return;
    const current = jobsRef.current.find((entry) => entry.id === jobId);
    if (!current || current.status !== 'saving') return;
    if (!stored) {
      failJob(jobId, DISK_ERROR_TEXT, false, { diskError: true });
      return;
    }
    patchJob(jobId, {
      status: 'queued',
      error: '',
      diskError: false,
      // Ключ тот же, что у копии на диске: после перезапуска повтор не создаст второе фото.
      file: { uri: stored.file.uri, name: stored.file.name, mimeType: stored.file.mimeType, uploadKey: stored.id },
    });
    pumpRef.current?.();
  }, [failJob, patchJob]);

  // Отложенное связывание: строка офлайн-каталога без id. Перед первым POST
  // узнаём настоящий itemId и записываем его в дисковую очередь — повтор после
  // обрыва не сможет уйти на другую технику.
  const resolveDeferredItem = useCallback(async (
    job: EquipmentPhotoJob,
    generation: number,
    signal: AbortSignal,
  ): Promise<number> => {
    // Ошибку поиска НЕ прячем: она уходит в общий catch насоса и помечает снимок
    // (404 и прочие 4xx — окончательно, сбой связи — до следующего окна сети).
    // Иначе снимок остался бы queued и насос крутился бы на нём бесконечно.
    const fresh = await getEquipment(job.invNo, job.databaseId);
    if (!mountedRef.current || generation !== generationRef.current || signal.aborted) return -1;
    const itemId = Number(fresh?.id);
    const serialFresh = normalizeEquipmentInvNo(String(fresh?.serial_no || ''));
    const serialJob = normalizeEquipmentInvNo(String(job.serialNo || ''));
    if (
      !matchesEquipmentRecord(fresh, job.databaseId, job.invNo)
      || !Number.isSafeInteger(itemId)
      || itemId <= 0
      || (serialJob && serialFresh !== serialJob)
    ) {
      failJob(job.id, CHANGED_ERROR_TEXT, true);
      return -1;
    }
    try {
      if (job.pendingId) await bindPendingPhotoItem(job.ownerId, job.pendingId, itemId);
    } catch {
      failJob(job.id, CHANGED_ERROR_TEXT, true);
      return -1;
    }
    if (!mountedRef.current || generation !== generationRef.current || signal.aborted) return -1;
    // После связывания на диске и до первого POST: владелец/сеть могли смениться за время await.
    if (job.ownerId !== userIdRef.current || offlineModeRef.current || isNativeOfflineReadOnly()) return -1;
    patchJob(job.id, { itemId, resolveOnReconnect: false });
    return itemId;
  }, [failJob, patchJob]);

  const pump = useCallback(async () => {
    if (pumpingRef.current) {
      // Насос занят: запоминаем просьбу и подхватываем её один раз по завершении.
      wakeRequestedRef.current = true;
      return;
    }
    pumpingRef.current = true;
    try {
      for (;;) {
        if (!mountedRef.current) return;
        // Перед каждым файлом перепроверяем владельца, сеть и политику офлайна:
        // очередь не должна ничего отправлять под чужой учётной записью или без сети.
        if (offlineModeRef.current || isNativeOfflineReadOnly() || !(userIdRef.current > 0)) return;
        const generation = generationRef.current;
        const job = jobsRef.current.find((entry) => entry.status === 'queued');
        if (!job) return;
        if (job.ownerId !== userIdRef.current) return;
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          let itemId = job.itemId;
          if (job.resolveOnReconnect || !(itemId > 0)) {
            const resolved = await resolveDeferredItem(job, generation, controller.signal);
            if (resolved < 0) {
              // Отмена (сеть ушла, сменился владелец) — тихо выходим; окончательная
              // ошибка связывания уже записана в снимок — переходим к следующему.
              if (controller.signal.aborted || generation !== generationRef.current || !mountedRef.current) return;
              continue;
            }
            itemId = resolved;
          }
          if (!mountedRef.current || generation !== generationRef.current || controller.signal.aborted) return;
          patchJob(job.id, { status: 'uploading' });
          const startedAt = Date.now();
          let fileNo = 0;
          try {
            fileNo = await uploadRef.current(itemId, job.file, job.databaseId || undefined, { signal: controller.signal });
          } catch (cause) {
            if (controller.signal.aborted) {
              // Обрыв по нашей отмене (сеть ушла, сменился пользователь): тихо возвращаем в очередь.
              patchJob(job.id, { status: 'queued', error: '' });
              return;
            }
            throw cause;
          }
          if (!mountedRef.current || generation !== generationRef.current) return;
          if (!(Number(fileNo) > 0)) {
            // Сервер не подтвердил номер фото: локальную копию не удаляем, снимок не теряем.
            failJob(job.id, 'Сервер не подтвердил загрузку фото. Повторите позже.', false);
            continue;
          }
          logChatDevice('photo_upload_ok', { ms: Date.now() - startedAt });
          commitJobs(jobsRef.current.filter((entry) => entry.id !== job.id));
          forgetPending(job.pendingId);
          if (mountedRef.current) {
            const key = equipmentPhotoTargetKey(job.databaseId, job.invNo);
            setDoneByTarget((current) => ({ ...current, [key]: (current[key] || 0) + 1 }));
          }
        } catch (cause) {
          if (!mountedRef.current || generation !== generationRef.current) return;
          if (controller.signal.aborted) {
            patchJob(job.id, { status: 'queued', error: '' });
            return;
          }
          // Пользователю — понятный русский текст, а не сырой axios/сетевой сбой.
          let message = formatApiError(cause, 'Не удалось загрузить фото');
          if (cause instanceof LegacyUploadRequired) {
            message = 'Сервер не принял загрузку фото. Обновите сервер или приложение.';
          } else if (Number((cause as { response?: { status?: unknown } })?.response?.status || 0) === 404) {
            // Отложенная техника, которую не нашли, — это не устаревшее приложение:
            // честно говорим про базу/инвентарный номер. Для известной техники 404 — точка загрузки.
            message = job.resolveOnReconnect
              ? 'Техника не найдена. Проверьте базу и инвентарный номер.'
              : 'Не удалось найти загрузку. Проверьте карточку и повторите.';
          }
          const status = Number((cause as { response?: { status?: unknown } })?.response?.status || 0);
          const code = String((cause as { code?: unknown })?.code || 'none').replace(/[^a-zA-Z0-9_.:+-]/g, '').slice(0, 32);
          logChatDevice('photo_upload_fail', { ms: 0, http: status, code: code || 'none' });
          const permanent = cause instanceof PermanentUploadError
            || cause instanceof LegacyUploadRequired
            || isPermanentFailure(cause);
          failJob(job.id, message, permanent);
        } finally {
          if (abortRef.current === controller) abortRef.current = null;
        }
      }
    } finally {
      pumpingRef.current = false;
      // Только явно запрошенный повтор: иначе зависший отложенный снимок крутил бы насос бесконечно.
      if (wakeRequestedRef.current) {
        wakeRequestedRef.current = false;
        if (!offlineModeRef.current && !isNativeOfflineReadOnly() && userIdRef.current > 0 && mountedRef.current) {
          void pump();
        }
      }
    }
  }, [commitJobs, failJob, forgetPending, patchJob, resolveDeferredItem]);

  const pumpRef = useRef<() => void>(() => undefined);
  useEffect(() => { pumpRef.current = () => { void pump(); }; }, [pump]);

  // Постановка: сперва 'saving' и дисковая копия, отправка — только из проверенной копии.
  const enqueue = useCallback((file: EquipmentPhotoFile, target: ScanPhotoTarget): boolean => {
    const owner = userIdRef.current;
    // Устаревшее замыкание прошлого владельца не имеет права ставить снимки в новую очередь.
    if (!mountedRef.current || !(owner > 0) || owner !== userId) return false;
    const databaseId = String(target.databaseId || '').trim();
    const invNo = String(target.invNo || '').trim();
    if (!databaseId || !invNo) return false;
    const itemId = Number(target.itemId);
    const deferred = target.resolveOnReconnect === true && itemId === 0;
    if (!deferred && (!Number.isSafeInteger(itemId) || itemId <= 0)) return false;
    idRef.current += 1;
    const pendingId = `ph-${Date.now().toString(36)}-${idRef.current}-${Math.random().toString(36).slice(2, 8)}`;
    const generation = generationRef.current;
    const job: EquipmentPhotoJob = {
      id: idRef.current,
      ownerId: owner,
      invNo,
      itemId: deferred ? 0 : itemId,
      databaseId,
      serialNo: target.serialNo || '',
      resolveOnReconnect: deferred,
      file: { ...file, uploadKey: pendingId },
      status: 'saving',
      error: '',
      pendingId,
    };
    commitJobs([...jobsRef.current, job]);
    void persistJob(job.id, generation);
    return true;
  }, [commitJobs, persistJob, userId]);

  // После перезапуска приложения догружаем снимки, которые не успели уйти.
  // Офлайн они просто восстанавливаются в очередь — без единого запроса.
  useEffect(() => {
    let cancelled = false;
    if (!(userId > 0)) return undefined;
    void loadPendingPhotos(userId).then((entries) => {
      if (cancelled || !mountedRef.current || !entries.length) return;
      if (userIdRef.current !== userId) return;
      const known = new Set(jobsRef.current.map((job) => job.pendingId));
      const restored = entries.filter((entry) => !known.has(entry.id)).map((entry): EquipmentPhotoJob => {
        idRef.current += 1;
        const broken = entry.unavailable === true;
        return {
          id: idRef.current,
          ownerId: Number(entry.userId),
          invNo: entry.invNo,
          itemId: Number(entry.itemId) || 0,
          databaseId: entry.databaseId,
          serialNo: entry.serialNo || '',
          resolveOnReconnect: entry.resolveOnReconnect === true && !(Number(entry.itemId) > 0),
          file: { uri: entry.file.uri, name: entry.file.name, mimeType: entry.file.mimeType, uploadKey: entry.id },
          // Пропавшая или урезанная копия — честная постоянная ошибка, а не «пустая» очередь:
          // отправлять битый файл нельзя даже вручную, снимок можно только отбросить.
          status: broken ? 'failed' : 'queued',
          error: broken ? 'Файл снимка отсутствует или повреждён. Сделайте новое фото.' : '',
          permanent: broken || undefined,
          unavailable: broken || undefined,
          pendingId: entry.id,
        };
      });
      if (!restored.length) return;
      // Не дублируем снимки, которые прямо сейчас сохраняются на диск.
      const saving = new Set(jobsRef.current.map((job) => job.pendingId));
      const fresh = restored.filter((entry) => !saving.has(entry.pendingId));
      if (!fresh.length) return;
      commitJobs([...jobsRef.current, ...fresh]);
      void pump();
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [commitJobs, pump, userId]);

  // Смена владельца или прав: прерываем отправку, очередь в памяти обнуляем —
  // дисковые копии остаются и восстановятся, когда вернётся их владелец.
  const firstOwnerRef = useRef(userId);
  useEffect(() => {
    if (firstOwnerRef.current === userId) return;
    firstOwnerRef.current = userId;
    generationRef.current += 1;
    wakeRequestedRef.current = false;
    abortRef.current?.abort();
    persistRef.current.clear();
    commitJobs([]);
    setDoneByTarget({});
  }, [commitJobs, userId]);

  // Одинаковые инв. номера в разных базах не пересекаются; когда обе стороны знают
  // id техники — требуем совпадения, отложенный снимок (id 0) подпадает по ключу базы+инв.
  const sameScope = useCallback((entry: EquipmentPhotoJob, target: ScanPhotoTarget) => {
    if (equipmentPhotoTargetKey(entry.databaseId, entry.invNo) !== equipmentPhotoTargetKey(target.databaseId, target.invNo)) return false;
    const targetItem = Number(target.itemId);
    if (targetItem > 0 && entry.itemId > 0 && entry.itemId !== targetItem) return false;
    return true;
  }, []);

  const retryFailed = useCallback((target: ScanPhotoTarget) => {
    if (!mountedRef.current || userIdRef.current !== userId || !(userId > 0)) return;
    const scoped = jobsRef.current.filter((entry) => (
      entry.status === 'failed' && !entry.unavailable && sameScope(entry, target)
    ));
    if (!scoped.length) return;
    const generation = generationRef.current;
    const diskBroken = scoped.filter((entry) => entry.diskError);
    commitJobs(jobsRef.current.map((entry) => (
      scoped.includes(entry)
        ? { ...entry, status: entry.diskError ? 'saving' : 'queued', error: '', permanent: false }
        : entry
    )));
    diskBroken.forEach((entry) => { void persistJob(entry.id, generation); });
    void pump();
  }, [commitJobs, persistJob, pump, sameScope, userId]);

  // Автоповтор: только то, что упало из-за связи. Отказ сервера повторять без
  // участия человека бессмысленно — такие снимки ждут кнопки «Повторить».
  const retryRecoverable = useCallback((reason: string) => {
    const recoverable = jobsRef.current.filter((entry) => entry.status === 'failed' && !entry.permanent && !entry.diskError);
    const hasQueued = jobsRef.current.some((entry) => entry.status === 'queued');
    // При быстром возврате сети отменённая загрузка ещё может числиться
    // активной. pump запомнит запрос и продолжит после возврата фото в очередь.
    if (!recoverable.length && !hasQueued && !abortRef.current?.signal.aborted) return;
    if (recoverable.length) {
      logChatDevice('photo_auto_retry', { n: recoverable.length, why: reason });
      commitJobs(jobsRef.current.map((entry) => (
        entry.status === 'failed' && !entry.permanent && !entry.diskError
          ? { ...entry, status: 'queued', error: '' }
          : entry
      )));
    }
    void pump();
  }, [commitJobs, pump]);

  // Сеть вернулась: и ждущие, и упавшие по связи уходят сами.
  const wasOfflineRef = useRef(offlineMode);
  const serverOkRef = useRef(serverOk);
  useEffect(() => {
    const wasOffline = wasOfflineRef.current;
    const serverRecovered = serverOkRef.current === false && serverOk === true;
    wasOfflineRef.current = offlineMode;
    serverOkRef.current = serverOk;
    if (offlineMode) {
      // Связь ушла: активную загрузку прерываем, снимок вернётся в очередь.
      abortRef.current?.abort();
      return;
    }
    if (wasOffline) retryRecoverable('online');
    else if (serverRecovered) retryRecoverable('server');
  }, [offlineMode, retryRecoverable, serverOk]);

  // Возврат в приложение: упавшее на зависшем соединении тоже уходит.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && !offlineModeRef.current) retryRecoverable('foreground');
    });
    return () => subscription.remove();
  }, [retryRecoverable]);

  const discardFailed = useCallback((target: ScanPhotoTarget) => {
    if (!mountedRef.current || userIdRef.current !== userId || !(userId > 0)) return;
    jobsRef.current
      .filter((entry) => entry.status === 'failed' && sameScope(entry, target))
      .forEach((entry) => forgetPending(entry.pendingId));
    commitJobs(jobsRef.current.filter((entry) => !(
      entry.status === 'failed' && sameScope(entry, target)
    )));
  }, [commitJobs, forgetPending, sameScope, userId]);

  return useMemo(() => ({
    userId,
    // Пока эффект смены владельца не отработал, чужие снимки уже не показываем.
    jobs: jobs.filter((entry) => entry.ownerId === userId),
    doneByTarget,
    enqueue,
    retryFailed,
    discardFailed,
  }), [userId, jobs, doneByTarget, enqueue, retryFailed, discardFailed]);
}

// Очередь одна на приложение и живёт выше экранов: закрытие сканера или карточки
// не останавливает загрузку. Провайдер не ключуется по аккаунту, чтобы не перемонтировать Stack.
export function EquipmentPhotoQueueProvider({ children }: PropsWithChildren) {
  const { user, offlineMode, hasPermission } = useAuth();
  const owner = hasPermission('database.read') && hasPermission('database.write') ? Number(user?.id || 0) : 0;
  const check = useServerCheck();
  const queue = useEquipmentPhotoQueueState(owner, offlineMode, uploadPhotoResumable, check?.ok);
  return <QueueContext.Provider value={queue}>{children}</QueueContext.Provider>;
}

import { useCallback, useEffect, useRef, useState } from 'react';
import type { EquipmentPhotoFile, EquipmentRecord } from '../api/databaseApi';
import type { InventoryQrPayload } from './nativeDatabaseModel';
import { matchesEquipmentRecord } from './nativeDatabaseSnapshot';
import {
  equipmentPhotoTargetKey,
  normalizeEquipmentInvNo,
  useEquipmentPhotoQueue,
} from './EquipmentPhotoQueue';

export type ScanPhotoTarget = {
  invNo: string;
  databaseId: string;
  itemId: number;
  title: string;
  /** Отложенное связывание: строка офлайн-каталога без id — itemId выясняется при первой сети. */
  serialNo?: string;
  resolveOnReconnect?: boolean;
};

export type ScanPhotoSelectResult =
  | { kind: 'selected'; target: ScanPhotoTarget }
  | { kind: 'same'; target: ScanPhotoTarget }
  | { kind: 'consumable' }
  | { kind: 'invalid' }
  | { kind: 'offline' }
  | { kind: 'missing'; invNo: string }
  | { kind: 'error' }
  | { kind: 'cancelled' };

// Быстрые фото по QR: сканируем технику, снимаем серию кадров. Сами снимки
// хранит и отправляет корневая очередь EquipmentPhotoQueue — закрытие сканера
// или перезапуск приложения их не теряет. Этот хук держит только выбор цели.
export function useNativeScanPhotoSession({
  databaseId,
  offlineMode,
  resolveEquipment,
}: {
  databaseId: string;
  offlineMode: boolean;
  resolveEquipment: (invNo: string, databaseId: string) => Promise<EquipmentRecord | null>;
}) {
  const queue = useEquipmentPhotoQueue();
  const [active, setActive] = useState(false);
  const [target, setTarget] = useState<ScanPhotoTarget | null>(null);

  const targetRef = useRef<ScanPhotoTarget | null>(null);
  const selectTokenRef = useRef(0);
  const mountedRef = useRef(true);
  const resolveRef = useRef(resolveEquipment);

  useEffect(() => { resolveRef.current = resolveEquipment; }, [resolveEquipment]);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const start = useCallback(() => { setActive(true); }, []);

  // Выход из режима: сбрасывается только выбор цели. Снимки в очереди — включая
  // неудавшиеся — продолжают ждать сети: закрытие сканера ничего не отбрасывает.
  const stop = useCallback(() => {
    selectTokenRef.current += 1;
    targetRef.current = null;
    setActive(false);
    setTarget(null);
  }, []);

  const clearTarget = useCallback(() => {
    selectTokenRef.current += 1;
    targetRef.current = null;
    setTarget(null);
  }, []);

  const selectTarget = useCallback(async (payload: InventoryQrPayload): Promise<ScanPhotoSelectResult> => {
    if (payload.kind === 'consumable') {
      // Расходник — не цель для фото: прежняя цель не должна остаться под затвором.
      clearTarget();
      return { kind: 'consumable' };
    }
    const invNo = payload.inventoryNumber.trim();
    if (!invNo) {
      clearTarget();
      return { kind: 'invalid' };
    }
    const targetDatabaseId = String(payload.databaseId || databaseId || '').trim();
    const current = targetRef.current;
    if (current && normalizeEquipmentInvNo(current.invNo) === normalizeEquipmentInvNo(invNo) && current.databaseId === targetDatabaseId) {
      return { kind: 'same', target: current };
    }
    // Цель меняется: старую снимаем ДО ожидания разрешения — затвор в этот момент
    // не должен привязывать кадр к прежней технике.
    targetRef.current = null;
    setTarget(null);
    const token = ++selectTokenRef.current;
    let equipment: EquipmentRecord | null;
    try {
      equipment = await resolveRef.current(invNo, targetDatabaseId);
    } catch {
      if (token !== selectTokenRef.current) return { kind: 'cancelled' };
      clearTarget();
      return { kind: 'error' };
    }
    // Пока шёл запрос, отсканировали другую технику или вышли из режима.
    if (token !== selectTokenRef.current || !mountedRef.current) return { kind: 'cancelled' };
    // Строго та база и тот инвентарный номер: «похожая» техника из другой базы —
    // не цель для фото. Любой промах снимает прежнюю цель, чтобы затвор не снимал в никуда.
    if (!targetDatabaseId || !matchesEquipmentRecord(equipment ?? undefined, targetDatabaseId, invNo)) {
      clearTarget();
      return { kind: 'missing', invNo };
    }
    const itemId = Number(equipment!.id);
    const validId = Number.isSafeInteger(itemId) && itemId > 0;
    let deferred = false;
    if (!validId) {
      // Офлайн-каталог не хранит id: разрешаем снимок с отложенным связыванием —
      // настоящий itemId очередь выяснит при первой сети. Онлайн id обязателен.
      if (!offlineMode) {
        clearTarget();
        return { kind: 'missing', invNo };
      }
      deferred = true;
    }
    const next: ScanPhotoTarget = {
      invNo: equipment!.inv_no || invNo,
      databaseId: targetDatabaseId,
      itemId: deferred ? 0 : itemId,
      title: [equipment!.type_name, equipment!.model_name].filter(Boolean).join(' · ') || equipment!.inv_no || invNo,
      serialNo: deferred ? String(equipment!.serial_no || '') : undefined,
      resolveOnReconnect: deferred || undefined,
    };
    targetRef.current = next;
    setTarget(next);
    return { kind: 'selected', target: next };
  }, [clearTarget, databaseId, offlineMode]);

  // forTarget — цель на момент нажатия затвора: пока кадр сохранялся, могли
  // отсканировать другую технику. false — снимать некуда (цель не выбрана).
  const enqueue = useCallback((file: EquipmentPhotoFile, forTarget?: ScanPhotoTarget | null): boolean => {
    const current = forTarget || targetRef.current;
    if (!current || !queue) return false;
    return queue.enqueue(file, current);
  }, [queue]);

  const retryFailed = useCallback((forTarget?: ScanPhotoTarget | null) => {
    const current = forTarget || targetRef.current;
    if (!current || !queue) return;
    queue.retryFailed(current);
  }, [queue]);

  const discardFailed = useCallback((forTarget?: ScanPhotoTarget | null) => {
    const current = forTarget || targetRef.current;
    if (!current || !queue) return;
    queue.discardFailed(current);
  }, [queue]);

  const targetKey = target ? equipmentPhotoTargetKey(target.databaseId, target.invNo) : '';
  const allJobs = queue?.jobs || [];
  const forTargetJobs = targetKey
    ? allJobs.filter((job) => equipmentPhotoTargetKey(job.databaseId, job.invNo) === targetKey)
    : [];
  const doneByTarget = queue?.doneByTarget || {};

  return {
    active,
    target,
    start,
    stop,
    selectTarget,
    enqueue,
    retryFailed,
    discardFailed,
    queueAvailable: Boolean(queue),
    // По выбранной технике — для панели.
    uploadedCount: targetKey ? (doneByTarget[targetKey] || 0) : 0,
    pendingCount: forTargetJobs.filter((job) => job.status !== 'failed').length,
    savingCount: forTargetJobs.filter((job) => job.status === 'saving').length,
    failedCount: forTargetJobs.filter((job) => job.status === 'failed').length,
    diskErrorCount: forTargetJobs.filter((job) => job.status === 'failed' && job.diskError).length,
    lastError: forTargetJobs.find((job) => job.status === 'failed')?.error || '',
    // По всей очереди — чтобы не потерять фото при закрытии сканера.
    totalPending: allJobs.filter((job) => job.status !== 'failed').length,
    totalFailed: allJobs.filter((job) => job.status === 'failed').length,
    totalUploaded: Object.values(doneByTarget).reduce((sum, value) => sum + value, 0),
  };
}

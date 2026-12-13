import type {
  CurrentDatabase,
  EquipmentAct,
  EquipmentRecord,
  ConsumableRecord,
  EquipmentWorkHistory,
  EquipmentWorkKind,
} from '../api/databaseApi';
import type { DatabaseOption } from '../account/accountFormat';
import { readNativeCollectionSnapshot, readNativeCollectionSnapshots, readNativeEntitySnapshot, writeNativeEntitySnapshot } from '../cache/nativeSnapshotCache';
import type { DatabaseViewMode } from './nativeDatabaseModel';

export type NativeDatabaseBootstrapSnapshot = {
  databases: DatabaseOption[];
  currentDatabase: CurrentDatabase;
};

export type NativeDatabaseListSnapshot = {
  signature: string;
  databaseId: string;
  mode: DatabaseViewMode;
  query: string;
  equipment: EquipmentRecord[];
  consumables: ConsumableRecord[];
  acts: EquipmentAct[];
  total: number;
  page: number;
  pages: number;
  truncated?: boolean;
};

export type NativeEquipmentDetailSnapshot = {
  databaseId: string;
  equipment: EquipmentRecord;
  acts: EquipmentAct[];
  history: Record<string, unknown>[];
  workHistory: EquipmentWorkHistory[];
  unavailableWorkKinds: EquipmentWorkKind[];
  loadedTabs: Array<'works' | 'acts' | 'history'>;
  invalidatedTabs?: Array<'acts' | 'history'>;
};

function normalizeSearch(value: unknown): string {
  return String(value || '').trim().toLocaleLowerCase('ru-RU');
}

function searchableRecord(record: Record<string, unknown>): string {
  return Object.values(record)
    .filter((value) => ['string', 'number'].includes(typeof value))
    .join(' ')
    .toLowerCase();
}

export function nativeDatabaseListSignature(
  databaseId: string,
  mode: DatabaseViewMode,
  query: string,
): string {
  return JSON.stringify({
    databaseId: String(databaseId || '').trim(),
    mode,
    query: String(query || '').trim(),
  });
}

export async function readSavedEquipmentList(userId: number, databaseId: string): Promise<NativeDatabaseListSnapshot | null> {
  const signature = nativeDatabaseListSignature(databaseId, 'equipment', '');
  const data = (await readNativeCollectionSnapshot<NativeDatabaseListSnapshot>('database-inbox', userId, signature))?.data;
  return data && data.signature === signature && data.databaseId === databaseId && data.mode === 'equipment' && data.query === '' && Array.isArray(data.equipment) ? data : null;
}


export function matchesEquipmentRecord(item: EquipmentRecord | null | undefined, db: string, invNo: string): item is EquipmentRecord {
  return Boolean(item && db && invNo.trim() && (!item.hub_db_id || item.hub_db_id === db) && String(item.inv_no || '').trim().toLocaleUpperCase('ru-RU') === invNo.trim().toLocaleUpperCase('ru-RU'));
}

export function matchesEquipmentDetail(data: NativeEquipmentDetailSnapshot | null | undefined, db: string, invNo: string): data is NativeEquipmentDetailSnapshot {
  return data?.databaseId === db && matchesEquipmentRecord(data.equipment, db, invNo);
}

// Filtered search-result pages are stored per query: a direct offline open
// must find the row the user actually saw without any write or full catalog.
export async function findSavedEquipmentResult(userId: number, databaseId: string, invNo: string): Promise<EquipmentRecord | null> {
  const pages = await readNativeCollectionSnapshots<NativeDatabaseListSnapshot>('database-inbox', userId);
  for (const { key, data } of pages) {
    if (!data || data.databaseId !== databaseId || data.mode !== 'equipment' || typeof data.query !== 'string' || !data.query.trim() || !Array.isArray(data.equipment)) continue;
    if (key !== data.signature || key !== nativeDatabaseListSignature(databaseId, 'equipment', data.query)) continue;
    const row = data.equipment.find((item) => matchesEquipmentRecord(item, databaseId, invNo));
    if (row) return row;
  }
  return null;
}

export function nativeEquipmentSnapshotKey(databaseId: string, invNo: string): string {
  return `${String(databaseId || '').trim()}:${String(invNo || '').trim()}`;
}

// Catalog patches replace the row object, even when inv_no is unchanged.
const equipmentText = new WeakMap<EquipmentRecord, string>();

function matchesEquipment(item: EquipmentRecord, needle: string): boolean {
  let text = equipmentText.get(item);
  if (text === undefined) {
    text = searchableRecord(item as unknown as Record<string, unknown>);
    equipmentText.set(item, text);
  }
  return text.includes(needle);
}

export function filterNativeEquipment(items: EquipmentRecord[], query: string): EquipmentRecord[] {
  const needle = normalizeSearch(query);
  if (!needle) return items;
  return items.filter((item) => matchesEquipment(item, needle));
}

export async function searchOfflineEquipment(
  items: EquipmentRecord[], query: string, isCurrent: () => boolean,
): Promise<EquipmentRecord[]> {
  const needle = normalizeSearch(query);
  if (!needle) return items;
  const result: EquipmentRecord[] = [];
  let start = performance.now();
  for (let i = 0; i < items.length; i++) {
    if (matchesEquipment(items[i], needle)) result.push(items[i]);
    if ((i + 1) % 200 === 0 && i + 1 < items.length && performance.now() - start >= 4) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (!isCurrent()) return [];
      start = performance.now();
    }
  }
  return result;
}

export function filterNativeActs(items: EquipmentAct[], query: string): EquipmentAct[] {
  const needle = normalizeSearch(query);
  if (!needle) return items;
  return items.filter((item) => {
    const itemText = (item.items || [])
      .map((entry) => searchableRecord(entry as unknown as Record<string, unknown>))
      .join(' ');
    return `${searchableRecord(item as unknown as Record<string, unknown>)} ${itemText}`.includes(needle);
  });
}

export function mergeNativeEquipmentRecord(local: EquipmentRecord, fresh: EquipmentRecord): EquipmentRecord {
  return {
    ...fresh,
    date_create: fresh.date_create ?? local.date_create,
    date_last_modify: fresh.date_last_modify ?? local.date_last_modify,
    changed_by: fresh.changed_by || local.changed_by,
    hub_db_id: fresh.hub_db_id || local.hub_db_id,
    hub_db_name: fresh.hub_db_name || local.hub_db_name,
    raw: { ...local.raw, ...fresh.raw },
  };
}

export async function updateNativeEquipmentDetailSnapshot(
  userId: number,
  databaseId: string,
  invNo: string,
  options: {
    equipment?: EquipmentRecord;
    invalidatedTabs?: Array<'acts' | 'history'>;
    isCurrent?: () => boolean;
  },
): Promise<void> {
  const owner = Number(userId || 0);
  const normalizedInvNo = String(invNo || '').trim();
  const normalizedDatabaseId = String(databaseId || '').trim();
  if (!owner || !normalizedDatabaseId || !normalizedInvNo) return;
  if (options.equipment && !matchesEquipmentRecord(options.equipment, normalizedDatabaseId, normalizedInvNo)) return;
  if (options.isCurrent && !options.isCurrent()) return;
  const key = nativeEquipmentSnapshotKey(normalizedDatabaseId, normalizedInvNo);
  const stored = (await readNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
    'database-item-details',
    owner,
    key,
  ))?.data;
  if (options.isCurrent && !options.isCurrent()) return;
  const existing = matchesEquipmentDetail(stored, normalizedDatabaseId, normalizedInvNo) ? stored : null;
  if (!existing && !options.equipment) return;
  const invalidated = [...new Set([...(existing?.invalidatedTabs || []), ...(options.invalidatedTabs || [])])];
  const equipment = options.equipment
    ? (existing?.equipment ? mergeNativeEquipmentRecord(existing.equipment, options.equipment) : options.equipment)
    : existing?.equipment;
  if (!equipment) return;
  await writeNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
    'database-item-details',
    owner,
    key,
    {
      databaseId: normalizedDatabaseId,
      equipment,
      acts: existing?.acts || [],
      history: existing?.history || [],
      workHistory: existing?.workHistory || [],
      unavailableWorkKinds: existing?.unavailableWorkKinds || [],
      loadedTabs: existing?.loadedTabs || [],
      ...(invalidated.length ? { invalidatedTabs: invalidated } : {}),
    },
  );
}

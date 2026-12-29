import { router } from 'expo-router';
import type { AddressBookSearchResponse } from '../api/addressBookApi';
import type { EquipmentRecord } from '../api/databaseApi';
import type { HubTask, TaskListPage } from '../api/taskApi';
import { buildEmployeeSubtitle, buildWorkplaceLabel, normalizeText, type AddressBookEntry } from '../addressBook/addressBookFormat';
import { getAddressBookSearchIndex, normalizeAddressBookSearch, searchAddressBookIndex } from '../addressBook/addressBookSearchIndex';
import { readNativeAddressBookSnapshot } from '../cache/nativeAddressBookSnapshot';
import { readNativeEquipmentCatalogSnapshot } from '../cache/nativeEquipmentCatalogSnapshot';
import {
  nativeCollectionSignature,
  readNativeCollectionSnapshot,
  readNativeSnapshot,
} from '../cache/nativeSnapshotCache';
import { isAiConversation } from '../chat/chatAiWorkspace';
import { isTaskConversation } from '../chat/chatFolders';
import { readNativeChatInboxSnapshot } from '../chat/nativeChatInboxSnapshot';
import { conversationMatchesLocalQuery } from '../chat/nativeChatLocalSearch';
import {
  readSavedEquipmentList,
  searchOfflineEquipment,
  type NativeDatabaseBootstrapSnapshot,
} from '../database/nativeDatabaseSnapshot';
import { equipmentTitle } from '../database/nativeDatabaseModel';
import type { NavIconName } from '../navigation/mobileNavItems';
import { nativeTaskInboxRequest } from '../tasks/nativeTaskInboxRequest';

export type LocalHit = {
  id: string;
  title: string;
  subtitle: string;
  details?: string[];
  open?: () => void;
};
export type LocalMatches = {
  count: number;
  at: (index: number) => LocalHit;
};
export type LocalIndex = {
  partial?: boolean;
  find: (query: string, current: () => boolean) => Promise<LocalMatches>;
};
export type LocalSource = {
  key: string;
  label: string;
  icon: NavIconName;
  load: (current: () => boolean) => Promise<LocalIndex | null>;
};

function matches<T>(rows: T[], project: (row: T, index: number) => LocalHit): LocalMatches {
  // Only materialize hits as they become visible. The cache belongs to this query result.
  const hits: LocalHit[] = [];
  return { count: rows.length, at: (index) => hits[index] ??= project(rows[index], index) };
}

function emptyMatches(): LocalMatches {
  return { count: 0, at: () => ({ id: 'empty', title: '', subtitle: '' }) };
}

async function filterInSlices<T>(
  rows: T[],
  test: (item: T) => boolean,
  current: () => boolean,
): Promise<T[]> {
  const out: T[] = [];
  let started = performance.now();
  for (let index = 0; index < rows.length; index += 1) {
    if (test(rows[index])) out.push(rows[index]);
    if ((index + 1) % 200 === 0 && index + 1 < rows.length && performance.now() - started >= 4) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (!current()) return [];
      started = performance.now();
    }
  }
  return out;
}

function normalizeLocalText(value: unknown): string {
  return String(value || '').trim().toLowerCase().replace(/ё/g, 'е');
}

function contactValues(values: Array<{ value?: string | null }> | undefined): string[] {
  return [...new Set((Array.isArray(values) ? values : []).map((item) => normalizeText(item?.value)).filter(Boolean))];
}

function peopleSource(userId: number): LocalSource {
  return {
    key: 'people',
    label: 'Сотрудники',
    icon: 'account-multiple-outline',
    load: async (current) => {
      const snapshot = await readNativeAddressBookSnapshot<AddressBookSearchResponse>(userId);
      if (!current() || !snapshot || !Array.isArray(snapshot.data.items)) return null;
      const data = snapshot.data;
      const items = data.items;
      const index = await getAddressBookSearchIndex(items);
      if (!current()) return null;
      const workText = new WeakMap<AddressBookEntry, string>();
      const searchableWorkText = (item: AddressBookEntry): string => {
        const cached = workText.get(item);
        if (cached !== undefined) return cached;
        const contacts = [...(item.work_phones || []), ...(item.work_emails || [])];
        const text = normalizeAddressBookSearch([
          item.full_name,
          item.position,
          item.department,
          item.department_location,
          item.office_address,
          item.office_room,
          item.workplace_number,
          ...contacts.flatMap((contact) => [contact?.value, contact?.normalized]),
        ].filter(Boolean).join(' '));
        workText.set(item, text);
        return text;
      };
      return {
        partial: data.has_more === true || Number(data.total || 0) > items.length,
        find: async (query, isCurrent) => {
          const normalized = normalizeAddressBookSearch(query);
          if (!normalized) return emptyMatches();
          const tokens = normalized.split(' ').filter(Boolean);
          const candidates = searchAddressBookIndex(index, query);
          if (!isCurrent()) return emptyMatches();
          const rows = await filterInSlices(
            candidates,
            (item) => Boolean(normalizeText(item.full_name))
              && !normalizeText(item.dismissal_date)
              && tokens.every((token) => searchableWorkText(item).includes(token)),
            isCurrent,
          );
          if (!isCurrent()) return emptyMatches();
          return matches(rows, (item, rowIndex) => {
            const workplace = buildWorkplaceLabel(item);
            const phones = contactValues(item.work_phones);
            const emails = contactValues(item.work_emails);
            const details = [
              ...(workplace ? [`Место работы: ${workplace}`] : []),
              ...phones.map((value) => `Рабочий телефон: ${value}`),
              ...emails.map((value) => `Рабочая почта: ${value}`),
            ];
            return {
              id: `person:${normalizeText(item.employee_code) || 'row'}:${rowIndex}`,
              title: normalizeText(item.full_name),
              subtitle: buildEmployeeSubtitle(item),
              details: details.length ? details : ['Рабочие контакты не указаны.'],
            };
          });
        },
      };
    },
  };
}

function validEquipmentRows(rows: EquipmentRecord[], databaseId: string): EquipmentRecord[] {
  return rows.filter((row) => {
    const invNo = normalizeText(row?.inv_no);
    const ownerDatabase = normalizeText(row?.hub_db_id);
    return Boolean(invNo) && (!ownerDatabase || ownerDatabase === databaseId);
  });
}

function equipmentSource(userId: number): LocalSource {
  return {
    key: 'equipment',
    label: 'Оборудование',
    icon: 'database-outline',
    load: async (current) => {
      const bootstrap = await readNativeSnapshot<NativeDatabaseBootstrapSnapshot>('database-bootstrap', userId);
      const db = bootstrap?.data.currentDatabase;
      const databaseId = String(db?.id || '').trim();
      if (!databaseId || !current()) return null;
      let catalog: Awaited<ReturnType<typeof readNativeEquipmentCatalogSnapshot>> = null;
      let catalogError: unknown = null;
      try {
        catalog = await readNativeEquipmentCatalogSnapshot(userId, databaseId);
      } catch (error) {
        catalogError = error;
      }
      if (!current()) return null;
      let rows: EquipmentRecord[] = [];
      let partial = false;
      if (catalog && catalog.data.databaseId !== databaseId) return null;
      if (catalog && Array.isArray(catalog.data.equipment)) {
        rows = validEquipmentRows(catalog.data.equipment, databaseId);
        partial = Number(catalog.data.total || 0) > rows.length;
      } else {
        const data = await readSavedEquipmentList(userId, databaseId);
        if (!current()) return null;
        if (!data) {
          if (catalogError) throw catalogError;
          return null;
        }
        rows = validEquipmentRows(data.equipment, databaseId);
        partial = data.truncated === true || Number(data.total || 0) > rows.length;
      }
      const databaseName = normalizeText(db?.name) || databaseId;
      return {
        partial,
        find: async (query, isCurrent) => {
          if (!String(query || '').trim()) return emptyMatches();
          const found = await searchOfflineEquipment(rows, query, isCurrent);
          if (!isCurrent()) return emptyMatches();
          return matches(found, (row) => ({
            id: `equipment:${databaseId}:${String(row.inv_no)}`,
            title: equipmentTitle(row),
            subtitle: [row.inv_no, row.employee_name, databaseName].filter(Boolean).join(' · '),
            open: () => router.push({
              pathname: '/(shell)/database/[invNo]',
              params: { invNo: row.inv_no, databaseId, fromLocalSearch: '1' },
            } as never),
          }));
        },
      };
    },
  };
}

const taskText = new WeakMap<HubTask, string>();

function searchableTaskText(task: HubTask): string {
  const cached = taskText.get(task);
  if (cached !== undefined) return cached;
  const fields = [
    task.id,
    task.title,
    task.description,
    task.assignee_full_name,
    task.assignee_username,
    task.controller_full_name,
    task.created_by_full_name,
    task.project_name,
    task.object_name,
    ...(Array.isArray(task.assignees) ? task.assignees : []).flatMap((assignee) => [assignee?.full_name, assignee?.username]),
  ];
  const text = normalizeLocalText(fields.filter(Boolean).join(' '));
  taskText.set(task, text);
  return text;
}

function tasksSource(userId: number, allTasks: boolean): LocalSource {
  return {
    key: 'tasks',
    label: 'Задачи',
    icon: 'clipboard-check-outline',
    load: async (current) => {
      const signature = nativeCollectionSignature(nativeTaskInboxRequest(allTasks));
      const snapshot = await readNativeCollectionSnapshot<{ signature: string; page: TaskListPage }>(
        'tasks-inbox',
        userId,
        signature,
      );
      if (!current()) return null;
      const data = snapshot?.data;
      if (!data || data.signature !== signature || !data.page || !Array.isArray(data.page.items)) return null;
      const rows = data.page.items.filter((task) => normalizeText(task?.id));
      return {
        partial: Number(data.page.total || 0) > data.page.items.length,
        find: async (query, isCurrent) => {
          const tokens = normalizeLocalText(query).split(/\s+/).filter(Boolean);
          if (!tokens.length) return emptyMatches();
          const found = await filterInSlices(
            rows,
            (task) => tokens.every((token) => searchableTaskText(task).includes(token)),
            isCurrent,
          );
          if (!isCurrent()) return emptyMatches();
          return matches(found, (task) => ({
            id: `task:${String(task.id)}`,
            title: normalizeText(task.title) || 'Задача',
            subtitle: [
              task.assignee_full_name || task.assignee_username || (Array.isArray(task.assignees) ? task.assignees : []).map((assignee) => assignee?.full_name || assignee?.username).filter(Boolean).join(', '),
              task.project_name,
            ].filter(Boolean).join(' · '),
            open: () => router.push({
              pathname: '/(shell)/tasks/[taskId]',
              params: { taskId: String(task.id) },
            } as never),
          }));
        },
      };
    },
  };
}

function chatsSource(userId: number, includeTaskChats: boolean): LocalSource {
  return {
    key: 'chats',
    label: 'Чаты',
    icon: 'forum-outline',
    load: async (current) => {
      const snapshot = await readNativeChatInboxSnapshot(userId);
      if (!current() || !snapshot || !Array.isArray(snapshot.data.items)) return null;
      const rows = snapshot.data.items.filter((item) => (
        normalizeText(item?.id)
        && !item.is_archived
        && !isAiConversation(item)
        && (includeTaskChats || !isTaskConversation(item))
      ));
      return {
        partial: snapshot.data.has_more === true,
        find: async (query, isCurrent) => {
          if (!String(query || '').trim()) return emptyMatches();
          const found = await filterInSlices(rows, (item) => conversationMatchesLocalQuery(item, query), isCurrent);
          if (!isCurrent()) return emptyMatches();
          return matches(found, (item) => ({
            id: `chat:${item.id}`,
            title: normalizeText(item.title) || normalizeText(item.direct_peer?.full_name) || normalizeText(item.direct_peer?.username) || 'Чат',
            subtitle: item.is_group ? 'Групповой чат' : 'Корпоративный чат',
            open: () => router.push({
              pathname: '/(shell)/chat/[conversationId]',
              params: { conversationId: item.id },
            } as never),
          }));
        },
      };
    },
  };
}

export function localSearchSources(
  userId: number,
  flags: { people: boolean; equipment: boolean; tasks: boolean; allTasks: boolean; chat: boolean },
): LocalSource[] {
  return [
    ...(flags.people ? [peopleSource(userId)] : []),
    ...(flags.equipment ? [equipmentSource(userId)] : []),
    ...(flags.tasks ? [tasksSource(userId, flags.allTasks)] : []),
    ...(flags.chat ? [chatsSource(userId, flags.tasks)] : []),
  ];
}

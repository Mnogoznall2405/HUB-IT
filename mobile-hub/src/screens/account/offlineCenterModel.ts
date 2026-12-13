import type { ComponentProps } from 'react';
import type MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import type { OfflinePreparationProgressEvent } from '../../offline/nativeOfflinePreparation';
import type { NativeOfflineCoverageEntry } from '../../offline/nativeOfflineCoverage';

export type ModuleKey = OfflinePreparationProgressEvent['key'];

export type OfflinePreparationDisplayState = {
  completedModules: number;
  totalModules: number;
  items: OfflinePreparationProgressEvent[];
};

export const PREPARATION_SCOPES: Record<ModuleKey, string[]> = {
  dashboard: ['dashboard'],
  feed: ['feed-inbox', 'feed-post-details'],
  tasks: ['tasks-inbox', 'task-details'],
  chat: ['chat-inbox', 'chat-folders', 'chat-thread-details'],
  notifications: ['notifications'],
  mail: ['mail-inbox', 'mail-message-details', 'mail-conversation-details'],
  docflow: ['docflow-inbox', 'docflow-task-details'],
  addressBook: ['address-book'],
  database: ['database-bootstrap', 'database-inbox', 'database-catalog', 'database-item-details'],
  myFiles: ['my-files-inbox', 'my-file-details'],
  companyStructure: ['company-structure-tree', 'company-structure-people'],
};

export const SNAPSHOT_SCOPE_LABELS: Record<string, string> = {
  dashboard: 'главная',
  'feed-inbox': 'лента',
  'feed-post-details': 'публикации',
  'tasks-inbox': 'список задач',
  'task-details': 'задачи',
  'mail-inbox': 'список писем',
  'mail-message-details': 'письма',
  'mail-conversation-details': 'переписки',
  notifications: 'уведомления',
  'chat-inbox': 'список чатов',
  'chat-folders': 'папки чатов',
  'chat-thread-details': 'сообщения чатов',
  'address-book': 'адресная книга',
  'docflow-inbox': 'задания 1С ДО',
  'docflow-task-details': 'карточки 1С ДО',
  'database-bootstrap': 'базы инвентаря',
  'database-inbox': 'список инвентаря',
  'database-catalog': 'полный каталог инвентаря',
  'database-item-details': 'карточки инвентаря',
  'my-files-inbox': 'список файлов',
  'my-file-details': 'предпросмотры файлов',
  'company-structure-tree': 'структура компании',
  'company-structure-people': 'сотрудники подразделений',
};

export const OFFLINE_MODULE_LABELS: Record<string, string> = {
  database: 'Оборудование',
  addressBook: 'Адресная книга',
  tasks: 'Задачи',
  chat: 'Чат',
  mail: 'Почта',
  dashboard: 'Главная',
  feed: 'Лента',
  notifications: 'Уведомления',
  docflow: '1С ДО',
  myFiles: 'Мои файлы',
  companyStructure: 'Структура компании',
};

export const MODULE_ORDER: ModuleKey[] = [
  'database', 'addressBook', 'tasks', 'chat', 'mail',
  'dashboard', 'feed', 'notifications', 'docflow', 'myFiles', 'companyStructure',
];

type IconName = ComponentProps<typeof MaterialCommunityIcons>['name'];

export const MODULE_ICONS: Record<string, IconName> = {
  database: 'server-outline',
  addressBook: 'account-group-outline',
  tasks: 'clipboard-check-outline',
  chat: 'message-text-outline',
  mail: 'email-outline',
  dashboard: 'view-dashboard-outline',
  feed: 'newspaper-variant-outline',
  notifications: 'bell-outline',
  docflow: 'file-document-outline',
  myFiles: 'folder-outline',
  companyStructure: 'sitemap-outline',
};

export function formatBytes(value: unknown): string {
  const bytes = Math.max(0, Number(value || 0));
  if (bytes < 1024) return `${Math.round(bytes)} Б`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}

export function formatPreparationMetric(item: OfflinePreparationProgressEvent): string {
  if (item.status === 'loading') return 'Загружается…';
  if (item.status === 'failed') return item.errorMessage || 'Не загружено';
  const loaded = Math.max(0, Number(item.loaded || 0));
  const total = item.total == null ? null : Math.max(0, Number(item.total || 0));
  if (total != null) return `${item.complete === false ? 'Частично: ' : ''}${loaded} из ${total}${item.unit ? ` ${item.unit}` : ''}`;
  return `${item.complete === false ? 'Частично: ' : ''}${loaded}${item.unit ? ` ${item.unit}` : ''}`;
}

export function formatSnapshotTime(value: unknown): string {
  const timestamp = Number(value || 0);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 'ещё не выполнялась';
  return new Date(timestamp).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatCoverageTime(value: string | null): string {
  const timestamp = Date.parse(String(value || ''));
  if (!Number.isFinite(timestamp)) return 'нет данных';
  return new Date(timestamp).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatCoverageCount(item: NativeOfflineCoverageEntry): string {
  return item.total == null
    ? `${item.loaded} ${item.unit}`
    : `${item.loaded} из ${item.total} ${item.unit}`;
}


export type ModuleRowModel = {
  key: string;
  label: string;
  icon: string;
  state: 'loading' | 'failed' | 'partial' | 'complete' | 'missing' | 'none';
  metric: string;
  statusText: string;
  detail: string;
  inFlight: boolean;
};

export function buildModuleRows(args: {
  snapshotScopes: string[];
  snapshotMissingScopes: string[];
  coverage: NativeOfflineCoverageEntry[];
  preparation: OfflinePreparationDisplayState | null;
  allowed: Partial<Record<ModuleKey, boolean>>;
}): ModuleRowModel[] {
  const rows: ModuleRowModel[] = [];
  for (const key of MODULE_ORDER) {
    if (!args.allowed[key]) continue;
    const scopes = PREPARATION_SCOPES[key] || [];
    const available = scopes.filter((scope) => args.snapshotScopes.includes(scope));
    const missing = scopes.filter((scope) => args.snapshotMissingScopes.includes(scope));
    const event = args.preparation?.items.find((item) => item.key === key) || null;
    const entry = args.coverage.find((item) => item.moduleId === key) || null;
    if (!entry && !event && !available.length && !missing.length) continue;
    if (!available.length && !missing.length && !event && entry?.status === 'complete') continue;

    const label = OFFLINE_MODULE_LABELS[key] || key;
    const icon = MODULE_ICONS[key] || 'cube-outline';
    let state: ModuleRowModel['state'] = 'none';
    let metric = '';
    let statusText = '';
    let detail = '';
    const inFlight = event?.status === 'loading';

    if (inFlight && event) {
      state = 'loading';
      metric = formatPreparationMetric(event);
      statusText = '';
    } else if (event?.status === 'failed') {
      state = 'failed';
      metric = entry && entry.loaded && available.length ? formatCoverageCount(entry) : '';
      statusText = entry?.savedAt && available.length ? 'Не обновлено' : 'Не загружено';
      detail = event.errorMessage || entry?.errorMessage || 'Не загружено';
      if (entry?.savedAt && available.length) detail = `${detail} Сохранена копия от ${formatCoverageTime(entry.savedAt)}.`;
    } else if (missing.length) {
      state = entry?.status === 'partial' || available.length ? 'partial' : 'missing';
      metric = entry && entry.loaded && available.length ? formatCoverageCount(entry) : '';
      statusText = available.length ? 'Частично' : 'Не сохранено';
      detail = available.length
        ? `Нет полной копии: ${missing.map((scope) => SNAPSHOT_SCOPE_LABELS[scope] || scope).join(', ')}.`
        : `Не хватает: ${missing.map((scope) => SNAPSHOT_SCOPE_LABELS[scope] || scope).join(', ')}.`;
    } else if (event && event.complete === false) {
      state = 'partial';
      metric = formatPreparationMetric(event);
      statusText = '';
    } else if (event) {
      state = 'complete';
      metric = formatPreparationMetric(event);
      statusText = 'Сохранено';
    } else if (entry) {
      if (entry.status === 'failed') {
        state = 'failed';
        metric = entry.loaded && available.length ? formatCoverageCount(entry) : '';
        statusText = entry.savedAt && available.length ? 'Не обновлено' : 'Не загружено';
        detail = entry.errorMessage || 'Ошибка обновления.';
        if (entry.savedAt && available.length) detail = `${detail} Сохранена копия от ${formatCoverageTime(entry.savedAt)}.`;
      } else {
        state = entry.status === 'partial' ? 'partial' : 'complete';
        metric = formatCoverageCount(entry);
        statusText = entry.status === 'partial' ? 'Частично' : 'Сохранено';
        detail = entry.savedAt ? `Обновлено ${formatCoverageTime(entry.savedAt)}` : '';
      }
    } else if (available.length) {
      state = 'complete';
      statusText = 'Сохранено';
      detail = `Списки: ${available.map((scope) => SNAPSHOT_SCOPE_LABELS[scope] || scope).join(', ')}.`;
    }
    rows.push({ key, label, icon, state, metric, statusText, detail, inFlight });
  }
  return rows;
}

export function prioritizeRows(rows: ModuleRowModel[]): ModuleRowModel[] {
  const weight = (row: ModuleRowModel) => (row.inFlight ? 0 : row.state === 'failed' ? 1 : row.state === 'partial' || row.state === 'missing' ? 2 : 3);
  return [...rows].sort((left, right) => weight(left) - weight(right));
}

export type HeroKind = 'denied' | 'checking' | 'saving' | 'error' | 'ready' | 'partial' | 'empty';

export function resolveHeroKind(args: {
  canPrepare: boolean;
  loading: boolean;
  preparing: boolean;
  readError: string;
  hasState: boolean;
  snapshotReady: boolean;
  savedCount: number;
  missingCount: number;
  hasFailure: boolean;
}): HeroKind {
  if (!args.canPrepare) return 'denied';
  if (args.preparing) return 'saving';
  if (args.loading && !args.hasState) return 'checking';
  if (args.readError && !args.hasState) return 'error';
  if (!args.hasState || !args.savedCount) return 'empty';
  if (args.snapshotReady && !args.missingCount && !args.hasFailure) return 'ready';
  return 'partial';
}

export const HERO_HEADLINES: Record<HeroKind, string> = {
  denied: 'Нет доступных разделов',
  checking: 'Проверяем данные',
  saving: 'Сохраняем данные',
  error: 'Не удалось проверить',
  ready: 'Списки сохранены',
  partial: 'Сохранено частично',
  empty: 'Данных пока нет',
};

export const READINESS_NOTE = 'Кнопка сохраняет стандартные списки. В каталог оборудования входят только текстовые данные. Фотографии и вложения не скачиваются.';

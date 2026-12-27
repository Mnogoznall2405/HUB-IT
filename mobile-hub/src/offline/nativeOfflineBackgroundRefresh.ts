import { getSessionGeneration } from '../auth/tokenStore';
import { prepareNativeOfflineData } from './nativeOfflinePreparation';
import { readNativeOfflineCoverage, type NativeOfflineCoverageEntry } from './nativeOfflineCoverage';

export const NATIVE_OFFLINE_BACKGROUND_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const NATIVE_OFFLINE_INCOMPLETE_RETRY_INTERVAL_MS = 15 * 60 * 1000;

type NativeOfflineBackgroundRefreshOptions = {
  userId: number;
  permissions: readonly string[];
  isAdmin: boolean;
  signal?: AbortSignal;
};

type NativeOfflineBackgroundRefreshResult = {
  preparedModules: string[];
  failedModules: string[];
};

const refreshRequests = new Map<string, { signal?: AbortSignal; request: Promise<NativeOfflineBackgroundRefreshResult> }>();

function timestamp(value: string | null | undefined): number {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function shouldRefresh(entry: NativeOfflineCoverageEntry | undefined, now: number): boolean {
  if (!entry) return true;
  const reference = entry.status === 'complete' ? entry.savedAt : entry.lastAttemptAt;
  const interval = entry.status === 'complete'
    ? NATIVE_OFFLINE_BACKGROUND_REFRESH_INTERVAL_MS
    : NATIVE_OFFLINE_INCOMPLETE_RETRY_INTERVAL_MS;
  const savedAt = timestamp(reference);
  return savedAt <= 0 || now - savedAt >= interval;
}

async function runBackgroundRefresh(
  options: NativeOfflineBackgroundRefreshOptions,
  generation: number,
): Promise<NativeOfflineBackgroundRefreshResult> {
  const allowed = new Set(options.permissions.map((permission) => String(permission || '').trim()));
  const coverage = await readNativeOfflineCoverage(options.userId);
  if (generation !== getSessionGeneration() || options.signal?.aborted) {
    return { preparedModules: [], failedModules: [] };
  }
  const due = (moduleId: string) => shouldRefresh(coverage?.entries[moduleId], Date.now());
  const dashboardAllowed = allowed.has('dashboard.read');
  const preparationOptions = {
    userId: options.userId,
    signal: options.signal,
    isAdmin: options.isAdmin || allowed.has('tasks.manage_all'),
    dashboard: dashboardAllowed && due('dashboard'),
    feed: allowed.has('announcements.read') && due('feed'),
    tasks: allowed.has('tasks.read') && due('tasks'),
    chat: false,
    notifications: false,
    mail: allowed.has('mail.access') && due('mail'),
    docflow: allowed.has('docflow.read') && due('docflow'),
    addressBook: false,
    database: false,
    myFiles: allowed.has('my_files.read') && due('myFiles'),
    companyStructure: allowed.has('company_structure.read') && due('companyStructure'),
  };
  if (!Object.entries(preparationOptions).some(([key, value]) => (
    key !== 'userId' && key !== 'isAdmin' && value === true
  ))) {
    return { preparedModules: [], failedModules: [] };
  }
  return prepareNativeOfflineData(preparationOptions);
}

export async function refreshStaleNativeOfflineData(
  options: NativeOfflineBackgroundRefreshOptions,
): Promise<NativeOfflineBackgroundRefreshResult> {
  const userId = Number(options.userId || 0);
  if (!Number.isInteger(userId) || userId <= 0) throw new Error('Authenticated user is required');
  if (options.signal?.aborted) return { preparedModules: [], failedModules: [] };
  const generation = getSessionGeneration();
  const permissions = [...new Set(options.permissions.map(permission => permission.trim()))].sort();
  const key = JSON.stringify([userId, generation, permissions, options.isAdmin]);
  const pending = refreshRequests.get(key);
  if (pending && !pending.signal?.aborted) return pending.request;
  const request = runBackgroundRefresh({ ...options, userId, permissions }, generation).finally(() => {
    if (refreshRequests.get(key)?.request === request) refreshRequests.delete(key);
  });
  refreshRequests.set(key, { signal: options.signal, request });
  return request;
}

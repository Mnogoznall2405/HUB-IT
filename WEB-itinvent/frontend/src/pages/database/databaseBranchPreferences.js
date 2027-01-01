export const DATABASE_BRANCH_FILTERS_CACHE_KEY = 'database_branch_filters';
const PERSIST_DEBOUNCE_MS = 400;

let persistTimerId = null;
// A late settings GET must not replace choices made while it was in flight.
// Keep the most recent local edit per catalogue, including an explicit ''.
let edits = new Map();
let writes = Promise.resolve();
const pending = new Map();

export function captureBranchFilterEdits() {
  return new Map([...edits].filter(([, edit]) => edit.settled));
}

export function normalizeDatabaseBranchFilters(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const result = {};
  Object.entries(value).forEach(([dbId, branchName]) => {
    const key = String(dbId || '').trim();
    if (!key) return;
    result[key] = String(branchName ?? '').trim();
  });
  return result;
}

export function readCachedBranchFilters() {
  try {
    const raw = localStorage.getItem(DATABASE_BRANCH_FILTERS_CACHE_KEY);
    if (!raw) return {};
    return normalizeDatabaseBranchFilters(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeCachedBranchFilters(filters) {
  const normalized = normalizeDatabaseBranchFilters(filters);
  localStorage.setItem(DATABASE_BRANCH_FILTERS_CACHE_KEY, JSON.stringify(normalized));
  return normalized;
}

export function getBranchForDatabase(dbId) {
  const key = String(dbId || '').trim();
  if (!key) return '';
  return String(readCachedBranchFilters()[key] || '').trim();
}

export function setBranchForDatabase(dbId, branchName) {
  const key = String(dbId || '').trim();
  if (!key) return readCachedBranchFilters();

  const next = { ...readCachedBranchFilters() };
  next[key] = String(branchName ?? '').trim();
  return writeCachedBranchFilters(next);
}

export function mergeServerBranchFilters(serverMap, atReadStart) {
  const merged = normalizeDatabaseBranchFilters(serverMap);
  if (atReadStart) {
    for (const [db, edit] of edits) {
      if (atReadStart.get(db) !== edit) merged[db] = edit.value;
    }
  }
  return writeCachedBranchFilters(merged);
}

export function resolveValidatedBranch(branchName, branches = []) {
  const normalizedBranch = String(branchName || '').trim();
  if (!normalizedBranch) return '';

  const available = (Array.isArray(branches) ? branches : [])
    .map((item) => String(item?.BRANCH_NAME || item?.branch_name || '').trim())
    .filter(Boolean);

  return available.includes(normalizedBranch) ? normalizedBranch : '';
}

export function schedulePersistBranchFilters(patchFn, filters, { immediate = false } = {}) {
  for (const [db, value] of Object.entries(normalizeDatabaseBranchFilters(filters))) {
    const edit = { value, settled: false };
    edits.set(db, edit);
    pending.set(db, edit);
  }
  if (persistTimerId != null) clearTimeout(persistTimerId);
  const persist = () => {
    persistTimerId = null;
    const batch = [...pending];
    const accountEdits = edits;
    pending.clear();
    writes = writes.then(async () => {
      if (edits !== accountEdits) return;
      const latest = batch.filter(([db, edit]) => edits.get(db) === edit);
      if (!latest.length) return;
      const payload = Object.fromEntries(latest.map(([db, edit]) => [db, edit.value]));
      try {
        await patchFn({ database_branch_filters: payload });
      } catch (error) {
        console.error('Failed to persist database branch filters:', error);
      } finally {
        latest.forEach(([, edit]) => { edit.settled = true; });
      }
    });
    return writes;
  };
  if (immediate) return persist();
  persistTimerId = setTimeout(persist, PERSIST_DEBOUNCE_MS);
  return undefined;
}

// Only the account boundary should cancel saves. Changing page or catalogue
// during the debounce must not discard the user's last branch selection.
export function flushPersistBranchFilters() {
  if (persistTimerId != null) clearTimeout(persistTimerId);
  persistTimerId = null;
  pending.clear();
  edits = new Map();
  writes = Promise.resolve();
}

export default {
  DATABASE_BRANCH_FILTERS_CACHE_KEY,
  normalizeDatabaseBranchFilters,
  readCachedBranchFilters,
  writeCachedBranchFilters,
  getBranchForDatabase,
  setBranchForDatabase,
  mergeServerBranchFilters,
  resolveValidatedBranch,
  schedulePersistBranchFilters,
  flushPersistBranchFilters,
};

const cacheStore = new Map();
const inFlightStore = new Map();
let cacheGeneration = 0;

const DEFAULT_STALE_TIME_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 80;
const DEFAULT_RETENTION_MS = 30 * 60 * 1000;

const toCacheKey = (keyParts) =>
  Array.isArray(keyParts) ? JSON.stringify(keyParts) : String(keyParts || '');

const normalizeKeyParts = (keyParts) => (
  Array.isArray(keyParts) ? keyParts : [keyParts]
);

const isKeyPrefixMatch = (cacheKey, prefixParts) => {
  try {
    const parsedKey = JSON.parse(cacheKey);
    if (!Array.isArray(parsedKey) || parsedKey.length < prefixParts.length) {
      return false;
    }
    return prefixParts.every((part, index) => parsedKey[index] === part);
  } catch {
    const prefix = toCacheKey(prefixParts);
    return cacheKey.startsWith(prefix);
  }
};

export const buildCacheKey = (...keyParts) => toCacheKey(keyParts);

// Mutations finishing after a session change must not write into the new session.
export const getSWRCacheGeneration = () => cacheGeneration;

export const clearSWRCache = () => {
  cacheGeneration += 1;
  cacheStore.clear();
  inFlightStore.clear();
};

const touchCacheEntry = (cacheKey, entry) => {
  cacheStore.delete(cacheKey);
  cacheStore.set(cacheKey, entry);
  return entry;
};

export const trimSWRCache = ({
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxAgeMs = DEFAULT_RETENTION_MS,
} = {}) => {
  const now = Date.now();
  const safeMaxEntries = Math.max(0, Number(maxEntries) || 0);
  const safeMaxAgeMs = Math.max(0, Number(maxAgeMs) || 0);

  [...cacheStore.entries()].forEach(([key, entry]) => {
    if ((now - Number(entry?.updatedAt || 0)) > safeMaxAgeMs) {
      cacheStore.delete(key);
    }
  });
  while (cacheStore.size > safeMaxEntries) {
    const oldestKey = cacheStore.keys().next().value;
    if (oldestKey === undefined) break;
    cacheStore.delete(oldestKey);
  }
};

export const invalidateSWRCacheByPrefix = (...prefixParts) => {
  const normalizedPrefixParts = normalizeKeyParts(prefixParts);
  [...cacheStore.keys()].forEach((key) => {
    if (isKeyPrefixMatch(key, normalizedPrefixParts)) {
      cacheStore.delete(key);
    }
  });
  // A read already in flight started before the invalidation (usually before a mutation):
  // detach it so a forced refetch does not join it and it cannot re-cache stale data.
  [...inFlightStore.keys()].forEach((key) => {
    if (isKeyPrefixMatch(key, normalizedPrefixParts)) {
      inFlightStore.delete(key);
    }
  });
};

// A reopened view must not join its previous pending request. Keep the last
// completed value and let existing readers finish without publishing it again.
export const detachSWRRead = keyParts => inFlightStore.delete(toCacheKey(keyParts));

const setCacheEntry = (cacheKey, data) => {
  touchCacheEntry(cacheKey, {
    data,
    updatedAt: Date.now(),
  });
  trimSWRCache();
};

export const setSWRCache = (keyParts, data) => {
  const cacheKey = toCacheKey(keyParts);
  setCacheEntry(cacheKey, data);
  return data;
};

const getCacheEntry = (cacheKey) => cacheStore.get(cacheKey) || null;

export const peekSWRCache = (
  keyParts,
  {
    staleTimeMs = DEFAULT_STALE_TIME_MS,
  } = {}
) => {
  trimSWRCache();
  const cacheKey = toCacheKey(keyParts);
  const entry = getCacheEntry(cacheKey);
  if (!entry) return null;
  touchCacheEntry(cacheKey, entry);
  const age = Date.now() - Number(entry.updatedAt || 0);
  return {
    data: entry.data,
    updatedAt: Number(entry.updatedAt || 0),
    isFresh: age <= staleTimeMs,
  };
};

const runDedupedFetch = async (cacheKey, fetcher, { force = false } = {}) => {
  const existing = inFlightStore.get(cacheKey);
  if (existing && (existing.forced || !force)) {
    return existing.promise;
  }

  const generation = cacheGeneration;
  const requestPromise = Promise.resolve()
    .then(fetcher)
    .then((data) => {
      const current = inFlightStore.get(cacheKey);
      // Publish only while still the registered read for this key: invalidation or a newer
      // fetch detaches this one.
      if (generation === cacheGeneration && current && current.promise === requestPromise) {
        setCacheEntry(cacheKey, data);
      }
      return data;
    })
    .finally(() => {
      const current = inFlightStore.get(cacheKey);
      if (current && current.promise === requestPromise) inFlightStore.delete(cacheKey);
    });

  inFlightStore.set(cacheKey, { promise: requestPromise, forced: force });
  return requestPromise;
};

export const getOrFetchSWR = async (
  keyParts,
  fetcher,
  {
    staleTimeMs = DEFAULT_STALE_TIME_MS,
    force = false,
    revalidateStale = true,
    onRevalidated = null,
  } = {}
) => {
  trimSWRCache();
  const cacheKey = toCacheKey(keyParts);
  const now = Date.now();

  if (!force) {
    const entry = getCacheEntry(cacheKey);
    if (entry) {
      touchCacheEntry(cacheKey, entry);
      const age = now - Number(entry.updatedAt || 0);
      const isFresh = age <= staleTimeMs;

      if (isFresh) {
        return { data: entry.data, fromCache: true, isFresh: true };
      }

      if (revalidateStale || typeof onRevalidated === 'function') {
        runDedupedFetch(cacheKey, fetcher)
          .then((data) => {
            if (typeof onRevalidated !== 'function') return;
            // Deliver only when this fetch actually published its result: a detached read
            // (invalidation or a newer fetch) must not push discarded data into the UI.
            if (getCacheEntry(cacheKey)?.data === data) onRevalidated(data);
          })
          .catch(() => {});
      }
      return { data: entry.data, fromCache: true, isFresh: false };
    }
  }

  const data = await runDedupedFetch(cacheKey, fetcher, { force });
  return { data, fromCache: false, isFresh: true };
};

export const patchSWRCache = (keyParts, patch) => {
  const entry = cacheStore.get(toCacheKey(keyParts));
  if (entry) entry.data = { ...entry.data, ...patch };
};

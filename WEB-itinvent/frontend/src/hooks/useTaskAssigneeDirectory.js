import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import hubTaskSupportAPI from '../api/hubTaskSupport';

export const TASK_ASSIGNEE_SEARCH_MIN_CHARS = 2;
export const TASK_ASSIGNEE_SEARCH_LIMIT = 30;

// /users/assignees validates the comma-separated ids parameter before lookup.
function splitUserIds(ids) {
  const batches = [];
  let length = 0;
  for (const id of ids) {
    if (!length || length + 1 + id.length > 2000) {
      batches.push([]);
      length = 0;
    }
    batches.at(-1).push(id);
    length += (length ? 1 : 0) + id.length;
  }
  return batches;
}

export function mergeTaskAssigneeOptions(...groups) {
  const byId = new Map();
  groups
    .flat()
    .filter(Boolean)
    .forEach((user) => {
      const id = String(user?.id || '').trim();
      if (id) byId.set(id, user);
    });
  return [...byId.values()];
}

// Each picker owns its input, timer and request lifetime. Only the resolved
// people are shared, so the two fields can never replace each other's options.
function usePeopleSearch(departmentId, mergeIntoCache) {
  const [inputValue, setInputValue] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const reset = useCallback((label = '') => {
    setInputValue(label);
    setQuery('');
    setResults([]);
    setLoading(false);
    setError('');
  }, []);

  useEffect(() => { reset(); }, [departmentId, reset]);

  const onInputChange = useCallback((_, value, reason) => {
    if (reason === 'reset' || reason === 'clear') {
      reset();
    } else if (reason === 'input') {
      setInputValue(value);
      setQuery(value);
    }
  }, [reset]);

  useEffect(() => {
    const q = query.trim();
    if (q.length < TASK_ASSIGNEE_SEARCH_MIN_CHARS) {
      setLoading(false);
      setResults([]);
      setError('');
      return undefined;
    }
    let active = true;
    setLoading(true);
    setResults([]);
    setError('');
    const timer = window.setTimeout(async () => {
      try {
        const params = { q, limit: TASK_ASSIGNEE_SEARCH_LIMIT };
        if (departmentId) params.department_id = departmentId;
        const response = await hubTaskSupportAPI.getAssignees(params);
        if (!active) return;
        const items = Array.isArray(response?.items) ? response.items : [];
        setResults(items);
        mergeIntoCache(items);
      } catch (err) {
        if (active) setError(String(err?.response?.data?.detail || err?.message || 'Не удалось найти исполнителей'));
      } finally {
        if (active) setLoading(false);
      }
    }, 300);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, departmentId, mergeIntoCache]);

  const autocompleteProps = useMemo(() => ({
    filterOptions: options => options,
    inputValue,
    clearOnBlur: false,
    onInputChange,
    loading,
    noOptionsText: query.trim().length < TASK_ASSIGNEE_SEARCH_MIN_CHARS
      ? 'Введите фамилию или логин'
      : (error || 'Ничего не найдено'),
  }), [error, inputValue, loading, onInputChange, query]);

  const getPickerOptions = useCallback((...selected) => mergeTaskAssigneeOptions(...selected, results), [results]);
  return { autocompleteProps, getPickerOptions, reset };
}

const hasName = user => Boolean(user?.full_name?.trim() || user?.username?.trim());

export default function useTaskAssigneeDirectory({ departmentId = '' } = {}) {
  const [cache, setCache] = useState(() => new Map());
  const resolving = useRef(new Map());

  const mergeIntoCache = useCallback((users) => {
    const items = Array.isArray(users) ? users : [];
    if (!items.length) return;
    setCache((prev) => {
      const next = new Map(prev);
      items.forEach((user) => {
        const id = String(user?.id || '').trim();
        if (id && (hasName(user) || !hasName(next.get(id)))) next.set(id, user);
      });
      return next;
    });
  }, []);

  const getById = useCallback((id) => {
    const normalized = String(id || '').trim();
    return normalized ? (cache.get(normalized) || null) : null;
  }, [cache]);

  const assignees = usePeopleSearch(departmentId, mergeIntoCache);
  const observers = usePeopleSearch(departmentId, mergeIntoCache);

  const cacheRef = useRef(cache);
  cacheRef.current = cache;

  const resolveByIds = useCallback(async (ids, options = {}) => {
    const normalizedIds = [...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean),
    )];
    if (!normalizedIds.length) return [];

    const scope = String(options.departmentId ?? departmentId ?? '').trim();
    const key = id => JSON.stringify([scope, id]);
    const missing = normalizedIds.filter(id => !hasName(cacheRef.current.get(id)));
    const pending = resolving.current;
    const requested = missing.filter(id => !pending.has(key(id)));
    for (const batch of splitUserIds(requested)) {
      const params = { ids: batch.join(',') };
      if (scope) params.department_id = scope;
      const request = Promise.resolve()
        .then(() => hubTaskSupportAPI.getAssignees(params))
        .then(payload => {
          const items = Array.isArray(payload?.items) ? payload.items : [];
          mergeIntoCache(items);
          return items;
        })
        .catch(() => [])
        .finally(() => batch.forEach(id => pending.delete(key(id))));
      batch.forEach(id => pending.set(key(id), request));
    }
    const batches = await Promise.all(new Set(missing.map(id => pending.get(key(id)))));
    const fetched = new Map(batches.flat().map(item => [String(item.id), item]));
    return normalizedIds.map(id => fetched.get(id) || cacheRef.current.get(id)).filter(Boolean);
  }, [departmentId, mergeIntoCache]);

  return { assignees, observers, resolveByIds, getById, mergeIntoCache };
}

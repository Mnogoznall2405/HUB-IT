import { useEffect, useMemo, useRef, useState } from 'react';

import { chatStickersAPI } from '../../api/chatStickers';

const SEARCH_DEBOUNCE_MS = 250;

export default function useInstalledStickerSearch({ query, enabled, scopeKey, packs }) {
  const requestKey = useMemo(() => ({}), [query, enabled, scopeKey, packs]);
  const activeRequest = useRef(null);
  const [result, setResult] = useState(null);

  useEffect(() => {
    setResult(null);
    if (!enabled || !query) return undefined;

    const controller = new AbortController();
    let busy = false;
    const load = async (offset) => {
      if (busy || controller.signal.aborted) return;
      busy = true;
      setResult((previous) => ({
        key: requestKey,
        items: previous?.key === requestKey ? previous.items : null,
        nextOffset: offset || null,
        loading: true,
      }));
      try {
        const page = await chatStickersAPI.searchInstalled(query, { offset, signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!Array.isArray(page?.items)) throw new Error('Invalid sticker search response');
        const nextOffset = Number.isInteger(page.next_offset) && page.next_offset > offset
          ? page.next_offset : null;
        setResult((previous) => {
          const items = new Map((offset > 0 ? previous?.items || [] : []).map((item) => [item.id, item]));
          page.items.forEach((item) => items.set(item.id, item));
          return { key: requestKey, items: [...items.values()], nextOffset, loading: false };
        });
      } catch {
        if (!controller.signal.aborted) {
          setResult((previous) => offset > 0 && previous?.key === requestKey
            ? { ...previous, loading: false, retryPage: true }
            : { key: requestKey, items: null, nextOffset: null, loading: false });
        }
      } finally {
        busy = false;
      }
    };
    activeRequest.current = { key: requestKey, load };
    const timer = setTimeout(() => void load(0), SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
      activeRequest.current = null;
    };
  }, [enabled, query, requestKey]);

  const current = result?.key === requestKey ? result : null;
  return {
    items: current?.items ?? null,
    loading: current?.loading ?? Boolean(enabled && query && !current),
    hasMore: current?.nextOffset != null,
    retryPage: Boolean(current?.retryPage),
    loadMore: () => {
      if (current?.nextOffset != null && activeRequest.current?.key === requestKey) {
        void activeRequest.current.load(current.nextOffset);
      }
    },
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { networksAPI } from '../api/networks';

const EMPTY_SNAPSHOT = {
  identity: '',
  status: 'empty',
  url: '',
  isPdf: false,
  renderedFrom: '',
  error: '',
};

/**
 * Component-scoped loader for the interactive network map preview.
 *
 * The download starts only on the first active use of an identity
 * (`branchId:mapId:version`); the pending promise or ready blob is retained
 * across tab leave/re-entry — including completion while hidden — so warm
 * returns cost zero network traffic. Each identity setup owns a fresh entry
 * object: cancellation and revocation abort only that entry, so an A→B→A
 * sequence can never revive or corrupt the previous generation's state.
 */
export function useNetworkMapPreview({ mapId, branchId, version, active }) {
  const numericMapId = Number(mapId || 0) || 0;
  const identity = numericMapId
    ? `${Number(branchId || 0) || 0}:${numericMapId}:${String(version || '')}`
    : '';

  const entryRef = useRef(null);
  const [snapshot, setSnapshot] = useState(EMPTY_SNAPSHOT);
  const [retryNonce, setRetryNonce] = useState(0);

  // Lifecycle: keyed ONLY by identity. Every setup creates a new entry object;
  // cleanup (identity change or unmount) cancels exactly that object, never a
  // later generation. Tab switches only flip `active` and never reach here.
  useEffect(() => {
    const entry = {
      identity,
      started: false,
      cancelled: false,
      controller: null,
      url: '',
    };
    entryRef.current = entry;
    return () => {
      entry.cancelled = true;
      if (entry.controller) {
        entry.controller.abort();
        entry.controller = null;
      }
      if (entry.url) {
        URL.revokeObjectURL(entry.url);
        entry.url = '';
      }
    };
  }, [identity]);

  // Start-if-active: separate from lifecycle so tab switches (which only
  // flip `active`) never cancel or restart a retained download. All async
  // continuations validate against the captured entry object, so a stale
  // response can never land in a newer generation's state.
  useEffect(() => {
    const entry = entryRef.current;
    if (!active || !identity || !entry || entry.identity !== identity) return undefined;
    if (entry.started) return undefined;
    entry.started = true;

    const controller = new AbortController();
    entry.controller = controller;
    setSnapshot({ ...EMPTY_SNAPSHOT, identity, status: 'loading' });

    const isCurrent = () => !entry.cancelled
      && entryRef.current === entry
      && entry.controller === controller
      && !controller.signal.aborted;

    void (async () => {
      try {
        const response = await networksAPI.downloadMapFile(
          numericMapId,
          { render: 'auto' },
          { signal: controller.signal },
        );
        if (!isCurrent()) return;
        const contentType = response?.headers?.['content-type'] || 'application/octet-stream';
        const renderedFrom = String(response?.headers?.['x-map-rendered-from'] || '').toLowerCase();
        const url = URL.createObjectURL(new Blob([response.data], { type: contentType }));
        entry.url = url;
        entry.controller = null;
        setSnapshot({
          identity,
          status: 'ready',
          url,
          isPdf: String(contentType).toLowerCase().includes('pdf'),
          renderedFrom,
          error: '',
        });
      } catch (requestError) {
        if (!isCurrent()) return;
        entry.controller = null;
        // eslint-disable-next-line no-console
        console.error('Failed to download map file:', requestError);
        setSnapshot({
          ...EMPTY_SNAPSHOT,
          identity,
          status: 'error',
          error: String(requestError?.message || requestError || 'error'),
        });
      }
    })();
    return undefined;
  }, [active, identity, numericMapId, retryNonce]);

  const retry = useCallback(() => {
    const entry = entryRef.current;
    if (!entry) return;
    // Explicit user retry: clear the failed attempt and restart once.
    entry.started = false;
    if (entry.controller) {
      entry.controller.abort();
      entry.controller = null;
    }
    setRetryNonce((nonce) => nonce + 1);
  }, []);

  // Never render state keyed to a different identity — even before the
  // lifecycle effect had a chance to run after a map switch.
  if (!identity) return { ...EMPTY_SNAPSHOT, retry };
  if (snapshot.identity !== identity) {
    return { ...EMPTY_SNAPSHOT, identity, status: 'loading', retry };
  }
  return { ...snapshot, retry };
}

export default useNetworkMapPreview;

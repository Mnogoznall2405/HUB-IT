import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import * as chatApi from '../../api/chatApi';
import type { ChatMessage } from '../../api/types';
import { formatApiError } from '../../api/formatError';
import { threadSearchMatch } from '../../chat/threadSearchMatch';
import { showNativeToast } from '../../components/nativeToast';

/** In-thread message search: query state, offline local corpus, remote search. */
export function useThreadSearch({
  conversationId,
  userId,
  offlineMode,
  mountedRef,
  accumulatedMessagesRef,
  messages,
}: {
  conversationId: string;
  userId?: number;
  offlineMode: boolean;
  mountedRef: MutableRefObject<boolean>;
  accumulatedMessagesRef: MutableRefObject<ChatMessage[]>;
  messages: ChatMessage[];
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ChatMessage[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchCompleted, setSearchCompleted] = useState(false);
  const [searchDay, setSearchDay] = useState<Date>();
  const [resultIndex, setResultIndex] = useState<number | null>(null);
  const searchRequestRef = useRef(0);
  const [cursor, setCursor] = useState<string>();
  const [total, setTotal] = useState<number>();
  const loadingPage = useRef<number | null>(null);

  useEffect(() => {
    searchRequestRef.current += 1;
    setCursor(undefined);
    setTotal(undefined);
    setSearching(false);
    setResultIndex(null);
    setSearchResults([]);
    setSearchCompleted(false);
    if (!searchOpen) setSearchDay(undefined);
    return () => { searchRequestRef.current += 1; };
  }, [searchQuery, searchOpen, offlineMode, conversationId, userId]);

  useEffect(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setSearchResults([]);
    setSearchCompleted(false);
  }, [conversationId, userId]);

  const fetchHits = useCallback(async (
    day: Date | undefined,
    before?: string,
    focusNext?: (message: ChatMessage, index: number) => void,
  ) => {
    const query = searchQuery.trim();
    if ((!query && !day) || searching || loadingPage.current === searchRequestRef.current) return;
    if (!before) {
      setSearchDay(day);
      setResultIndex(null);
      setSearchResults([]);
      setSearchCompleted(false);
      setCursor(undefined);
      setTotal(undefined);
    }
    const request = ++searchRequestRef.current;
    const currentSearch = () => mountedRef.current && searchRequestRef.current === request;
    setSearching(true);
    if (offlineMode) {
      const normalizedQuery = query.toLocaleLowerCase('ru-RU');
      const corpus = accumulatedMessagesRef.current.length
        ? accumulatedMessagesRef.current
        : messages;
      setSearchResults(corpus.filter((message) => !message.is_deleted
        && (!day || new Date(message.created_at || '').toDateString() === day.toDateString())
        && (!normalizedQuery || threadSearchMatch(message, normalizedQuery))
      ));
      setSearchCompleted(true);
      setSearching(false);
      return;
    }
    loadingPage.current = request;
    let firstNew: ChatMessage | undefined;
    try {
      const page = before ? await chatApi.searchMessages(conversationId, query, day, before)
        : await chatApi.searchMessages(conversationId, query, day);
      if (!currentSearch()) return;
      const previous = before ? searchResults : [];
      const seen = new Set(previous.map(message => message.id));
      const next = page.items[page.items.length - 1]?.id;
      if (page.has_more && (!next || seen.has(next))) {
        throw new Error('Не удалось загрузить следующую страницу поиска');
      }
      const added = page.items.filter(message => {
        if (seen.has(message.id)) return false;
        seen.add(message.id);
        return true;
      });
      setCursor(page.has_more ? next : undefined);
      if (page.total_count != null) setTotal(page.total_count);
      setSearchResults(previous.concat(added));
      setSearchCompleted(true);
      firstNew = added[0];
    } catch (cause) {
      if (currentSearch()) {
        showNativeToast('Не удалось выполнить поиск', formatApiError(cause, 'Повторите попытку'));
      }
    } finally {
      if (loadingPage.current === request) loadingPage.current = null;
      if (currentSearch()) setSearching(false);
    }
    // Let focus own the spinner while it loads the hit's history window.
    if (firstNew && currentSearch()) focusNext?.(firstNew, searchResults.length);
  }, [accumulatedMessagesRef, conversationId, messages, mountedRef, offlineMode, searchQuery, searchResults, searching]);

  const runSearch = useCallback((day = searchDay) => fetchHits(day), [fetchHits, searchDay]);
  const loadMore = useCallback(async (focusNext?: (message: ChatMessage, index: number) => void) => {
    if (cursor && !offlineMode) await fetchHits(searchDay, cursor, focusNext);
  }, [cursor, fetchHits, offlineMode, searchDay]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchResults([]);
    setSearchCompleted(false);
  }, []);

  return {
    searchDay,
    clearDay: () => {
      searchRequestRef.current += 1;
      setCursor(undefined);
      setTotal(undefined);
      setSearchDay(undefined);
      setSearching(false);
      setSearchResults([]);
      setSearchCompleted(false);
      setResultIndex(null);
    },
    resultIndex,
    setResultIndex,
    searchRequestRef,
    searchOpen,
    setSearchOpen,
    searchQuery,
    setSearchQuery,
    searchResults,
    hasMore: Boolean(cursor),
    totalCount: cursor ? Math.max(total ?? 0, searchResults.length) : searchResults.length,
    loadMore,
    searching,
    setSearching,
    searchCompleted,
    runSearch,
    closeSearch,
    setSearchResults,
    setSearchCompleted,
  };
}

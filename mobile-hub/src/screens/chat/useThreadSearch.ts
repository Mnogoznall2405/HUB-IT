import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import * as chatApi from '../../api/chatApi';
import type { ChatMessage } from '../../api/types';
import { formatApiError } from '../../api/formatError';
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

  useEffect(() => {
    searchRequestRef.current += 1;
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

  const runSearch = useCallback(async (day = searchDay) => {
    const query = searchQuery.trim();
    if ((!query && !day) || searching) return;
    setSearchDay(day);
    setResultIndex(null);
    setSearchResults([]);
    const request = ++searchRequestRef.current;
    const currentSearch = () => mountedRef.current && searchRequestRef.current === request;
    setSearching(true);
    setSearchCompleted(false);
    if (offlineMode) {
      const normalizedQuery = query.toLocaleLowerCase('ru-RU');
      const corpus = accumulatedMessagesRef.current.length
        ? accumulatedMessagesRef.current
        : messages;
      setSearchResults(corpus.filter((message) => !message.is_deleted
        && (!day || new Date(message.created_at || '').toDateString() === day.toDateString())
        && String(message.body_text || '').toLocaleLowerCase('ru-RU').includes(normalizedQuery)
      ).reverse());
      setSearchCompleted(true);
      setSearching(false);
      return;
    }
    try {
      const results = day ? await chatApi.searchMessages(conversationId, query, day)
        : await chatApi.searchMessages(conversationId, query);
      if (currentSearch()) {
        setSearchResults(results);
        setSearchCompleted(true);
      }
    } catch (cause) {
      if (currentSearch()) {
        showNativeToast('Не удалось выполнить поиск', formatApiError(cause, 'Повторите попытку'));
      }
    } finally {
      if (currentSearch()) setSearching(false);
    }
  }, [accumulatedMessagesRef, conversationId, messages, mountedRef, offlineMode, searchQuery, searchDay, searching]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchResults([]);
    setSearchCompleted(false);
  }, []);

  return {
    searchDay,
    clearDay: () => {
      searchRequestRef.current += 1;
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
    searching,
    setSearching,
    searchCompleted,
    runSearch,
    closeSearch,
    setSearchResults,
    setSearchCompleted,
  };
}

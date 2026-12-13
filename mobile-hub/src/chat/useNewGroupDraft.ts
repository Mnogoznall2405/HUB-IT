import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { ChatUserSummary } from '../api/types';
import { createNativeFormDraftSession } from '../drafts/nativeFormDrafts';

type GroupDraft = { title: string; members: ChatUserSummary[] };
const empty: GroupDraft = { title: '', members: [] };

export function useNewGroupDraft(owner: number, onRestore: () => void) {
  const [group, setGroup] = useState(empty);
  const [ready, setReady] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [error, setError] = useState('');
  const session = useRef<ReturnType<typeof createNativeFormDraftSession<GroupDraft>> | null>(null);
  const pending = useRef<GroupDraft | null>(null);
  const latestEdit = useRef<GroupDraft | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const current = session.current;
    const next = pending.current;
    if (!current || !next) return;
    pending.current = null;
    const save = next.title || next.members.length ? current.write(next) : current.clear({ keepOpen: true });
    void save.catch(() => {
      if (session.current !== current || latestEdit.current !== next) return;
      pending.current = next;
      setError('Не удалось сохранить черновик группы. Не закрывайте форму.');
    });
  }, []);

  useEffect(() => {
    setGroup(empty);
    setError('');
    setReady(false);
    if (!owner) return;
    const current = createNativeFormDraftSession<GroupDraft>(owner, 'chat-new-group');
    session.current = current;
    void current.read().then(saved => {
      if (session.current !== current) return;
      if (saved) {
        if (typeof saved.title !== 'string' || !Array.isArray(saved.members)
          || !saved.members.every(person => Number.isSafeInteger(person?.id) && person.id > 0 && typeof person.username === 'string')) {
          throw new Error('Invalid group draft');
        }
        setGroup(saved);
        onRestore();
      }
      setReady(true);
    }).catch(() => {
      if (session.current === current) setError('Не удалось прочитать черновик группы. Сохранённые данные не изменены.');
    });
    const listener = AppState.addEventListener('change', state => { if (state !== 'active') flush(); });
    return () => {
      listener.remove();
      flush();
      session.current = null;
    };
  }, [owner, onRestore, flush, readAttempt]);

  const edit = (next: GroupDraft) => {
    if (!ready || !session.current) return;
    latestEdit.current = next;
    pending.current = next;
    setGroup(next);
    setError('');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, 350);
  };

  // Bind completion to the submitting editor, not to a sheet reopened
  // while the server was creating this group.
  const current = session.current;
  const clearSubmitted = async () => {
    if (!current) return;
    if (session.current === current) {
      pending.current = null;
      flush();
      session.current = null;
    }
    await current.clear();
  };

  return { group, edit, ready, error, flush, clearSubmitted, retryRead: () => setReadAttempt(value => value + 1) };
}

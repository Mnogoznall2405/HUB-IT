import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { readHomePins, writeHomePins } from './preferenceCache';

type HomePinsState = {
  owner: number;
  paths: string[];
  status: 'loading' | 'ready' | 'saving' | 'failed';
  error: string;
};

const empty: HomePinsState = { owner: 0, paths: [], status: 'loading', error: '' };

export function useHomePins(userId: number) {
  const [state, setState] = useState(empty);
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const writes = useRef<Promise<void>>(Promise.resolve());
  const version = useRef(0);
  const busy = useRef(false);

  useEffect(() => {
    const requestVersion = ++version.current;
    busy.current = false;
    setState(empty);
    if (!Number.isInteger(userId) || userId <= 0) return undefined;
    void writes.current.then(async () => {
      if (version.current !== requestVersion) return;
      try {
        const paths = await readHomePins(userId);
        if (version.current === requestVersion) setState({ owner: userId, paths, status: 'ready', error: '' });
      } catch {
        if (version.current === requestVersion) {
          setState({ ...empty, owner: userId, status: 'failed', error: 'Не удалось прочитать избранное.' });
        }
      }
    });
    return () => { version.current += 1; };
  }, [userId, attempt]);

  const current = Number.isInteger(userId) && userId > 0 && state.owner === userId ? state : empty;
  const save = useCallback((paths: string[]) => {
    if (current.status !== 'ready' || busy.current) return;
    busy.current = true;
    const requestVersion = version.current;
    setState({ ...current, status: 'saving', error: '' });
    writes.current = writes.current.then(async () => {
      try {
        await writeHomePins(userId, paths);
        if (requestVersion === version.current) setState({ owner: userId, paths, status: 'ready', error: '' });
      } catch {
        if (requestVersion === version.current) {
          setState({ ...current, error: 'Не удалось сохранить избранное. Повторите действие.' });
        }
      } finally {
        if (requestVersion === version.current) busy.current = false;
      }
    });
  }, [current, userId]);

  return useMemo(() => ({ ...current, save, retry }), [current, save, retry]);
}

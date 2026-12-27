import { useEffect, useMemo, useState } from 'react';
import type { TaskAssignee } from '../api/taskApi';

type Lookup = (query: string, limit: number) => Promise<TaskAssignee[]>;
type Response = { term: string; people: TaskAssignee[]; failed?: boolean };

export function useTaskPeopleSearch(initial: TaskAssignee[], query: string, lookup: Lookup, enabled: boolean) {
  const term = query.trim().toLocaleLowerCase('ru');
  const [response, setResponse] = useState<Response | null>(null);
  const remote = enabled && term.length > 0;
  useEffect(() => {
    setResponse(null);
    if (!remote) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const people = await lookup(term, 100);
        if (active) setResponse({ term, people });
      } catch {
        if (active) setResponse({ term, people: [], failed: true });
      }
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [lookup, remote, term]);

  const current = remote && response?.term === term ? response : null;
  const people = useMemo(() => {
    if (!term) return initial;
    // Keep local matches on fields such as job title which the server may not index.
    const matches = initial.filter(person => [person.full_name, person.username, person.department, person.job_title]
      .some(value => value?.toLocaleLowerCase('ru').includes(term)));
    const byId = new Map(matches.map(person => [person.id, person]));
    current?.people.forEach(person => byId.set(person.id, person));
    return [...byId.values()];
  }, [current, initial, term]);
  return { people, pending: remote && !current, failed: Boolean(current?.failed) };
}

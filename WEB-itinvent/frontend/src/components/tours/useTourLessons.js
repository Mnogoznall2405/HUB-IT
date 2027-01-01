import { useEffect, useState } from 'react';
import lessonsUrl from './tourLessons.json?url';

// These are static, versioned assets. A failed optional download should never
// invoke the app's chunk-recovery reload and discard an open editor's draft.
let cached;
let pending;

async function fetchLessons() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(lessonsUrl, { signal: controller.signal });
    if (!response.ok) throw new Error('Lessons unavailable');
    const data = await response.json();
    if (!data || !Object.keys(data).length || !Object.values(data).every(lesson =>
      Array.isArray(lesson?.steps) && Array.isArray(lesson.practice?.answers))) {
      throw new Error('Invalid lessons');
    }
    cached = data;
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export function useTourLessons(enabled = true) {
  const [lessons, setLessons] = useState(cached);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled || lessons) return undefined;
    let active = true;
    setFailed(false);
    pending ??= fetchLessons().catch(error => {
      pending = undefined;
      throw error;
    });
    pending.then(
      data => { if (active) setLessons(data); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [enabled, lessons, attempt]);
  return { lessons, failed, retry: () => setAttempt(value => value + 1) };
}

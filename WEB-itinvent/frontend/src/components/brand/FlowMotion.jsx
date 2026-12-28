import { useLayoutEffect, useRef } from 'react';
import './flowMotion.css';

const motionAllowed = () => window.matchMedia?.('(prefers-reduced-motion: no-preference)')?.matches;

// Keep fixed composers, sticky headers and the shared outlet in their own coordinate space.
export function useSectionReveal(pathname) {
  const main = useRef(null);
  const section = pathname.split('/')[1];
  const previous = useRef(section);
  useLayoutEffect(() => {
    const changed = section !== previous.current;
    previous.current = section;
    if (!changed || !motionAllowed()) return;
    const animation = main.current?.animate?.([{ opacity: 0.48 }, { opacity: 1 }], {
      duration: 230, easing: 'cubic-bezier(.15,.7,.25,1)', id: 'hub-section',
    });
    return () => animation?.cancel();
  }, [section]);
  return main;
}

export function TypingLine({ text }) {
  return (
    <span className="hub-typing">
      {text.replace(/(?:\.\.\.|…)$/, '')}
      <span aria-hidden="true"><i /><i /><i /></span>
    </span>
  );
}

export function TaskCheck({ checked = true }) {
  return (
    <svg aria-hidden="true" className="hub-check" data-checked={checked} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" />
      <path pathLength="1" d="m7.6 12 3 3 5.9-6" />
    </svg>
  );
}

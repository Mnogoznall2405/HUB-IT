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

// Reveal only a newly selected panel. A refresh of the current selection
// must leave keyboard focus, sticky descendants and virtual rows untouched.
export function usePanelReveal(key, ready = true, externalRef) {
  const localRef = useRef(null);
  const target = externalRef || localRef;
  const shown = useRef(key);
  useLayoutEffect(() => {
    if (!ready || !target.current || shown.current === key) return;
    shown.current = key;
    const media = window.matchMedia?.('(prefers-reduced-motion: no-preference)');
    if (!media?.matches) return;
    const animation = target.current.animate?.([{ opacity: 0.62 }, { opacity: 1 }], {
      id: 'hub-panel', duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)',
    });
    if (!animation) return;
    const cancel = () => animation.cancel();
    media.addEventListener?.('change', cancel);
    return () => {
      media.removeEventListener?.('change', cancel);
      cancel();
    };
  }, [key, ready, target]);
  return target;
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

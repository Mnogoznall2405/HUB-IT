import { useState } from 'react';
import { useMediaQuery, useTheme } from '@mui/material';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import { DashboardWave } from '../brand/HubMotion';
import './lessonMotion.css';

// A single non-interactive layer. Never transform the shell, sticky panels or editors.
export function SectionWave() {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const dark = useTheme().palette.mode === 'dark';
  const [finished, setFinished] = useState(false);
  if (finished || reduced) return null;
  return (
    <div aria-hidden="true" className="hub-section-wave"
      onAnimationEnd={event => { if (event.target === event.currentTarget) setFinished(true); }}>
      <DashboardWave dark={dark} />
    </div>
  );
}

export default function LessonArt({ tour, index = 0, practice = false, preview = false }) {
  const Icon = practice ? CheckRoundedIcon : tour.icon;
  const row = index % 3;
  return (
    <div className="hub-lesson-art" aria-hidden="true" data-preview={preview} data-practice={practice}>
      {!preview && <DashboardWave dark />}
      <div className="hub-lesson-orb"><Icon fontSize="inherit" /></div>
      <svg className="hub-lesson-screen" viewBox="0 0 170 100" fill="none" focusable="false">
        <rect x="2" y="3" width="157" height="93" rx="12" fill="#112844" stroke="#719fd8" />
        <path d="M3 22H158" stroke="#355579" />
        {[13, 20, 27].map(cx => <circle key={cx} cx={cx} cy="13" r="2" fill="#70cafa" />)}
        {['#70c7fc', '#968cfb', '#4ce5cd'].map((color, i) => (
          <g key={color} transform={`translate(10 ${27 + 22 * i})`}>
            <rect className={row === i ? 'lesson-select' : ''} width="141" height="19" rx="5" fill={i === row ? '#21558b' : '#182f4b'} />
            <rect x="6" y="5" width="9" height="9" rx="3" fill={color} />
            <rect x="21" y="6" width={76 - i * 13} height="2.6" rx="1.3" fill="#d2e6ff" />
            <rect x="21" y="11" width={38 + i * 12} height="2" rx="1" fill="#7494b4" />
            <circle cx="130" cy="9.5" r="3" fill={row === i ? '#6bead9' : '#416086'} />
          </g>
        ))}
        <g transform={`translate(119 ${36 + row * 22})`}>
          <circle className="lesson-ripple" r="12" stroke="#8ef8ff" strokeWidth="2" />
          <path className="lesson-cursor" d="M0 0L6 19L10 12L19 10Z" fill="#fff" stroke="#173858" strokeLinejoin="round" />
        </g>
      </svg>
    </div>
  );
}

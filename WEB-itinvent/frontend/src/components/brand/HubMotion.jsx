import { memo, useId } from 'react';
import './hubMotion.css';

// Two fans of curves cross in the same space, without a WebGL context on the dashboard.
const waves = Array.from({ length: 28 }, (_, index) => {
  const t = index / 27;
  return (
    <path
      key={index}
      d={`M-12 ${97 - t * 31} C100 ${150 - t * 132} 144 ${-94 + t * 174} 249 ${44 + 19 * t} S375 ${121 - 152 * t} 471 ${-29 + 102 * t}`}
      strokeWidth={index === 0 || index === 27 ? 1.15 : 0.65}
    />
  );
});

export const DashboardWave = memo(function DashboardWave({ dark, loading }) {
  const id = useId().replace(/:/g, '');
  return (
    <div aria-hidden="true" className="hub-wave" data-dark={dark} data-loading={loading}>
      <svg viewBox="0 0 400 120" preserveAspectRatio="none" focusable="false" fill="none">
        <defs>
          <linearGradient id={id} x1="0" x2="1">
            <stop stopColor="#518cff" stopOpacity="0" />
            <stop offset=".38" stopColor="#6b81ff" />
            <stop offset=".66" stopColor={dark ? '#46eaff' : '#008ace'} />
            <stop offset=".9" stopColor="#399dff" />
            <stop offset="1" stopColor="#9671ff" />
          </linearGradient>
        </defs>
        <g stroke={`url(#${id})`}>
          <g className="hub-wave-back">{waves}</g>
          <g className="hub-wave-front">{waves}</g>
        </g>
      </svg>
    </div>
  );
});

export function NavLight({ items, active, dark }) {
  const index = items.findIndex((item) => item.path === active);
  if (!items.length) return null;
  return (
    <span
      aria-hidden="true"
      className="hub-nav-light"
      data-dark={dark}
      style={{
        width: `${100 / items.length}%`,
        transform: `translateX(${Math.max(0, index) * 100}%)`,
        opacity: index < 0 ? 0 : 1,
      }}
    />
  );
}

export function HubOrbit({ size, dark }) {
  return (
    <div className="hub-orbit" data-dark={dark} style={{ width: size, height: size }}>
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <img src="/pwa-192.png" alt="HUB-IT" />
    </div>
  );
}

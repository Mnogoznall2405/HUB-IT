import { useEffect, useRef } from 'react';
import useMediaQuery from '@mui/material/useMediaQuery';
import './loginMark.css';

export default function LoginMark({ checking }) {
  const host = useRef(null);
  const reduce = useMediaQuery('(prefers-reduced-motion: reduce)');

  useEffect(() => {
    const node = host.current;
    if (reduce || !window.WebGL2RenderingContext || !window.IntersectionObserver) return undefined;
    let disposed = false;
    let scene;
    let pending = false;
    let visible = false;

    const stop = () => {
      disposed = true;
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
      scene?.dispose();
    };
    function sync() {
      const active = visible && !document.hidden;
      if (scene) scene.setActive(active);
      else if (active && !pending) {
        pending = true;
        import('./loginScene').then(({ mountScene }) => {
          if (disposed) return;
          scene = mountScene(node, stop);
          if (scene) sync();
          else stop();
        }).catch(stop);
      }
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(node);
    document.addEventListener('visibilitychange', sync);
    return stop;
  }, [reduce]);

  return (
    <span ref={host} aria-hidden="true" data-login-decorative="true"
      className="login-mark" data-motion={checking ? 'checking' : 'idle'}>
      <img src="/pwa-512.png" alt="" />
    </span>
  );
}

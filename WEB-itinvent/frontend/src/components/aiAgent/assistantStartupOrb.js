import { BufferAttribute, BufferGeometry, OrthographicCamera, Points, Scene, ShaderMaterial, WebGLRenderer } from 'three';

// A Fibonacci shell with a travelling ripple. The points converge on the first
// turn, then breathe at a steady cadence independent of the connection time.
export function mountOrb(host) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('webgl2', { alpha: true, powerPreference: 'low-power' });
  if (!context) return undefined;
  const renderer = new WebGLRenderer({ canvas, context, alpha: true });
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 6);
  camera.position.z = 3;
  const count = host.clientWidth < 100 ? 650 : 4200;
  const coords = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const y = (2 * i + 1) / count - 1;
    const r = Math.sqrt(1 - y * y);
    const a = i * Math.PI * (3 - Math.sqrt(5));
    coords.set([r * Math.sin(a), y, r * Math.cos(a)], 3 * i);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(coords, 3));
  const uniforms = { t: { value: 0 }, size: { value: 1 } };
  const material = new ShaderMaterial({
    uniforms, transparent: true, depthWrite: false,
    vertexShader: `
      uniform float t, size;
      varying vec4 tint;
      void main() {
        vec3 p = position;
        float phase = p.y * 10. + 2.4 * sin(p.x * 3. + p.z + t) - 2. * t;
        float light = pow(.5 + .5 * cos(phase), 4.);
        float scatter = (1. - smoothstep(0., .95, t)) * (.5 + .5 * sin(p.y * 831.));
        p *= .79 + .05 * sin(phase) + scatter * .18;
        float nearSide = smoothstep(-.25, .6, p.z);
        tint = vec4(mix(vec3(.08,.38,1.), vec3(.6,1.,1.), light + .25 * nearSide),
                    .23 + nearSide * .56 + light * .18);
        gl_PointSize = size * (.75 + light * .62);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.);
      }`,
    fragmentShader: `
      varying vec4 tint;
      void main() {
        gl_FragColor = vec4(tint.rgb, tint.a * (1. - smoothstep(.18,.5,length(gl_PointCoord-.5))));
      }`,
  });
  const points = new Points(geometry, material);
  scene.add(points);
  let frame;
  let last = 0;
  let stopped = false;
  function draw(now) {
    if (stopped || document.hidden) return;
    if (now - last >= 33) {
      uniforms.t.value += Math.min(0.06, (now - last) / 1000);
      last = now;
      points.rotation.y = uniforms.t.value * 0.3;
      points.rotation.z = -0.5;
      try {
        renderer.render(scene, camera);
        if (!canvas.parentNode) host.appendChild(canvas);
      } catch {
        dispose();
        return;
      }
    }
    frame = window.requestAnimationFrame(draw);
  }
  function resume() {
    window.cancelAnimationFrame(frame);
    if (!stopped && !document.hidden) frame = window.requestAnimationFrame(draw);
  }
  const observer = new ResizeObserver(() => {
    const px = Math.max(1, Math.round(host.clientWidth * Math.min(window.devicePixelRatio || 1, 2)));
    renderer.setSize(px, px, false);
    uniforms.size.value = Math.max(1.4, px / Math.sqrt(count) * 0.8);
    resume();
  });
  function dispose() {
    if (stopped) return;
    stopped = true;
    window.cancelAnimationFrame(frame);
    observer.disconnect();
    document.removeEventListener('visibilitychange', resume);
    canvas.removeEventListener('webglcontextlost', dispose);
    canvas.remove();
    geometry.dispose();
    material.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  }
  canvas.addEventListener('webglcontextlost', dispose);
  document.addEventListener('visibilitychange', resume);
  observer.observe(host);
  return dispose;
}

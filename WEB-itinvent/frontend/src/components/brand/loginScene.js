/* global document, window, requestAnimationFrame, cancelAnimationFrame, ResizeObserver */
import {
  AdditiveBlending, BufferGeometry, CylinderGeometry, Float32BufferAttribute,
  Mesh, PerspectiveCamera, Points, Quaternion, Scene, ShaderMaterial,
  SphereGeometry, TorusGeometry, Vector3, WebGLRenderer,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Coordinates from the 512px HUB mark. Keep the circuit paths separate so that
// the gaps and terminal pads remain legible as the mark tilts.
function circuit(uniforms) {
  const paths = [
    [[262,178], [187,178], [187,206], [257,206], [234,239]],
    [[218,249], [240,277], [294,203]],
    [[284,178], [336,178], [336,188], [299,241], [254,304], [325,304], [325,333]],
    [[206,279], [175,322], [175,325], [204,325], [228,292]],
    [[224,325], [306,325]],
  ];
  const pieces = [new TorusGeometry(0.64, 0.021, 16, 144)];
  const point = ([x, y]) => new Vector3((x - 256) / 242, (256 - y) / 242, 0.04);
  const up = new Vector3(0, 1, 0);
  for (const path of paths) {
    const points = path.map(point);
    points.forEach((start, i) => {
      const end = points[i + 1];
      if (!end) return;
      const delta = end.clone().sub(start);
      const rod = new CylinderGeometry(0.021, 0.021, delta.length(), 12);
      const center = start.clone().lerp(end, 0.5);
      rod.applyQuaternion(new Quaternion().setFromUnitVectors(up, delta.normalize()));
      pieces.push(rod.translate(center.x, center.y, center.z));
      if (i) pieces.push(new SphereGeometry(0.021, 12, 8).translate(start.x, start.y, start.z));
    });
  }
  for (const xy of [[262,178],[187,178],[187,206],[294,203],[299,241],[206,279],[325,304],[325,333]]) {
    const p = point(xy);
    pieces.push(new SphereGeometry(0.04, 20, 14).translate(p.x, p.y, p.z));
  }
  const geometry = mergeGeometries(pieces);
  pieces.forEach((piece) => piece.dispose());
  return new Mesh(geometry, new ShaderMaterial({
    uniforms,
    vertexShader: `
      varying vec3 n, p;
      void main() {
        n = normalMatrix * normal;
        p = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      varying vec3 n, p;
      uniform float time;
      void main() {
        vec3 N = normalize(n);
        float gloss = pow(max(0., dot(N, normalize(vec3(-.3, .56, .8)))), 5.);
        float edge = pow(1. - abs(N.z), 2.);
        float sweep = pow(.5 + .5*cos(atan(p.y,p.x) - time*1.6), 24.);
        vec3 metal = mix(vec3(.08,.38,.99), vec3(.14,1.,.95), .5 + p.y*.73 - p.x*.3);
        gl_FragColor = vec4(metal * (.72 + .3*N.z) + gloss*.81 + edge*.68 + sweep*.62, 1.);
      }`,
  }));
}

// A single draw call for both the wave and the surrounding sparks.
function filaments(uniforms) {
  const columns = 190;
  const rows = 48;
  const positions = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < columns; col += 1) {
      positions.push(col / columns, row / (rows - 1), Math.random());
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  const material = new ShaderMaterial({
    uniforms,
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    vertexShader: `
      uniform float time, energy, size, aspect;
      varying vec4 tint;
      void main() {
        float u = position.x, v = position.y, seed = position.z;
        float a = u*6.283185, s = v*2.-1., t = time;
        float spark = pow(seed, 12.) * (.55 + .45*sin(t*2.+seed*350.));
        vec3 p;
        float intensity;
        float x = (u*2.-1.) * aspect;
        float y = .23*sin(x*2.7 + s*1.4 + t*.55) + .13*cos(x*4. + t*.42) + s*.16;
        p = vec3(x, y, -.4 + s*.36);
        if (v > .8) {
          p.y = (fract(seed*173.)-.5)*1.85;
          p.z = sin(a*62.)*.37;
        }
        float angle = a + t*.13 + s*.24;
        vec3 ring = vec3(cos(angle),sin(angle),0.)*(.65 + s*.045);
        p = mix(p, ring, energy*.97);
        float fade = smoothstep(.34,.95,length(p.xy));
        intensity = (.07 + spark*.9 + .18*pow(.5+.5*sin(a*3.-t+s),4.)) * fade * (1.-.85*energy);
        tint.rgb = mix(vec3(.03,.55,1.),vec3(.15,1.,.92),.5+.5*sin(a+t*.3));
        tint.a = intensity;
        gl_PointSize = size * (1. + 1.65*spark + .28*energy);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p,1.);
      }`,
    fragmentShader: `
      varying vec4 tint;
      void main() {
        float d = length(gl_PointCoord - .5);
        gl_FragColor = vec4(tint.rgb, tint.a * (1. - smoothstep(.12,.5,d)));
      }`,
  });
  const cloud = new Points(geometry, material);
  cloud.frustumCulled = false;
  return cloud;
}

export function mountScene(host, onFailure) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' });
  if (!context) return null;
  const renderer = new WebGLRenderer({ canvas, context, alpha: true });
  const scene = new Scene();
  const camera = new PerspectiveCamera(28, 1, .1, 10);
  camera.position.z = 1 / Math.tan(14 * Math.PI / 180);
  const uniforms = { time: { value: 0 }, energy: { value: 0 }, size: { value: 1 }, aspect: { value: 1 } };
  const mark = circuit(uniforms);
  scene.add(mark, filaments(uniforms));

  function resize() {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (!height || !width) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 1.6);
    renderer.setSize(Math.round(width * ratio), Math.round(height * ratio), false);
    uniforms.size.value = ratio * 2.2;
    uniforms.aspect.value = camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }
  let x = 0;
  let y = 0;
  function point(event) {
    x = event.clientX / window.innerWidth - .5;
    y = event.clientY / window.innerHeight - .5;
  }
  let frame = 0;
  let last = 0;
  let active = false;
  let released = false;
  function draw(now) {
    if (!active) return;
    frame = requestAnimationFrame(draw);
    if (now - last < 1000 / 30 - 1) return;
    const dt = Math.min((now - last) / 1000, .08);
    last = now;
    const target = host.dataset.motion === 'checking' ? 1 : 0;
    const blend = 1 - Math.exp(-dt * 13);
    uniforms.energy.value += (target - uniforms.energy.value) * blend;
    uniforms.time.value += dt * (.75 + uniforms.energy.value * 1.3);
    const t = uniforms.time.value;
    mark.rotation.y += (.16 * Math.sin(t * .7) + x * .48 - mark.rotation.y) * blend;
    mark.rotation.x += (.09 * Math.cos(t * .8) + y * .38 - mark.rotation.x) * blend;
    mark.position.y = .022 * Math.sin(t);
    try {
      renderer.render(scene, camera);
      if (!canvas.parentNode) host.appendChild(canvas);
    } catch {
      onFailure();
    }
  }
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();
  canvas.addEventListener('webglcontextlost', onFailure);
  window.addEventListener('pointermove', point, { passive: true });

  return {
    setActive(value) {
      if (value === active) return;
      active = value;
      if (active) frame = requestAnimationFrame(draw);
      else cancelAnimationFrame(frame);
    },
    dispose() {
      if (released) return;
      released = true;
      active = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('pointermove', point);
      canvas.removeEventListener('webglcontextlost', onFailure);
      canvas.remove();
      scene.traverse((object) => {
        object.geometry?.dispose();
        object.material?.dispose();
      });
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

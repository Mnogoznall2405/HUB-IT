import {
  AdditiveBlending, Mesh, OrthographicCamera, Points, Scene, ShaderMaterial, SphereGeometry, WebGLRenderer,
} from "three"

// The glass surface and the outer lattice use the same deformation so the
// moving points always follow the crest of the light underneath them.
const vertexShader = `
  uniform float t, energy, dotSize;
  varying vec3 p;
  void main() {
    p = position;
    float wave = sin(4.*p.x + t) * sin(4.*p.y - t*.7) + .55*cos(5.*p.z+t);
    float r = .79 + .02*sin(t*1.6) + (.034 + energy*.04)*wave;
    #ifdef LATTICE
      r += .052 + .03*cos(p.y*18.-t*2.);
      gl_PointSize = dotSize * (1.+.45*sin(p.x*24.+t));
    #endif
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p*r, 1.);
  }`

const fragmentShader = `
  uniform float t, energy;
  varying vec3 p;
  void main() {
    vec3 n = normalize(p);
    float u = n.y + .34*sin(n.x*3.+t*.8+n.z) + .16*sin(n.z*5.-t*.6);
    float band = .5+.5*cos(u*6.+t*.8);
    float edge = pow(1.-abs(n.z),2.);
    float light = pow(.5+.5*sin(u*13.+t*1.5), 14.);
    float peak = pow(.5+.5*sin(u*29.-t*2.), 24.);
    #ifdef LATTICE
      float alpha = (1.-smoothstep(.1,.5,length(gl_PointCoord-.5)))*(.13+.51*band);
      gl_FragColor = vec4(.25+.35*light,.68+.31*light,1.,alpha);
    #else
      vec3 ink = mix(vec3(.045,.09,.38),vec3(.18,.16,.85),band);
      vec3 aqua = mix(vec3(.02,.46,.99),vec3(.02,1.,.98),band);
      vec3 c = mix(ink,aqua,.5+.48*sin(3.*u+t*.6+n.x*1.6));
      c += vec3(.24,.43,.48)*light + vec3(.46,.51,.5)*peak*(.3+energy);
      c += vec3(.45,.7,.81)*edge;
      c += vec3(.72,.86,1.)*pow(max(0.,dot(n,normalize(vec3(-.44,.68,.6)))),26.);
      gl_FragColor = vec4(c,1.);
    #endif
  }`

export function createOrb(host: HTMLElement, onFailure: () => void) {
  const canvas = document.createElement("canvas")
  const context = canvas.getContext("webgl2", { alpha: true, antialias: true, powerPreference: "low-power" })
  if (!context) return
  const renderer = new WebGLRenderer({ canvas, context, alpha: true })
  const camera = new OrthographicCamera(-1, 1, 1, -1, .1, 6)
  camera.position.z = 3
  const scene = new Scene()
  const uniforms = { t: { value: 0 }, energy: { value: 0 }, dotSize: { value: 2 } }
  const shader = { uniforms, vertexShader, fragmentShader }
  const surface = new Mesh(new SphereGeometry(1, 80, 52), new ShaderMaterial(shader))
  const lattice = new Points(new SphereGeometry(1, 96, 52), new ShaderMaterial({
    ...shader, defines: { LATTICE: 1 }, transparent: true, blending: AdditiveBlending, depthWrite: false,
  }))
  scene.add(surface, lattice)
  function resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const size = Math.max(1, Math.round(host.clientWidth * ratio))
    // Keep the glints separate on compact headers instead of whitening the whole sphere.
    const compact = host.clientWidth < 100
    const segments = compact ? 40 : 96
    if (lattice.geometry.parameters.widthSegments !== segments) {
      lattice.geometry.dispose()
      lattice.geometry = new SphereGeometry(1, segments, compact ? 22 : 52)
    }
    renderer.setSize(size, size, false)
    uniforms.dotSize.value = Math.max(1, size / 110)
  }

  let frame = 0
  let last = 0
  function draw(now: number) {
    frame = requestAnimationFrame(draw)
    if (now - last < 32) return
    const dt = Math.min((now - last) / 1000, .08)
    last = now
    const energy = host.dataset.motion === "sending" ? 1 : host.dataset.motion === "typing" ? .62 : 0
    uniforms.energy.value += (energy - uniforms.energy.value) * (1 - Math.exp(-dt * 4))
    uniforms.t.value += dt * (.78 + uniforms.energy.value * 1.65)
    const t = uniforms.t.value
    scene.rotation.set(.16 * Math.cos(t * .42), .3 * Math.sin(t * .3), -.5 + .18 * Math.sin(t * .6))
    try {
      renderer.render(scene, camera)
      if (!canvas.parentNode) host.appendChild(canvas)
    } catch {
      onFailure()
    }
  }
  const observer = new ResizeObserver(resize)
  observer.observe(host)
  resize()
  canvas.addEventListener("webglcontextlost", onFailure)
  return {
    setActive(active: boolean) {
      cancelAnimationFrame(frame)
      if (active) frame = requestAnimationFrame(draw)
    },
    dispose() {
      cancelAnimationFrame(frame)
      observer.disconnect()
      canvas.removeEventListener("webglcontextlost", onFailure)
      canvas.remove()
      for (const layer of [surface, lattice]) {
        layer.geometry.dispose()
        layer.material.dispose()
      }
      renderer.dispose()
      renderer.forceContextLoss()
    },
  }
}

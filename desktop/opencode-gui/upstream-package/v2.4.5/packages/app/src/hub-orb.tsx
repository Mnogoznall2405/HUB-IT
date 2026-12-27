import { onCleanup, onMount } from "solid-js"
import { observeReducedMotion, prefersReducedMotion } from "@opencode/ui/motion"

// Only the two display flags cross this boundary. The editor owns the draft.
export function HubOrb(props: { typing: boolean; busy: boolean }) {
  let host!: HTMLSpanElement
  onMount(() => {
    if (!window.WebGL2RenderingContext || !window.IntersectionObserver) return
    let visible = false
    let disposed = false
    let pending = false
    let orb: ReturnType<typeof import("./hub-orb-scene").createOrb> | undefined

    function sync() {
      if (disposed) return
      if (prefersReducedMotion()) {
        orb?.dispose()
        orb = undefined
        return
      }
      const active = visible && !document.hidden
      if (orb) orb.setActive(active)
      else if (active && !pending) {
        pending = true
        import("./hub-orb-scene").then(({ createOrb }) => {
          pending = false
          if (disposed || prefersReducedMotion()) return
          orb = createOrb(host, stop)
          if (orb) sync()
          else stop()
        }).catch(stop)
      }
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      sync()
    })
    function stop() {
      disposed = true
      observer.disconnect()
      document.removeEventListener("visibilitychange", sync)
      unsubscribe()
      orb?.dispose()
      orb = undefined
    }
    observer.observe(host)
    document.addEventListener("visibilitychange", sync)
    const unsubscribe = observeReducedMotion(sync)
    onCleanup(stop)
  })

  return (
    <span ref={host} aria-hidden="true" class="hub-orb"
      data-motion={props.busy ? "sending" : props.typing ? "typing" : "idle"}>
      <img src={`${import.meta.env.BASE_URL}hub-assistant.svg`} alt="" />
    </span>
  )
}

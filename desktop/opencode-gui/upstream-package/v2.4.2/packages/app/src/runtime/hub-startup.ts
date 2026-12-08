// HUB Assistant startup handoff between the trusted HUB host and the stock composer.
//
// The host paints its own lightweight startup surface while this frame boots and may collect a
// draft there. The frame reports two real milestones (`shell`: the first stock composer is mounted
// and painted; `composer`: the catalog is ready and sending is possible) and takes over the draft
// exactly once per handoff id, acknowledging only after the text is in the composer state.
//
// State lives on globalThis because lazy chunks can import the entry chunk back under a distinct
// URL; a module-level singleton could then exist twice.

export type HubStartupPhase = "booting" | "shell" | "composer"
type Apply = (text: string, focus: boolean) => void
type Channel = {
  phase: (phase: HubStartupPhase) => void
  composerReady: (apply: Apply) => void
}

const HANDOFF_ID = /^hnd_[0-9a-f]{32}$/
export const HUB_STARTUP_DRAFT_CHARS = 32 * 1024

const channel = () => (globalThis as { __HUB_STARTUP__?: Channel }).__HUB_STARTUP__

export const hubStartupPhase = (phase: "shell" | "composer") => channel()?.phase(phase)

export const hubStartupComposerReady = (apply: Apply) => channel()?.composerReady(apply)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))

export function parseHubStartupHandoff(value: unknown, token: string) {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.type !== "opencode.startupHandoff" ||
    value.token !== token ||
    !exactKeys(value, ["version", "type", "token", "handoffId", "text", "focus"]) ||
    typeof value.handoffId !== "string" ||
    !HANDOFF_ID.test(value.handoffId) ||
    typeof value.text !== "string" ||
    value.text.length > HUB_STARTUP_DRAFT_CHARS ||
    typeof value.focus !== "boolean"
  ) {
    return undefined
  }
  return { handoffId: value.handoffId, text: value.text, focus: value.focus }
}

export function installHubStartup(input: { token: string; parent: Window | undefined }) {
  const parent = input.parent
  if (!parent || channel()) return
  const post = (message: Record<string, unknown>) => {
    try {
      parent.postMessage({ version: 1, token: input.token, ...message }, "*")
    } catch {
      // A detached parent has nothing left to inform.
    }
  }
  const reported = new Set<HubStartupPhase>()
  const applied = new Set<string>()
  let apply: Apply | undefined
  let pending: { handoffId: string; text: string; focus: boolean } | undefined

  const phase = (value: HubStartupPhase) => {
    if (reported.has(value)) return
    reported.add(value)
    post({ type: "opencode.startup", phase: value })
  }

  const deliver = () => {
    if (!apply || !pending) return
    const handoff = pending
    pending = undefined
    if (!applied.has(handoff.handoffId)) {
      apply(handoff.text, handoff.focus)
      applied.add(handoff.handoffId)
    }
    post({ type: "opencode.startupHandoffApplied", handoffId: handoff.handoffId })
  }

  ;(globalThis as { __HUB_STARTUP__?: Channel }).__HUB_STARTUP__ = {
    phase,
    composerReady(next) {
      if (apply) return
      apply = next
      // Report the shell only once the composer frame has actually been painted.
      requestAnimationFrame(() => requestAnimationFrame(() => phase("shell")))
      deliver()
    },
  }

  window.addEventListener("message", (event) => {
    if (event.source !== parent) return
    const handoff = parseHubStartupHandoff(event.data, input.token)
    if (!handoff) return
    pending = handoff
    deliver()
  })

  // Same bounded retry as the bridge hello: the host listener may attach after this first post.
  const booting = () => post({ type: "opencode.startup", phase: "booting" })
  booting()
  setTimeout(booting, 250)
  setTimeout(booting, 900)
  reported.add("booting")
}

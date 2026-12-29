// The portal retains the draft until the active composer confirms insertion.
// This channel has no submit command and no access to the server.
type Editor = {
  visible: () => boolean
  insert: (text: string, focus: boolean) => Promise<boolean>
}
type Startup = {
  attach: (editor: Editor) => () => void
  ready: (editor: Editor) => void
  drafts: WeakMap<object, () => Promise<boolean>>
}

const scope = globalThis as typeof globalThis & { __HUB_STARTUP__?: Startup }
export const hubStartup = () => scope.__HUB_STARTUP__

// The sandboxed web editor stores drafts in memory. Its insert() still checks
// the prompt store identity and reads the text back before acknowledging it.
class MemoryDrafts extends WeakMap<object, () => Promise<boolean>> {
  override get(store: object) {
    return super.get(store) ?? (async () => true)
  }
}

export function installHubStartup(token: string, memoryOnly = false) {
  const parent = window.parent
  if (parent === window || !/^[0-9a-f]{32}$/.test(token) || hubStartup()) return
  const origin = location.ancestorOrigins?.[0] ?? (memoryOnly ? location.origin : undefined)
  if (!origin || origin === "null" || (memoryOnly && origin !== location.origin)) return
  const editors = new Set<Editor>()
  const accepted = new Set<string>()
  const active = () => {
    const visible = [...editors].filter((editor) => editor.visible())
    return visible.length === 1 ? visible[0] : undefined
  }
  let inserting = false
  let announced = false
  let sentReady = false
  const post = (body: object) => parent.postMessage({ version: 1, token, ...body }, origin)
  const phase = (value: string) => post({ type: "opencode.startup", phase: value })

  const receive = async (event: MessageEvent) => {
    if (event.source !== parent || event.origin !== origin) return
    const m = event.data
    if (!m || typeof m !== "object" || Array.isArray(m) || Object.keys(m).length !== 6 ||
        m.version !== 1 || m.token !== token || m.type !== "opencode.startupHandoff" ||
        typeof m.handoffId !== "string" || !/^hnd_[a-f0-9]{32}$/.test(m.handoffId) ||
        typeof m.text !== "string" || m.text.length > 128 * 1024 + 1 || typeof m.focus !== "boolean") return
    const acknowledge = () => post({ type: "opencode.startupHandoffApplied", handoffId: m.handoffId })
    if (accepted.has(m.handoffId)) return acknowledge()
    if (inserting || !announced) return
    // Resolve the visible editor for this request only. Never follow a tab
    // switch while awaiting the draft save, or replay a delivery on another tab.
    const editor = active()
    if (!m.text) {
      accepted.add(m.handoffId)
      acknowledge()
      if (m.focus && editor) await editor.insert("", true).catch(() => false)
      return
    }
    if (!editor) return
    inserting = true
    try {
      // Notify the portal of input in the sandboxed shared editor before draft insertion.
      if (memoryOnly) window.dispatchEvent(new Event("input"))
      if (!await editor.insert(m.text, m.focus)) return
      accepted.add(m.handoffId)
      acknowledge()
    } catch {
      // The portal retains the original when the editor cannot confirm the save.
    } finally {
      inserting = false
    }
  }
  window.addEventListener("message", receive)

  const ready = new WeakSet<Editor>()
  const notifyReady = () => {
    if (!announced || sentReady) return
    const editor = active()
    if (!editor || !ready.has(editor)) return
    sentReady = true
    phase("composer")
  }
  scope.__HUB_STARTUP__ = {
    drafts: memoryOnly ? new MemoryDrafts() : new WeakMap(),
    ready(editor) {
      ready.add(editor)
      notifyReady()
    },
    attach(editor) {
      editors.add(editor)
      if (announced) return () => { editors.delete(editor) }
      let settled = false
      let frame = 0
      let timer = 0
      const deadline = performance.now() + 2500
      const stop = () => {
        cancelAnimationFrame(frame)
        window.clearTimeout(timer)
      }
      const show = () => {
        stop()
        if (announced) return
        if (!editor.visible()) {
          if (performance.now() < deadline) timer = window.setTimeout(show, 50)
          return
        }
        // A first paint can precede the editor swap when restoring an existing chat.
        if (!settled) {
          settled = true
          timer = window.setTimeout(show, 35)
          return
        }
        announced = true
        phase("shell")
        notifyReady()
      }
      // WebView2 throttles animation frames while the portal covers the iframe.
      frame = requestAnimationFrame(show)
      timer = window.setTimeout(show, 50)
      return () => {
        stop()
        editors.delete(editor)
      }
    },
  }
  phase("booting")
  setTimeout(() => { if (!announced) phase("booting") }, 250)
}

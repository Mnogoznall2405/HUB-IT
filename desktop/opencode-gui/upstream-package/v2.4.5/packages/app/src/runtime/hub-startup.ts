// The portal owns the startup text until the original editor confirms insertion.
// This one-shot channel carries no submit command and no access to the server.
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

export function installHubStartup(token: string) {
  const parent = window.parent
  if (parent === window || !/^[0-9a-f]{32}$/.test(token) || hubStartup()) return
  const origin = location.ancestorOrigins?.[0]
  if (!origin || origin === "null") return
  let target: Editor | undefined
  let accepted: string | undefined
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
    if (accepted === undefined) {
      if (inserting || !announced) return
      // An empty startup field has no content to lose or redirect. A renderer
      // refresh during tab restore must not hold the cover until the ACK timeout.
      if (!m.text) {
        accepted = m.handoffId
        post({ type: "opencode.startupHandoffApplied", handoffId: accepted })
        if (m.focus && target?.visible()) await target.insert("", true).catch(() => false)
        return
      }
      if (!target?.visible()) return
      const editor = target
      inserting = true
      try {
        if (!await editor.insert(m.text, m.focus) || editor !== target || !editor.visible()) return
        accepted = m.handoffId
      } catch {
        // Leave the original in the portal if storage failed or this frame was replaced.
        return
      }
    }
    if (accepted === m.handoffId) post({ type: "opencode.startupHandoffApplied", handoffId: accepted })
  }
  window.addEventListener("message", receive)

  // A late reply must never be redirected to a different tab or editor.
  let readyEditor: Editor | undefined
  const notifyReady = () => {
    if (!announced || !target || target !== readyEditor || sentReady || !target.visible()) return
    sentReady = true
    phase("composer")
  }
  scope.__HUB_STARTUP__ = {
    drafts: new WeakMap(),
    ready(editor) {
      if (target && target !== editor) return
      readyEditor = editor
      notifyReady()
    },
    attach(editor) {
      if (announced) return () => {}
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
        target = editor
        announced = true
        phase("shell")
        notifyReady()
      }
      // WebView2 throttles animation frames while the portal covers the iframe.
      frame = requestAnimationFrame(show)
      timer = window.setTimeout(show, 50)
      return () => {
        stop()
        if (target === editor) target = undefined
        if (readyEditor === editor) readyEditor = undefined
      }
    },
  }
  phase("booting")
  setTimeout(() => { if (!announced) phase("booting") }, 250)
}

import { createMemo, createSignal, For, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { useComposerState } from "@/composer/persistence"
import type { SessionModel } from "@/session/model"
import type { SessionComposerController } from "@/session/composer/controller"
import { nextSteps, type Grants, type Step } from "./hub-next-steps"

const [grants, setGrants] = createSignal<Grants>(new Set())

// Presentation hints from the authenticated portal only. These flags cannot
// grant a tool, submit a message or approve an action.
export function installNextSteps(token: string) {
  const origin = location.ancestorOrigins?.[0]
  if (origin === "null" || window.parent === window || !/^[a-f0-9]{32}$/.test(token)) return
  window.addEventListener("message", event => {
    if (event.source !== window.parent || event.origin === "null" || (origin && event.origin !== origin)) return
    const m = event.data
    if (m?.type !== "opencode.suggestions" || m.version !== 1 || m.token !== token) return
    setGrants(new Set<string>(Array.isArray(m.flags) && m.flags.length <= 32 && m.flags.every((v: unknown) => typeof v === "string") ? m.flags : []))
  })
}

export function HubNextSteps(props: { session: SessionModel; model: SessionComposerController }) {
  const prompt = useComposerState()
  const dialog = useDialog()
  const [dismissed, dismiss] = createSignal("")
  const turn = () => props.session.identity.sessionID() + ":" + props.session.history.messages().at(-1)?.id
  const allowed = () => {
    const m = props.model
    const session = props.session
    return grants().has("active") && !session.data.working() && !session.data.isChild() &&
      !session.data.revertMessageID() && session.data.info()?.id === session.identity.sessionID() &&
      !dialog.active && m.region.showComposer() && !m.queue.count() && !m.queue.editing() && !m.queue.undoing() &&
      prompt.ready() && prompt.capture().mode.current() === "normal" && !prompt.context.items().length &&
      prompt.current().every(p => p.type === "text" && !p.content) && dismissed() !== turn()
  }
  const options = createMemo(() => allowed() ? nextSteps(props.session.history.messages(), grants()) : [])
  function select(e: MouseEvent, step?: Step) {
    if (!e.isTrusted || document.visibilityState !== "visible" || !allowed() || (step && !options().includes(step))) return
    dismiss(turn())
    if (step) {
      const content = step[1]
      prompt.set([{ type: "text", content, start: 0, end: content.length }], content.length)
      props.model.composer.restoreFocus(content.length)
    }
  }
  return <Show when={options().length}>
    <div data-hub-steps role="group" aria-label="Что дальше">
      <div data-hub-options>
        <For each={options()}>{step =>
          <Button variant="outline" icon={step[2]} title={step[1]} onClick={(e: MouseEvent) => select(e, step)}>{step[0]}</Button>
        }</For>
      </div>
      <Button variant="ghost-muted" icon="close" aria-label="Скрыть подсказки" onClick={(e: MouseEvent) => select(e)} />
    </div>
  </Show>
}

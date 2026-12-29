// @refresh reload

import { createHubPlatformStorage, hubCanonicalStorageReady, isHubCanonicalOrigin, readHubUserKey } from "./hub-storage"
import "@/runtime/polyfills"
import { Title } from "@solidjs/meta"
import { useLocation } from "@solidjs/router"
import { createEffect, onCleanup, startTransition } from "solid-js"
import { render } from "solid-js/web"
import { AppBaseProviders, AppInterface } from "@/app"
import { loadInitialLocale } from "@/runtime/i18n/language"
import { KeyboardInsets } from "@/runtime/platform/keyboard"
import { PlatformProvider, type Platform } from "@/runtime/platform/platform"
import en from "@/runtime/i18n/en"
import zh from "@/runtime/i18n/zh"
import { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { useTabs } from "@/shell/tabs/tabs"
import pkg from "../package.json"
import { createBrowserDraftStore } from "@/runtime/persistence/drafts"
import { installNextSteps } from "./hub-next-step-bar"
import { installHubStartup } from "@/runtime/hub-startup"
import "@/runtime/hub-shared-startup"
import { createHubBridgeFetch, HUB_SERVER_URL } from "./hub-bridge"

// HUB Assistant employee lockdown. Upstream patch 0006 gates model/provider selection, shell mode, dangerous
// settings pages and the server picker on this flag. ES module imports above are hoisted, but every upstream
// consumer reads the flag lazily inside components, commands and machine transitions — never at module-eval
// time — so this assignment still precedes every read.
;(globalThis as { __HUB_ASSISTANT_EMPLOYEE__?: boolean }).__HUB_ASSISTANT_EMPLOYEE__ = true
document.documentElement.dataset.hubAssistant = "employee"

const getLocale = () => {
  if (typeof navigator === "undefined") return "en" as const
  const languages = navigator.languages?.length ? navigator.languages : [navigator.language]

  for (const language of languages) {
    if (!language) continue
    if (language.toLowerCase().startsWith("zh")) return "zh" as const
  }

  return "en" as const
}

const getRootNotFoundError = () => {
  const key = "error.dev.rootNotFound" as const
  const locale = getLocale()

  return locale === "zh" ? (zh[key] ?? en[key]) : en[key]
}

const root = document.getElementById("root")

if (!(root instanceof HTMLElement) && import.meta.env.DEV) {
  throw new Error(getRootNotFoundError())
}

const hubQuery = new URLSearchParams(window.location.search)
const hubBridgeToken = hubQuery.get("hubBridgeToken") ?? ""
const hubUserKey = readHubUserKey(window.location.search)
const canonicalOrigin = isHubCanonicalOrigin(window.origin)
// The shared server-runtime GUI is served same-origin by the HUB web server but sandboxed
// without allow-same-origin, which makes its origin opaque ("null"). The canonical desktop
// frame is never opaque, so this pair distinguishes the two embedded surfaces exactly.
const shared = window.origin === "null" && hubQuery.get("hubShared") === "1"

// Display hint only: confirmations and their contents remain owned by the HUB host.
function reportSession(sessionId: string | null) {
  if ((!canonicalOrigin && !shared) || !hubUserKey || window.parent === window || !/^[a-f0-9]{32}$/.test(hubBridgeToken)) return
  window.parent.postMessage({ version: 1, type: "opencode.activeSession", token: hubBridgeToken, sessionId }, "*")
}

// One runtime, one history: a shared window that still shows the untouched boot surface
// joins the latest live root session instead of presenting an empty draft. The restore is
// strictly one-way-latched — the first user keystroke, click, deliberate tab selection or
// staged attachment ends it forever, and it never navigates away from anything the user
// or a peer action already chose. Normal message SSE keeps joined sessions live afterwards;
// no prompt content is ever mirrored or replayed through this path.
type SessionLike = {
  id?: unknown
  parentID?: string | null
  time?: { archived?: unknown } | null
}

// Primary live root sessions only: a valid string id, no parent, not archived.
function isLiveRootSession(value: unknown): value is { id: string } {
  if (!value || typeof value !== "object") return false
  const session = value as SessionLike
  if (typeof session.id !== "string" || !/^ses_[A-Za-z0-9]{26}$/.test(session.id)) return false
  if (session.parentID) return false
  if (session.time && session.time.archived) return false
  return true
}

function SharedSessionRestore() {
  const location = useLocation()
  const global = useGlobal()
  const tabs = useTabs()

  let disposed = false
  let gestured = false
  let navigated = false
  const markGesture = () => {
    gestured = true
  }
  const gestureEvents = ["keydown", "pointerdown", "paste", "drop", "dragenter", "input"] as const
  for (const name of gestureEvents) window.addEventListener(name, markGesture, { capture: true })
  onCleanup(() => {
    disposed = true
    for (const name of gestureEvents) window.removeEventListener(name, markGesture, { capture: true })
  })

  const untouched = () => {
    if (disposed || gestured || navigated) return false
    const path = location.pathname
    return path === "/" || path === "/new-session"
  }

  const joinSession = (server: ServerConnection.Key, session: { id: string }) => {
    if (!untouched()) return
    navigated = true
    void startTransition(() => {
      if (disposed || gestured) return
      tabs.select(tabs.addSessionTab({ server, sessionId: session.id }))
    })
  }

  const contextFor = () => {
    const conn = global.servers.list()[0]
    if (!conn) return undefined
    const server = ServerConnection.key(conn)
    const ctx = global.serverCtx(server)
    if (!ctx || ctx.sdk.connection.status() !== "connected") return undefined
    return { server, ctx }
  }

  // First connected restore: the newest valid non-archived root session wins; a window
  // that has nothing to restore simply keeps its draft.
  let attempted = false
  createEffect(() => {
    if (attempted || !tabs.restoreReady()) return
    const found = contextFor()
    if (!found) return
    attempted = true
    const { server, ctx } = found
    void ctx.sdk.api.session
      .list({ limit: 8, order: "desc", parentID: null })
      .then((page) => {
        if (disposed || !untouched()) return
        const sessions = page?.data
        if (!Array.isArray(sessions)) return
        const session = sessions.find((item) => isLiveRootSession(item))
        if (!session) return
        ctx.data.session.remember(session)
        joinSession(server, session)
      })
      .catch(() => undefined)
  })

  // A peer window can start the first (or a newer) conversation after this window booted:
  // while the initial draft is still untouched, an enqueued peer prompt joins that session.
  createEffect(() => {
    const found = contextFor()
    if (!found) return
    const { server, ctx } = found
    const stop = ctx.sdk.event.on("session.inbox.enqueued", (event) => {
      if (!untouched()) return
      const sessionID = event?.data?.sessionID
      if (typeof sessionID !== "string" || !/^ses_[A-Za-z0-9]{26}$/.test(sessionID)) return
      void ctx.sdk.api.session
        .get({ sessionID })
        .then((session) => {
          if (disposed || !untouched()) return
          // The stock queries contract (home/sessions/queries.ts lookupHomeSession) uses the
          // direct session object here — never result.data — so the exact id round-trip must
          // be verified explicitly; anything child or archived is not a join target.
          if (!isLiveRootSession(session) || session.id !== sessionID) return
          ctx.data.session.remember(session)
          joinSession(server, session)
        })
        .catch(() => undefined)
    })
    onCleanup(stop)
  })

  return null
}

function HubSessionRoute() {
  const location = useLocation()
  createEffect(() => {
    const match = /^\/server\/[^/]+\/session\/(ses_[A-Za-z0-9]{26})\/?$/.exec(location.pathname)
    reportSession(match?.[1] ?? null)
  })
  if (!shared) return null
  return <SharedSessionRestore />
}

// Mark a scoped frame before its handshake, even while routing is still loading.
if (root instanceof HTMLElement && root.dataset.opencodeMounted === undefined) reportSession(null)

const bridgeFetch = createHubBridgeFetch({ token: hubBridgeToken })

if (canonicalOrigin && hubUserKey) {
  const host = globalThis as { __HUB_SAVED_DOCUMENT__?: (
    file: { sessionId: string; messageId: string; toolId: string },
    action: "open" | "reveal" | "save",
  ) => Promise<{ ok: boolean; path?: string }> }
  host.__HUB_SAVED_DOCUMENT__ = async ({ sessionId, messageId, toolId }, action) => {
    if (!/^ses_[a-zA-Z0-9]{26}$/.test(sessionId)) return { ok: false }
    const response = await bridgeFetch(new URL(`/api/session/${sessionId}/hub-document`, HUB_SERVER_URL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId, toolId, action }),
    })
    if (action === "save" && response.status === 200) {
      try {
        const body: unknown = await response.json()
        const path = body !== null && typeof body === "object" && typeof (body as { path?: unknown }).path === "string"
          ? (body as { path: string }).path
          : undefined
        return { ok: true, ...(path === undefined ? {} : { path }) }
      } catch {
        return { ok: true }
      }
    }
    return { ok: response.status === 204 }
  }
}

if (canonicalOrigin && !hubCanonicalStorageReady()) {
  // Fail closed rather than letting direct stock localStorage writes fall through to the origin-shared
  // WebView2 profile. Chromium normally allows the storage object replacement used by hub-storage.ts.
  throw new Error("HUB OpenCode isolated client storage is unavailable")
}

// The desktop editor confirms persistence through its scoped draft store.
if (canonicalOrigin && hubUserKey) installHubStartup(hubBridgeToken)
if ((canonicalOrigin || shared) && hubUserKey) installNextSteps(hubBridgeToken)

const platform: Platform = {
  platform: "web",
  draftStore: canonicalOrigin && hubUserKey ? createBrowserDraftStore(`opencode-drafts-${hubUserKey}`) : undefined,
  storage: canonicalOrigin ? createHubPlatformStorage(hubUserKey) : undefined,
  version: import.meta.env.VITE_OPENCODE_VERSION ?? pkg.version,
  fetch: bridgeFetch,
  openExternal(value) {
    if (!URL.canParse(value)) return
    const url = new URL(value)

    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:") return
    window.open(url.href, "_blank", "noopener,noreferrer")
  },
  restart: async () => window.location.reload(),
  notify: async () => undefined,
}

const server: ServerConnection.Http = {
  type: "http",
  authToken: false,
  displayName: "HUB local runtime bridge",
  http: {
    url: HUB_SERVER_URL,
  },
}

if (root instanceof HTMLElement && root.dataset.opencodeMounted === undefined) {
  // Lazy chunks can import the entry chunk back under a distinct URL, so claim the root before async startup.
  root.dataset.opencodeMounted = ""
  void loadInitialLocale().then((locale) => {
    render(
      () => (
        <PlatformProvider value={platform}>
          <AppBaseProviders locale={locale}>
            <Title>HUB Assistant</Title>
            <AppInterface canonicalLocalServer={ServerConnection.key(server)} servers={[server]}>
              <HubSessionRoute />
              <KeyboardInsets />
            </AppInterface>
          </AppBaseProviders>
        </PlatformProvider>
      ),
      root,
    )
  })
}

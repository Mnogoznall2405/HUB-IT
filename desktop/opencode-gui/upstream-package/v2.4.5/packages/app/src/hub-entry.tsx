// @refresh reload

import { createHubPlatformStorage, hubCanonicalStorageReady, isHubCanonicalOrigin, readHubUserKey } from "./hub-storage"
import "@/runtime/polyfills"
import { Title } from "@solidjs/meta"
import { useLocation } from "@solidjs/router"
import { createEffect } from "solid-js"
import { render } from "solid-js/web"
import { AppBaseProviders, AppInterface } from "@/app"
import { loadInitialLocale } from "@/runtime/i18n/language"
import { KeyboardInsets } from "@/runtime/platform/keyboard"
import { PlatformProvider, type Platform } from "@/runtime/platform/platform"
import en from "@/runtime/i18n/en"
import zh from "@/runtime/i18n/zh"
import { ServerConnection } from "@/runtime/server/registry"
import pkg from "../package.json"
import { createBrowserDraftStore } from "@/runtime/persistence/drafts"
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

// Display hint only: confirmations and their contents remain owned by the HUB host.
function reportSession(sessionId: string | null) {
  if (!canonicalOrigin || !hubUserKey || window.parent === window || !/^[a-f0-9]{32}$/.test(hubBridgeToken)) return
  window.parent.postMessage({ version: 1, type: "opencode.activeSession", token: hubBridgeToken, sessionId }, "*")
}

function HubSessionRoute() {
  const location = useLocation()
  createEffect(() => {
    const match = /^\/server\/[^/]+\/session\/(ses_[A-Za-z0-9]{26})\/?$/.exec(location.pathname)
    reportSession(match?.[1] ?? null)
  })
  return null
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

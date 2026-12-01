// @refresh reload

import { hubMemoryStorage } from "./hub-storage"
import "@/runtime/polyfills"
import { render } from "solid-js/web"
import { AppBaseProviders, AppInterface } from "@/app"
import { loadInitialLocale } from "@/runtime/i18n/language"
import { KeyboardInsets } from "@/runtime/platform/keyboard"
import { PlatformProvider, type Platform } from "@/runtime/platform/platform"
import en from "@/runtime/i18n/en"
import zh from "@/runtime/i18n/zh"
import { ServerConnection } from "@/runtime/server/registry"
import pkg from "../package.json"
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

const platform: Platform = {
  platform: "web",
  version: import.meta.env.VITE_OPENCODE_VERSION ?? pkg.version,
  fetch: createHubBridgeFetch({ token: hubBridgeToken }),
  storage: () => hubMemoryStorage,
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
            <AppInterface canonicalLocalServer={ServerConnection.key(server)} servers={[server]}>
              <KeyboardInsets />
            </AppInterface>
          </AppBaseProviders>
        </PlatformProvider>
      ),
      root,
    )
  })
}

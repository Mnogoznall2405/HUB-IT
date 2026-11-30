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
import { createHubMockFetch } from "./hub-mock"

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

const platform: Platform = {
  platform: "web",
  version: import.meta.env.VITE_OPENCODE_VERSION ?? pkg.version,
  fetch: createHubMockFetch(),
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
  displayName: "HUB mock server",
  http: {
    url: "https://hub-opencode.local/",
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

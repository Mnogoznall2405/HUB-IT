// @refresh reload

import "@/runtime/polyfills"
import { render } from "solid-js/web"
import { AppBaseProviders, AppInterface } from "@/app"
import { loadInitialLocale } from "@/runtime/i18n/language"
import { PlatformProvider } from "@/runtime/platform/platform"
import { createWebPlatform } from "@/runtime/platform/web"
import { KeyboardInsets } from "@/runtime/platform/keyboard"
import { authFromToken } from "@/runtime/server/api"
import { ServerConnection } from "@/runtime/server/registry"
import pkg from "../package.json"

;(globalThis as { __HUB_ASSISTANT_EMPLOYEE__?: boolean }).__HUB_ASSISTANT_EMPLOYEE__ = true
document.documentElement.dataset.hubAssistant = "employee"

const root = document.getElementById("root")
const params = new URLSearchParams(window.location.search)
const web = createWebPlatform(import.meta.env.VITE_OPENCODE_VERSION ?? pkg.version)
const serverUrl = params.get("hubServer") ?? web.currentServerUrl ?? window.location.origin

if (root instanceof HTMLElement && root.dataset.opencodeMounted === undefined) {
  root.dataset.opencodeMounted = ""
  void loadInitialLocale().then((locale) => {
    const auth = authFromToken(params.get("auth_token"))
    const server: ServerConnection.Http = {
      type: "http",
      authToken: !!auth,
      displayName: "HUB Assistant",
      http: { url: serverUrl, ...auth },
    }

    render(
      () => (
        <PlatformProvider value={web.platform}>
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

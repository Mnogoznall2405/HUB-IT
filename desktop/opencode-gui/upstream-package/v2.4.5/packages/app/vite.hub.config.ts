import { defineConfig, type Plugin } from "vite"
import desktopPlugin, { channel } from "./vite.js"
import { icons } from "./vite.icons"

// A base without its trailing slash reaches import.meta.env.BASE_URL and %BASE_URL% unchanged and glues paths onto it.
const basePath: Plugin = {
  name: "opencode-hub:base-path",
  config(config) {
    if (config.base?.startsWith("/") && !config.base.endsWith("/")) return { base: `${config.base}/` }
  },
}

export default defineConfig({
  // SAFETY: upstream types plugins against the different Vite versions their packages depend on, matching vite.config.ts.
  plugins: [basePath, desktopPlugin, icons(channel)] as any,
  server: {
    host: "127.0.0.1",
    allowedHosts: true,
    port: 4445,
  },
  build: {
    assetsDir: "_assets",
    target: "esnext",
    sourcemap: false,
    rolldownOptions: { input: ["hub.html"] },
  },
})

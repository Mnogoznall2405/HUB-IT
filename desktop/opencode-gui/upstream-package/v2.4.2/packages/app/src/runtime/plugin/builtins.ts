import type { Entry } from "@opencode/plugin/gui/host"

// HUB corporate embedding runs with no GUI plugins in the initial prototype. Plugin installation,
// terminal, browser, file-system, SSH/WSL, pairing, updater and other coding/desktop capabilities are
// disabled by policy rather than merely hidden. Document/corporate capabilities will be reintroduced
// later as separately reviewed HUB-owned contributions.
export const builtins: readonly Entry[] = []

/** Dispatched in development with the re-evaluated built-in list after a plugin's files change. */
export const BUILTINS_UPDATED = "opencode:gui-plugins-updated"

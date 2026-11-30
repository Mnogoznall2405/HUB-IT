type MemoryStorage = Storage & {
  readonly backing: Map<string, string>
}

export function createMemoryStorage(): MemoryStorage {
  const backing = new Map<string, string>()

  return {
    backing,
    get length() {
      return backing.size
    },
    clear() {
      backing.clear()
    },
    getItem(key: string) {
      const normalized = String(key)
      return backing.has(normalized) ? backing.get(normalized)! : null
    },
    key(index: number) {
      return Array.from(backing.keys())[index] ?? null
    },
    removeItem(key: string) {
      backing.delete(String(key))
    },
    setItem(key: string, value: string) {
      backing.set(String(key), String(value))
    },
  }
}

export function installMemoryLocalStorage(storage: Storage) {
  const probe = "__hub_opencode_storage_probe__"

  try {
    globalThis.localStorage.setItem(probe, "1")
    globalThis.localStorage.removeItem(probe)
    return false
  } catch {
    try {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: storage,
      })
      return true
    } catch (error) {
      console.warn("HUB OpenCode mock: unable to replace unavailable localStorage", error)
      return false
    }
  }
}

export const hubMemoryStorage = createMemoryStorage()

// This module is imported before the upstream application modules by hub-entry.tsx. Installing the fallback here
// is therefore earlier than any upstream persisted-store initialization.
installMemoryLocalStorage(hubMemoryStorage)

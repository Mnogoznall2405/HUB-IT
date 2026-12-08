type MemoryStorage = Storage & {
  readonly backing: Map<string, string>
}

const HUB_CANONICAL_ORIGIN = "https://hub-opencode.local"
const HUB_USER_KEY_PATTERN = /^u[1-9][0-9]{0,18}$/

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

/**
 * Strict shape of the user persistence scope emitted by the React host. The scope is kept as a
 * string because it is only a storage namespace. The first digit cannot be zero, so `u07` and `u0`
 * can never become aliases for a real user scope, and the numeric value must be a positive safe integer.
 */
export function parseHubUserKey(value: string | null | undefined): string | undefined {
  if (typeof value !== "string" || !HUB_USER_KEY_PATTERN.test(value)) return undefined
  // The scope is a serialization of the React host's positive safe-integer user id, not an arbitrary
  // numeric-looking namespace. Rejecting unsafe integers here prevents crafted query values such as
  // u9007199254740993 from receiving a persistent scope that no HUB user id can legitimately produce.
  const hubUserId = Number(value.slice(1))
  if (!Number.isSafeInteger(hubUserId) || hubUserId <= 0) return undefined
  return value
}

export function readHubUserKey(search: string | null | undefined): string | undefined {
  if (typeof search !== "string") return undefined
  try {
    return parseHubUserKey(new URLSearchParams(search).get("hubUserKey"))
  } catch {
    return undefined
  }
}

export function isHubCanonicalOrigin(origin: string | null | undefined) {
  return origin === HUB_CANONICAL_ORIGIN
}

function prefixedStorage(prefix: string, backing: Storage): Storage {
  const item = (key: string) => `${prefix}${String(key)}`
  const keys = () => {
    const result: string[] = []
    const length = backing.length
    for (let index = 0; index < length; index += 1) {
      const key = backing.key(index)
      if (key?.startsWith(prefix)) result.push(key.slice(prefix.length))
    }
    return result
  }

  return {
    get length() {
      return keys().length
    },
    clear() {
      keys().forEach((key) => backing.removeItem(item(key)))
    },
    getItem(key: string) {
      return backing.getItem(item(key))
    },
    key(index: number) {
      return keys()[index] ?? null
    },
    removeItem(key: string) {
      backing.removeItem(item(key))
    },
    setItem(key: string, value: string) {
      backing.setItem(item(key), String(value))
    },
  }
}

function createScopedStorageFactory(scope: string, backing: Storage) {
  const storages = new Map<string, Storage>()

  return (name?: string): Storage => {
    const storageName = name ?? "default"
    const existing = storages.get(storageName)
    if (existing) return existing

    const storage = prefixedStorage(`${scope}.${storageName}:`, backing)
    storages.set(storageName, storage)
    return storage
  }
}

/** Memory namespaces stay independent even when the user scope is absent or malformed. */
export function createHubMemoryStorageFactory() {
  const storages = new Map<string, MemoryStorage>()

  return (name?: string): MemoryStorage => {
    const storageName = name ?? "default"
    const existing = storages.get(storageName)
    if (existing) return existing

    const storage = createMemoryStorage()
    storages.set(storageName, storage)
    return storage
  }
}

function installLocalStorage(storage: Storage) {
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: storage,
    })
    return true
  } catch (error) {
    console.warn("HUB OpenCode: unable to replace unavailable localStorage", error)
    return false
  }
}

export function installMemoryLocalStorage(storage: Storage) {
  const probe = "__hub_opencode_storage_probe__"

  try {
    globalThis.localStorage.setItem(probe, "1")
    globalThis.localStorage.removeItem(probe)
    return false
  } catch {
    return installLocalStorage(storage)
  }
}

function probeScopedStorage(storage: Storage) {
  const probe = "__hub_opencode_scoped_storage_probe__"

  try {
    storage.setItem(probe, "1")
    const available = storage.getItem(probe) === "1"
    storage.removeItem(probe)
    return available
  } catch {
    return false
  }
}

type HubStoragePreloadState = {
  version?: number
  canonical?: boolean
  userKey?: string
  backing?: Storage
  installed?: boolean
}

const storagePreload = (() => {
  try {
    return (globalThis as { __HUB_OPENCODE_STORAGE_PRELOAD__?: HubStoragePreloadState })
      .__HUB_OPENCODE_STORAGE_PRELOAD__
  } catch {
    return undefined
  }
})()

const canonicalStoragePreload = storagePreload?.version === 1 && storagePreload.canonical === true

const initialLocalStorage = (() => {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
})()

const canonicalEmbed = (() => {
  try {
    if (canonicalStoragePreload) {
      return { canonical: true, userKey: parseHubUserKey(storagePreload?.userKey) }
    }
    if (typeof window === "undefined" || !isHubCanonicalOrigin(window.origin)) {
      return { canonical: false, userKey: undefined as string | undefined }
    }
    return { canonical: true, userKey: readHubUserKey(window.location.search) }
  } catch {
    return { canonical: false, userKey: undefined as string | undefined }
  }
})()

let canonicalStorageBacking: Storage | undefined
let canonicalIsolationReady = true

export const hubMemoryStorage = createMemoryStorage()

if (canonicalEmbed.canonical) {
  if (canonicalStoragePreload) {
    // The classic preload has already replaced localStorage before any split upstream chunk evaluated.
    // Keep only the raw backing for the platform-storage factory; never wrap the already scoped facade again.
    canonicalStorageBacking = storagePreload?.backing
    canonicalIsolationReady = storagePreload?.installed === true
  } else {
    let isolated: Storage | undefined

    if (canonicalEmbed.userKey && initialLocalStorage) {
      const scoped = prefixedStorage(`${canonicalEmbed.userKey}.`, initialLocalStorage)
      if (probeScopedStorage(scoped)) {
        isolated = scoped
        canonicalStorageBacking = initialLocalStorage
      }
    }

    // Invalid or missing identity must never fall through to the origin-shared stock localStorage.
    // The memory object still preserves the synchronous Storage API for this one renderer lifetime.
    isolated ??= createMemoryStorage()
    canonicalIsolationReady = installLocalStorage(isolated)
  }
} else {
  // This module is imported before the upstream application modules by hub-entry.tsx. Installing the fallback here
  // is therefore earlier than any upstream persisted-store initialization. Outside the canonical WebView2 origin the
  // historical opaque-origin behavior is unchanged: replace localStorage only when the browser makes it unavailable.
  installMemoryLocalStorage(hubMemoryStorage)
}

/** False only when the canonical embed could not even install its isolated in-memory storage. */
export function hubCanonicalStorageReady() {
  return !canonicalEmbed.canonical || canonicalIsolationReady
}

/**
 * Platform storage factory for the canonical embed. Valid identity uses the real canonical
 * localStorage backing with `<scope>.<storageName/default>:<key>` keys. Invalid identity is
 * intentionally memory-only and split per storage name, never a silent shared-origin fallback.
 */
export function createHubPlatformStorage(scope: string | undefined) {
  const validScope = parseHubUserKey(scope)
  if (validScope && canonicalStorageBacking) return createScopedStorageFactory(validScope, canonicalStorageBacking)
  return createHubMemoryStorageFactory()
}

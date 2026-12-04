;(function () {
  // Canonical WebView2 persistence must be scoped before any module-split upstream chunk evaluates.
  // This classic script runs before the module entry; hub-storage.ts consumes the state published
  // here and keeps the same strict key contract for dev/fallback paths where the preload is absent.
  var canonicalOrigin = "https://hub-opencode.local"
  var userKeyPattern = /^u[1-9][0-9]{0,18}$/
  var globalKey = "__HUB_OPENCODE_STORAGE_PRELOAD__"

  try {
    var existing = globalThis[globalKey]
    if (existing && existing.version === 1) return
  } catch {}

  function parseUserKey(value) {
    if (typeof value !== "string" || !userKeyPattern.test(value)) return undefined
    var hubUserId = Number(value.slice(1))
    if (!Number.isSafeInteger(hubUserId) || hubUserId <= 0) return undefined
    return value
  }

  function createMemoryStorage() {
    var backing = new Map()

    return {
      backing: backing,
      get length() {
        return backing.size
      },
      clear: function () {
        backing.clear()
      },
      getItem: function (key) {
        var normalized = String(key)
        return backing.has(normalized) ? backing.get(normalized) : null
      },
      key: function (index) {
        return Array.from(backing.keys())[index] || null
      },
      removeItem: function (key) {
        backing.delete(String(key))
      },
      setItem: function (key, value) {
        backing.set(String(key), String(value))
      },
    }
  }

  function prefixedStorage(prefix, backing) {
    var item = function (key) {
      return prefix + String(key)
    }
    var keys = function () {
      var result = []
      var length = backing.length
      for (var index = 0; index < length; index += 1) {
        var key = backing.key(index)
        if (key && key.indexOf(prefix) === 0) result.push(key.slice(prefix.length))
      }
      return result
    }

    return {
      get length() {
        return keys().length
      },
      clear: function () {
        keys().forEach(function (key) {
          backing.removeItem(item(key))
        })
      },
      getItem: function (key) {
        return backing.getItem(item(key))
      },
      key: function (index) {
        return keys()[index] || null
      },
      removeItem: function (key) {
        backing.removeItem(item(key))
      },
      setItem: function (key, value) {
        backing.setItem(item(key), String(value))
      },
    }
  }

  function probeScopedStorage(storage) {
    var probe = "__hub_opencode_scoped_storage_probe__"

    try {
      storage.setItem(probe, "1")
      var available = storage.getItem(probe) === "1"
      storage.removeItem(probe)
      return available
    } catch {
      return false
    }
  }

  function installLocalStorage(storage) {
    try {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: storage,
      })
      return true
    } catch (error) {
      console.warn("HUB OpenCode: unable to replace canonical localStorage", error)
      return false
    }
  }

  var state = {
    version: 1,
    canonical: false,
    userKey: undefined,
    backing: undefined,
    installed: true,
  }

  try {
    if (window.origin !== canonicalOrigin) {
      globalThis[globalKey] = state
      return
    }
    state.canonical = true
    state.userKey = parseUserKey(new URLSearchParams(window.location.search).get("hubUserKey"))
  } catch {
    globalThis[globalKey] = state
    return
  }

  var backing
  try {
    backing = globalThis.localStorage
  } catch {}

  var isolated
  if (state.userKey && backing) {
    var scoped = prefixedStorage(state.userKey + ".", backing)
    if (probeScopedStorage(scoped)) {
      isolated = scoped
      state.backing = backing
    }
  }

  // Invalid or missing identity is memory-only. It must never fall through to the origin-shared
  // WebView2 profile, even when the canonical backing itself is usable.
  if (!isolated) isolated = createMemoryStorage()
  state.installed = installLocalStorage(isolated)
  globalThis[globalKey] = state
})()

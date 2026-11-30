const textEncoder = new TextEncoder()

export const HUB_BRIDGE_VERSION = 1
export const HUB_SERVER_URL = "https://hub-opencode.local/"

export const HUB_BRIDGE_LIMITS = Object.freeze({
  activeRequests: 16,
  // This is the wider iframe transport schema bound; the trusted React mediator enforces
  // the narrower current desktop relay budget explicitly before forwarding to WebView2.
  requestBodyBytes: 256 * 1024,
  responseChunkBytes: 64 * 1024,
  nonEventResponseBytes: 8 * 1024 * 1024,
  pathBytes: 2048,
  urlChars: 4096,
  headerValueBytes: 1024,
  handshakeTimeoutMs: 21_000,
  responseStartTimeoutMs: 60_000,
})

const REQUEST_HEADERS = ["accept", "content-type"] as const
const RESPONSE_HEADERS = new Set([
  "cache-control",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
  "etag",
  "expires",
  "last-modified",
  "pragma",
  "retry-after",
  "vary",
  "x-accel-buffering",
  "x-content-type-options",
])
const METHODS = new Set(["GET", "POST"])
const TOKEN_PATTERN = /^[0-9a-f]{32}$/
const REQUEST_ID_PATTERN = /^req_[0-9a-f]{32}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

type TransportMode = "bridge" | "mock"

type ErrorPayload = {
  code: string
  message: string
}

type ResponseStartMessage = {
  version: 1
  type: "opencode.responseStart"
  token: string
  requestId: string
  status: number
  statusText: string
  headers: Record<string, string>
}

type ResponseDataMessage = {
  version: 1
  type: "opencode.responseData"
  token: string
  requestId: string
  dataBase64: string
}

type ResponseEndMessage = {
  version: 1
  type: "opencode.responseEnd"
  token: string
  requestId: string
  error: ErrorPayload | null
}

type HostMessage =
  | { version: 1; type: "opencode.ready"; token: string }
  | { version: 1; type: "opencode.unavailable"; token: string; reason: string }
  | ResponseStartMessage
  | ResponseDataMessage
  | ResponseEndMessage

type PendingRequest = {
  id: string
  method: string
  phase: "sent" | "started" | "done"
  resolve: (response: Response) => void
  reject: (error: unknown) => void
  signal: AbortSignal
  abortListener: () => void
  timeout: ReturnType<typeof setTimeout>
  streamController?: ReadableStreamDefaultController<Uint8Array>
  eventStream: boolean
  responseBytes: number
  abortSent: boolean
}

type NormalizedRequest = {
  method: string
  url: string
  path: string
  headers: Record<string, string>
  body: Uint8Array | null
  signal: AbortSignal
}

class HubBridgeRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "HubBridgeRequestError"
  }
}

const byteLength = (value: string) => textEncoder.encode(value).length

export const isHubBridgeToken = (value: unknown): value is string =>
  typeof value === "string" && TOKEN_PATTERN.test(value)

export const isHubBridgeRequestId = (value: unknown): value is string =>
  typeof value === "string" && REQUEST_ID_PATTERN.test(value)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]) => {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
}

const validHeaderValue = (value: string) => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if ((code < 32 && code !== 9) || code === 127 || code > 255) return false
  }

  return true
}

const base64ByteLength = (value: string) => {
  if (value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) return undefined
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0
  return (value.length / 4) * 3 - padding
}

const validBase64 = (value: unknown, maximumBytes: number, allowEmpty: boolean) => {
  if (typeof value !== "string") return false
  const length = base64ByteLength(value)
  return length !== undefined && length <= maximumBytes && (allowEmpty || length > 0)
}

const validErrorPayload = (value: unknown): value is ErrorPayload | null => {
  if (value === null) return true
  return (
    isRecord(value) &&
    hasExactKeys(value, ["code", "message"]) &&
    typeof value.code === "string" &&
    value.code.length > 0 &&
    value.code.length <= 128 &&
    typeof value.message === "string" &&
    value.message.length > 0 &&
    value.message.length <= 1024
  )
}

const validResponseHeaders = (value: unknown): value is Record<string, string> => {
  if (!isRecord(value)) return false
  const entries = Object.entries(value)
  if (entries.length > 12) return false

  return entries.every(
    ([name, headerValue]) =>
      RESPONSE_HEADERS.has(name) &&
      typeof headerValue === "string" &&
      byteLength(headerValue) <= HUB_BRIDGE_LIMITS.headerValueBytes &&
      validHeaderValue(headerValue),
  )
}

export const parseHubBridgeHostMessage = (value: unknown, token: string): HostMessage | undefined => {
  if (!isHubBridgeToken(token) || !isRecord(value) || value.version !== HUB_BRIDGE_VERSION || value.token !== token) {
    return undefined
  }

  if (
    value.type === "opencode.ready" &&
    hasExactKeys(value, ["type", "version", "token"])
  ) {
    return value as HostMessage
  }

  if (
    value.type === "opencode.unavailable" &&
    hasExactKeys(value, ["type", "version", "token", "reason"]) &&
    typeof value.reason === "string" &&
    value.reason.length > 0 &&
    value.reason.length <= 256
  ) {
    return value as HostMessage
  }

  if (
    value.type === "opencode.responseStart" &&
    hasExactKeys(value, ["type", "version", "token", "requestId", "status", "statusText", "headers"]) &&
    isHubBridgeRequestId(value.requestId) &&
    typeof value.status === "number" &&
    Number.isInteger(value.status) &&
    value.status >= 200 &&
    value.status <= 599 &&
    typeof value.statusText === "string" &&
    value.statusText.length <= 128 &&
    validHeaderValue(value.statusText) &&
    validResponseHeaders(value.headers)
  ) {
    return value as HostMessage
  }

  if (
    value.type === "opencode.responseData" &&
    hasExactKeys(value, ["type", "version", "token", "requestId", "dataBase64"]) &&
    isHubBridgeRequestId(value.requestId) &&
    validBase64(value.dataBase64, HUB_BRIDGE_LIMITS.responseChunkBytes, false)
  ) {
    return value as HostMessage
  }

  if (
    value.type === "opencode.responseEnd" &&
    hasExactKeys(value, ["type", "version", "token", "requestId", "error"]) &&
    isHubBridgeRequestId(value.requestId) &&
    validErrorPayload(value.error)
  ) {
    return value as HostMessage
  }

  return undefined
}

const encodeBase64 = (bytes: Uint8Array) => {
  let binary = ""
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    const chunk = bytes.subarray(offset, offset + 8192)
    binary += String.fromCharCode(...chunk)
  }

  return btoa(binary)
}

const decodeBase64 = (value: string) => {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

let fallbackRandomCounter = 0

const randomHex = (byteCount: number) => {
  const bytes = new Uint8Array(byteCount)
  const cryptoProvider = globalThis.crypto
  let secure = false

  if (cryptoProvider && typeof cryptoProvider.getRandomValues === "function") {
    try {
      cryptoProvider.getRandomValues(bytes)
      secure = true
    } catch {
      secure = false
    }
  }

  if (!secure) {
    // The request id is not the authorization secret (the frame token is), so a non-secure
    // uniqueness fallback is acceptable on insecure origins where WebCrypto is unavailable.
    fallbackRandomCounter = (fallbackRandomCounter + 1) >>> 0
    let state = (Date.now() ^ (fallbackRandomCounter * 0x9e3779b9)) >>> 0
    for (let index = 0; index < bytes.length; index += 1) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      bytes[index] = (state ^ Math.floor(Math.random() * 256)) & 0xff
    }
  }

  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

const createRequestId = () => `req_${randomHex(16)}`

const createAbortError = () => new DOMException("The operation was aborted.", "AbortError")

const abortReason = (signal: AbortSignal) => signal.reason ?? createAbortError()

const responseError = (status: number, code: string, message: string) =>
  new Response(JSON.stringify({ type: code, message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })

const hubTrace = (event: string, details: Record<string, unknown> = {}) =>
  (globalThis as any).hubOcTrace?.(event, details)

export const createHubBridgeUnavailableResponse = (reason = "unavailable") =>
  responseError(
    503,
    "hub.bridge.unavailable",
    `The OpenCode local runtime bridge is unavailable (${reason}). The mock backend is not enabled implicitly.`,
  )

const normalizeInputUrl = (input: RequestInfo | URL) => {
  if (input instanceof URL) return input.href
  return new URL(String(input), HUB_SERVER_URL).href
}

const requestTarget = (url: string) => {
  if (url.length > HUB_BRIDGE_LIMITS.urlChars) return undefined

  let parsed: URL
  let base: URL
  try {
    parsed = new URL(url)
    base = new URL(HUB_SERVER_URL)
  } catch {
    return undefined
  }

  if (parsed.origin !== base.origin || parsed.username || parsed.password || parsed.hash) return undefined
  const target = `${parsed.pathname}${parsed.search}`
  if (
    (!target.startsWith("/api/") && target !== "/api") ||
    byteLength(target) > HUB_BRIDGE_LIMITS.pathBytes ||
    /[\u0000-\u0020\\#]/.test(target)
  ) {
    return undefined
  }

  return target
}

const requestHeaders = (headers: Headers) => {
  const safe: Record<string, string> = {}
  for (const name of REQUEST_HEADERS) {
    const value = headers.get(name)
    if (value === null) continue
    if (byteLength(value) > HUB_BRIDGE_LIMITS.headerValueBytes || !validHeaderValue(value)) {
      throw new HubBridgeRequestError(400, "hub.bridge.invalid-header", `The ${name} request header is invalid.`)
    }

    safe[name] = value
  }

  return safe
}

const normalizeRequest = async (input: RequestInfo | URL, init?: RequestInit): Promise<NormalizedRequest> => {
  let request: Request
  try {
    const source = input instanceof Request ? input : normalizeInputUrl(input)
    request = init === undefined ? new Request(source) : new Request(source, init)
  } catch (error) {
    throw new HubBridgeRequestError(
      400,
      "hub.bridge.invalid-request",
      error instanceof Error ? error.message : "The request cannot be represented by the bridge.",
    )
  }

  const method = request.method.toUpperCase()
  if (!METHODS.has(method)) {
    throw new HubBridgeRequestError(405, "hub.bridge.method-denied", "The bridge does not allow this HTTP method.")
  }

  const path = requestTarget(request.url)
  if (!path) {
    throw new HubBridgeRequestError(
      403,
      "hub.bridge.target-denied",
      "The bridge only accepts canonical OpenCode API paths on the embedded server origin.",
    )
  }

  let body: Uint8Array | null = null
  if (method !== "GET" && method !== "HEAD") {
    let bytes: ArrayBuffer
    try {
      bytes = await request.arrayBuffer()
    } catch (error) {
      throw new HubBridgeRequestError(
        400,
        "hub.bridge.invalid-body",
        error instanceof Error ? error.message : "The request body cannot be read.",
      )
    }

    if (bytes.byteLength > HUB_BRIDGE_LIMITS.requestBodyBytes) {
      throw new HubBridgeRequestError(
        413,
        "hub.bridge.request-too-large",
        `The request body exceeds the ${HUB_BRIDGE_LIMITS.requestBodyBytes}-byte bridge limit.`,
      )
    }

    if (bytes.byteLength > 0) body = new Uint8Array(bytes)
  }

  return {
    method,
    url: request.url,
    path,
    headers: requestHeaders(request.headers),
    body,
    signal: request.signal,
  }
}

const responseHeaders = (input: Record<string, string>) => {
  const headers = new Headers()
  for (const [name, value] of Object.entries(input)) {
    if (!RESPONSE_HEADERS.has(name)) continue
    try {
      headers.set(name, value)
    } catch {
      // Invalid response metadata is ignored rather than weakening validation into a browser exception.
    }
  }

  return headers
}

const queryToken = () => {
  try {
    return new URLSearchParams(window.location.search).get("hubBridgeToken") ?? ""
  } catch {
    return ""
  }
}

const parentWindow = () => {
  try {
    return window.parent && window.parent !== window ? window.parent : undefined
  } catch {
    return undefined
  }
}

export const announceHubTransportMode = (transport: TransportMode, token: string) => {
  const parent = parentWindow()
  if (!parent || !isHubBridgeToken(token)) return false

  try {
    parent.postMessage(
      {
        version: HUB_BRIDGE_VERSION,
        type: "opencode.hello",
        token,
        transport,
      },
      "*",
    )
    return true
  } catch {
    return false
  }
}

export function createHubBridgeFetch(input?: {
  token?: string
  handshakeTimeoutMs?: number
  responseStartTimeoutMs?: number
  maxActiveRequests?: number
}): typeof fetch {
  const token = input?.token ?? queryToken()
  const handshakeTimeoutMs = input?.handshakeTimeoutMs ?? HUB_BRIDGE_LIMITS.handshakeTimeoutMs
  const responseStartTimeoutMs = input?.responseStartTimeoutMs ?? HUB_BRIDGE_LIMITS.responseStartTimeoutMs
  const maxActiveRequests = input?.maxActiveRequests ?? HUB_BRIDGE_LIMITS.activeRequests
  const parent = parentWindow()
  const activeRequests = new Map<string, PendingRequest>()

  let handshakeState: "pending" | "ready" | "unavailable" =
    parent && isHubBridgeToken(token) ? "pending" : "unavailable"
  let unavailableReason = parent ? "invalid-token" : "no-parent"
  let transportFailureReason: string | undefined
  let resolveHandshake: (ready: boolean) => void = () => undefined
  const handshakePromise = new Promise<boolean>((resolve) => {
    resolveHandshake = resolve
  })

  const postToParent = (message: Record<string, unknown>) => {
    if (!parent) return false
    try {
      parent.postMessage(message, "*")
      return true
    } catch {
      return false
    }
  }

  let handshakeRetryOne: ReturnType<typeof setTimeout> | undefined
  let handshakeRetryTwo: ReturnType<typeof setTimeout> | undefined
  let handshakeDeadline: ReturnType<typeof setTimeout> | undefined

  const settleHandshake = (ready: boolean, reason?: string) => {
    if (handshakeState !== "pending") return
    handshakeState = ready ? "ready" : "unavailable"
    if (!ready && reason) unavailableReason = reason
    if (handshakeRetryOne) clearTimeout(handshakeRetryOne)
    if (handshakeRetryTwo) clearTimeout(handshakeRetryTwo)
    if (handshakeDeadline) clearTimeout(handshakeDeadline)
    resolveHandshake(ready)
  }

  const sendHello = () => {
    if (handshakeState !== "pending") return
    const posted = postToParent({
      version: HUB_BRIDGE_VERSION,
      type: "opencode.hello",
      token,
      transport: "bridge",
    })
    if (!posted) settleHandshake(false, "post-message-failed")
  }

  const sendAbort = (requestId: string) => {
    postToParent({
      version: HUB_BRIDGE_VERSION,
      type: "opencode.abort",
      token,
      requestId,
    })
  }

  const cleanupPending = (pending: PendingRequest) => {
    clearTimeout(pending.timeout)
    pending.signal.removeEventListener("abort", pending.abortListener)
    if (activeRequests.get(pending.id) === pending) activeRequests.delete(pending.id)
  }

  const errorStream = (pending: PendingRequest, error: unknown) => {
    if (!pending.streamController) return
    try {
      pending.streamController.error(error)
    } catch {
      // The stream may already have been cancelled by the consumer.
    }
  }

  const failPending = (pending: PendingRequest, error: unknown, notifyHost: boolean) => {
    if (pending.phase === "done") return
    const started = pending.phase === "started"
    pending.phase = "done"
    cleanupPending(pending)
    if (notifyHost && !pending.abortSent) {
      pending.abortSent = true
      sendAbort(pending.id)
    }

    if (!started) {
      pending.reject(error)
      return
    }

    errorStream(pending, error)
  }

  const cancelPending = (pending: PendingRequest, reason: unknown) => {
    failPending(pending, reason ?? createAbortError(), true)
  }

  const finishPending = (pending: PendingRequest, error: ErrorPayload | null) => {
    if (pending.phase === "done") return
    hubTrace("bridge.responseEnd", {
      requestId: pending.id,
      errorCode: error?.code ?? null,
      responseBytes: pending.responseBytes,
    })
    const started = pending.phase === "started"
    pending.phase = "done"
    cleanupPending(pending)

    if (error) {
      const failure = new TypeError(`OpenCode bridge request failed (${error.code}): ${error.message}`)
      if (!started) {
        pending.reject(failure)
      } else {
        errorStream(pending, failure)
      }
      return
    }

    if (!started) {
      pending.reject(new TypeError("OpenCode bridge protocol error: responseEnd arrived before responseStart."))
      return
    }

    if (pending.streamController) {
      try {
        pending.streamController.close()
      } catch {
        // The consumer may already have cancelled the stream.
      }
    }
  }

  const protocolFailure = (pending: PendingRequest, message: string) => {
    failPending(pending, new TypeError(`OpenCode bridge protocol error: ${message}`), true)
  }

  const handleResponseStart = (message: ResponseStartMessage) => {
    const pending = activeRequests.get(message.requestId)
    if (!pending) return
    if (pending.phase !== "sent") {
      protocolFailure(pending, "duplicate responseStart")
      return
    }

    clearTimeout(pending.timeout)
    const headers = responseHeaders(message.headers)
    const eventStream = (headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
    const nullBody = pending.method === "HEAD" || message.status === 204 || message.status === 304

    if (nullBody) {
      let response: Response
      try {
        response = new Response(null, {
          status: message.status,
          statusText: message.statusText,
          headers,
        })
      } catch {
        protocolFailure(pending, "responseStart cannot be represented as a Response")
        return
      }

      pending.phase = "started"
      pending.eventStream = eventStream
      pending.resolve(response)
      return
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        pending.streamController = controller
      },
      cancel(reason) {
        cancelPending(pending, reason)
      },
    })

    let response: Response
    try {
      response = new Response(stream, {
        status: message.status,
        statusText: message.statusText,
        headers,
      })
    } catch {
      protocolFailure(pending, "responseStart cannot be represented as a Response")
      return
    }

    pending.phase = "started"
    pending.eventStream = eventStream
    hubTrace("bridge.responseStart", { requestId: message.requestId, status: message.status, eventStream })
    pending.resolve(response)
  }

  const handleResponseData = (message: ResponseDataMessage) => {
    const pending = activeRequests.get(message.requestId)
    if (!pending) return
    if (pending.phase !== "started" || !pending.streamController) {
      if (pending.phase !== "done") protocolFailure(pending, "responseData outside a body stream")
      return
    }

    let bytes: Uint8Array
    try {
      bytes = decodeBase64(message.dataBase64)
    } catch {
      protocolFailure(pending, "responseData is not valid base64")
      return
    }

    pending.responseBytes += bytes.byteLength
    if (!pending.eventStream && pending.responseBytes > HUB_BRIDGE_LIMITS.nonEventResponseBytes) {
      failPending(
        pending,
        new TypeError("OpenCode bridge response exceeded the non-streaming response byte limit."),
        true,
      )
      return
    }

    try {
      pending.streamController.enqueue(bytes)
    } catch {
      // A consumer cancellation races with the host chunk; the cancel callback owns the abort message.
    }
  }

  const handleResponseEnd = (message: ResponseEndMessage) => {
    const pending = activeRequests.get(message.requestId)
    if (!pending) return
    finishPending(pending, message.error)
  }

  const handleMessage = (event: MessageEvent) => {
    if (event.source !== parent) return
    const message = parseHubBridgeHostMessage(event.data, token)
    if (!message) return

    if (message.type === "opencode.ready") {
      hubTrace("bridge.handshake.ready")
      settleHandshake(true)
      return
    }

    if (message.type === "opencode.unavailable") {
      hubTrace("bridge.handshake.unavailable", { reason: message.reason })
      settleHandshake(false, message.reason)
      return
    }

    if (message.type === "opencode.responseStart") {
      handleResponseStart(message)
      return
    }

    if (message.type === "opencode.responseData") {
      handleResponseData(message)
      return
    }

    handleResponseEnd(message)
  }

  if (handshakeState === "pending") {
    window.addEventListener("message", handleMessage)
    sendHello()
    // The first script can theoretically run before the React listener is attached during a hard iframe
    // replacement. Two bounded retries cover that race without turning the frame into a message pump.
    handshakeRetryOne = setTimeout(sendHello, 250)
    handshakeRetryTwo = setTimeout(sendHello, 900)
    handshakeDeadline = setTimeout(() => settleHandshake(false, "handshake-timeout"), handshakeTimeoutMs)
  } else {
    queueMicrotask(() => resolveHandshake(false))
  }

  const waitForHandshake = async (signal: AbortSignal) => {
    if (handshakeState === "ready") return true
    if (handshakeState === "unavailable") return false
    if (signal.aborted) throw abortReason(signal)

    let onAbort: (() => void) | undefined
    try {
      return await Promise.race([
        handshakePromise,
        new Promise<boolean>((_, reject) => {
          onAbort = () => reject(abortReason(signal))
          signal.addEventListener("abort", onAbort, { once: true })
        }),
      ])
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort)
    }
  }

  return (async (resource: RequestInfo | URL, init?: RequestInit) => {
    let normalized: NormalizedRequest
    try {
      normalized = await normalizeRequest(resource, init)
    } catch (error) {
      if (error instanceof HubBridgeRequestError) return responseError(error.status, error.code, error.message)
      throw error
    }

    if (normalized.signal.aborted) throw abortReason(normalized.signal)
    const ready = await waitForHandshake(normalized.signal)
    if (!ready) return createHubBridgeUnavailableResponse(unavailableReason)
    if (transportFailureReason) return createHubBridgeUnavailableResponse(transportFailureReason)

    if (activeRequests.size >= maxActiveRequests) {
      return responseError(
        429,
        "hub.bridge.request-limit",
        `Too many concurrent OpenCode bridge requests (limit ${maxActiveRequests}).`,
      )
    }

    let requestId = createRequestId()
    while (activeRequests.has(requestId)) requestId = createRequestId()

    return await new Promise<Response>((resolve, reject) => {
      const pending = {
        id: requestId,
        method: normalized.method,
        phase: "sent",
        resolve,
        reject,
        signal: normalized.signal,
        abortListener: () => undefined,
        timeout: 0 as ReturnType<typeof setTimeout>,
        eventStream: false,
        responseBytes: 0,
        abortSent: false,
      } as PendingRequest

      pending.abortListener = () => cancelPending(pending, abortReason(pending.signal))
      pending.timeout = setTimeout(() => {
        failPending(
          pending,
          new DOMException("Timed out waiting for the OpenCode bridge response headers.", "TimeoutError"),
          true,
        )
      }, responseStartTimeoutMs)

      activeRequests.set(requestId, pending)
      normalized.signal.addEventListener("abort", pending.abortListener, { once: true })

      hubTrace("bridge.request", {
        requestId,
        method: normalized.method,
        path: normalized.path,
        bodyBytes: normalized.body?.byteLength ?? 0,
      })
      const posted = postToParent({
        version: HUB_BRIDGE_VERSION,
        type: "opencode.request",
        token,
        requestId,
        method: normalized.method,
        url: normalized.url,
        path: normalized.path,
        headers: normalized.headers,
        bodyBase64: normalized.body ? encodeBase64(normalized.body) : null,
      })

      if (!posted) {
        transportFailureReason = "post-message-failed"
        failPending(pending, new TypeError("Unable to post the OpenCode bridge request to the parent window."), false)
      }
    })
  }) as typeof fetch
}

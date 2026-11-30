const textEncoder = new TextEncoder();

export const OPENCODE_FRAME_PROTOCOL_VERSION = 1;
export const OPENCODE_SERVER_ORIGIN = 'https://hub-opencode.local';
export const OPENCODE_FRAME_LIMITS = Object.freeze({
  activeRequests: 16,
  requestsPerMinute: 120,
  // The iframe-side schema intentionally keeps the wider transport bound. The narrower
  // current desktop relay budget is enforced by the trusted React mediator below, so an
  // oversized payload gets an explicit bounded 413 instead of a generic transport failure.
  requestBodyBytes: 256 * 1024,
  responseChunkBytes: 64 * 1024,
  nonEventResponseBytes: 8 * 1024 * 1024,
  pathBytes: 2048,
  urlChars: 4096,
  headerValueBytes: 1024,
  // Starting the isolated broker process can legitimately take most of its own 15 second
  // startup budget, so a browser-style one-second handshake would produce false negatives.
  handshakeTimeoutMs: 20_000,
});

export const OPENCODE_HOST_LIMITS = Object.freeze({
  requestBodyBytes: 48 * 1024,
  responseChunkBytes: 16 * 1024,
  resultStatusChars: 32,
  workingDirectoryChars: 1024,
  errorCodeChars: 128,
  errorMessageChars: 1024,
});

const TOKEN_PATTERN = /^[0-9a-f]{32}$/;
const REQUEST_ID_PATTERN = /^req_[0-9a-f]{32}$/;
const DESKTOP_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ASSISTANT_GRANT_PATTERN = /^hubag1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ASSISTANT_MODEL_IDS = new Set(['auto', 'fast', 'reasoning', 'vision']);
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const ALLOWED_METHODS = new Set(['GET', 'POST']);
const SAFE_REQUEST_HEADERS = new Set(['accept', 'content-type']);
const SAFE_RESPONSE_HEADERS = new Set([
  'cache-control',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
  'etag',
  'expires',
  'last-modified',
  'pragma',
  'retry-after',
  'vary',
  'x-accel-buffering',
  'x-content-type-options',
]);
const HOST_RESULT_TYPES = new Set([
  'opencode.openResult',
  'opencode.bindResult',
  'opencode.closeResult',
  'opencode.revokeResult',
  'opencode.cancelResult',
]);
const CLOSE_ON_DISPOSE_REASONS = new Set([
  'close',
  'component-unmount',
  'navigation',
  'page-unload',
]);

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value, keys) => {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
};

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

const utf8Length = (value) => textEncoder.encode(value).length;

export const isValidOpencodeFrameToken = (value) => typeof value === 'string' && TOKEN_PATTERN.test(value);

export const isValidOpencodeRequestId = (value) => typeof value === 'string' && REQUEST_ID_PATTERN.test(value);

const isValidDesktopRequestId = (value) => typeof value === 'string' && DESKTOP_REQUEST_ID_PATTERN.test(value);

export const isValidAssistantGrantToken = (value) => (
  typeof value === 'string'
  && value.length <= 2048
  && ASSISTANT_GRANT_PATTERN.test(value)
);

export const normalizeAssistantGrant = (value) => {
  if (!isRecord(value) || !hasExactKeys(value, ['grant', 'expiresAt', 'profile'])) return null;
  if (!isValidAssistantGrantToken(value.grant)) return null;
  if (!isValidBoundedText(value.expiresAt, 64) || Number.isNaN(Date.parse(value.expiresAt))) return null;

  const profile = value.profile;
  if (
    !isRecord(profile)
    || !hasExactKeys(profile, ['version', 'provider_id', 'default_model', 'models', 'limits'])
    || profile.version !== 1
    || profile.provider_id !== 'hub'
    || !ASSISTANT_MODEL_IDS.has(profile.default_model)
    || !Array.isArray(profile.models)
    || profile.models.length === 0
    || profile.models.length > ASSISTANT_MODEL_IDS.size
    || !isRecord(profile.limits)
  ) {
    return null;
  }

  const modelIds = new Set();
  for (const model of profile.models) {
    if (!isRecord(model) || typeof model.id !== 'string' || !ASSISTANT_MODEL_IDS.has(model.id) || modelIds.has(model.id)) {
      return null;
    }
    modelIds.add(model.id);
  }

  if (!modelIds.has(profile.default_model)) return null;

  return {
    grant: value.grant,
    expiresAt: value.expiresAt,
    profile,
  };
};

export const generateOpencodeFrameToken = (cryptoProvider = globalThis.crypto) => {
  if (!cryptoProvider || typeof cryptoProvider.getRandomValues !== 'function') {
    throw new Error('crypto.getRandomValues is required for the OpenCode frame token');
  }

  const bytes = new Uint8Array(16);
  cryptoProvider.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

export const getOpencodeTransportMode = (search) => {
  try {
    return new URLSearchParams(search || '').get('hubTransport') === 'mock' ? 'mock' : 'bridge';
  } catch {
    return 'bridge';
  }
};

export const isWebView2OpenCodeHostAvailable = (targetWindow) => {
  const candidate = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  try {
    return typeof candidate?.chrome?.webview?.postMessage === 'function';
  } catch {
    return false;
  }
};

export const base64ByteLength = (value) => {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) return undefined;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
};

const isValidBase64 = (value, maximumBytes, allowEmpty) => {
  const length = base64ByteLength(value);
  return length !== undefined && length <= maximumBytes && (allowEmpty || length > 0);
};

const isValidHeaderValue = (value) => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code < 32 && code !== 9) || code === 127 || code > 255) return false;
  }

  return true;
};

const hasControlCharacters = (value) => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || (code >= 127 && code <= 159)) return true;
  }

  return false;
};

const isValidBoundedText = (value, maximumLength, allowEmpty = false) => (
  typeof value === 'string'
  && (allowEmpty || value.length > 0)
  && value.length <= maximumLength
  && !hasControlCharacters(value)
);

const isValidRequestHeaders = (value) => {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > SAFE_REQUEST_HEADERS.size) return false;

  return entries.every(([name, headerValue]) => (
    SAFE_REQUEST_HEADERS.has(name)
    && typeof headerValue === 'string'
    && utf8Length(headerValue) <= OPENCODE_FRAME_LIMITS.headerValueBytes
    && isValidHeaderValue(headerValue)
  ));
};

const normalizeResponseHeaders = (value) => {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > 12) return null;

  const normalized = {};
  for (const [name, headerValue] of entries) {
    const lowerName = name.toLowerCase();
    if (
      !SAFE_RESPONSE_HEADERS.has(lowerName)
      || hasOwn(normalized, lowerName)
      || typeof headerValue !== 'string'
      || utf8Length(headerValue) > OPENCODE_FRAME_LIMITS.headerValueBytes
      || !isValidHeaderValue(headerValue)
    ) {
      return null;
    }

    normalized[lowerName] = headerValue;
  }

  return normalized;
};


export const isValidOpencodeRequestTarget = (url, path) => {
  if (
    typeof url !== 'string'
    || typeof path !== 'string'
    || url.length === 0
    || url.length > OPENCODE_FRAME_LIMITS.urlChars
    || path.length === 0
  ) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (
    parsed.href !== url
    || parsed.origin !== OPENCODE_SERVER_ORIGIN
    || parsed.username
    || parsed.password
    || parsed.hash
  ) {
    return false;
  }

  const derivedPath = `${parsed.pathname}${parsed.search}`;
  return derivedPath === path
    && (path.startsWith('/api/') || path === '/api')
    && utf8Length(path) <= OPENCODE_FRAME_LIMITS.pathBytes
    && !/[\u0000-\u0020\\#]/.test(path);
};

const isValidErrorPayload = (value) => {
  if (value === null) return true;
  return isRecord(value)
    && hasExactKeys(value, ['code', 'message'])
    && typeof value.code === 'string'
    && value.code.length > 0
    && value.code.length <= 128
    && typeof value.message === 'string'
    && value.message.length > 0
    && value.message.length <= 1024;
};

const hasValidMessageToken = (value, expectedToken) => (
  isValidOpencodeFrameToken(expectedToken)
  && isRecord(value)
  && value.version === OPENCODE_FRAME_PROTOCOL_VERSION
  && isValidOpencodeFrameToken(value.token)
  && value.token === expectedToken
);

const normalizeOpencodeUserBinding = (value) => {
  if (!isRecord(value)) return null;
  const hasGeneration = hasOwn(value, 'sessionGeneration');
  const expectedKeys = hasGeneration
    ? ['hubUserId', 'hubUsername', 'sessionGeneration']
    : ['hubUserId', 'hubUsername'];
  if (!hasExactKeys(value, expectedKeys)) return null;

  if (!Number.isSafeInteger(value.hubUserId) || value.hubUserId <= 0) return null;
  if (typeof value.hubUsername !== 'string') return null;
  const hubUsername = value.hubUsername.trim();
  if (
    value.hubUsername.length === 0
    || value.hubUsername.length > 128
    || hubUsername.length === 0
    || hasControlCharacters(value.hubUsername)
  ) {
    return null;
  }

  let sessionGeneration;
  if (hasGeneration) {
    if (value.sessionGeneration === null) {
      sessionGeneration = null;
    } else if (Number.isSafeInteger(value.sessionGeneration) && value.sessionGeneration >= 0) {
      sessionGeneration = value.sessionGeneration;
    } else {
      return null;
    }
  }

  const normalized = {
    hubUserId: value.hubUserId,
    hubUsername,
  };
  if (hasGeneration) normalized.sessionGeneration = sessionGeneration;
  return normalized;
};

/**
 * Maps the authenticated HUB profile to the structured evidence required by the
 * desktop OpenCode broker. A non-numeric or non-positive user id is not coerced:
 * weak identity evidence must make bridge mode unavailable rather than silently
 * inventing a principal.
 */
export const createOpencodeUserBinding = (user) => {
  if (!isRecord(user)) return null;
  if (!Number.isSafeInteger(user.id) || user.id <= 0) return null;

  const rawUsername = typeof user.username === 'string' ? user.username : '';
  if (hasControlCharacters(rawUsername)) return null;
  const binding = {
    hubUserId: user.id,
    // The numeric id is the authoritative broker identity. When the legacy auth payload
    // omits a display username, use its stable decimal form rather than fabricating a
    // different principal; normalization still rejects control characters/oversize text.
    hubUsername: rawUsername.trim() ? rawUsername : String(user.id),
  };

  // The current AuthContext does not expose its internal session generation. If a
  // real generation is added to the verified user object later it is passed through;
  // absent/null means "no generation evidence", not a fabricated zero.
  if (hasOwn(user, 'sessionGeneration') && user.sessionGeneration !== undefined && user.sessionGeneration !== null) {
    binding.sessionGeneration = user.sessionGeneration;
  }

  return normalizeOpencodeUserBinding(binding);
};

export const validateOpencodeFrameMessage = (value, expectedToken) => {
  if (!hasValidMessageToken(value, expectedToken)) return null;

  if (
    value.type === 'opencode.hello'
    && hasExactKeys(value, ['type', 'version', 'token', 'transport'])
    && (value.transport === 'bridge' || value.transport === 'mock')
  ) {
    return value;
  }

  if (
    value.type === 'opencode.abort'
    && hasExactKeys(value, ['type', 'version', 'token', 'requestId'])
    && isValidOpencodeRequestId(value.requestId)
  ) {
    return value;
  }

  if (
    value.type === 'opencode.request'
    && hasExactKeys(value, [
      'type',
      'version',
      'token',
      'requestId',
      'method',
      'url',
      'path',
      'headers',
      'bodyBase64',
    ])
    && isValidOpencodeRequestId(value.requestId)
    && typeof value.method === 'string'
    && ALLOWED_METHODS.has(value.method)
    && isValidOpencodeRequestTarget(value.url, value.path)
    && isValidRequestHeaders(value.headers)
    && (
      value.bodyBase64 === null
      || isValidBase64(value.bodyBase64, OPENCODE_FRAME_LIMITS.requestBodyBytes, true)
    )
  ) {
    return value;
  }

  return null;
};

/**
 * Validates messages produced by the C# DesktopBridgeHost. Unlike frame messages,
 * native-host messages intentionally carry no frame token; their authority is the
 * WebView2 channel plus strict type/request-id correlation in this controller.
 */
export const validateOpencodeHostMessage = (value) => {
  if (!isRecord(value) || value.version !== OPENCODE_FRAME_PROTOCOL_VERSION) return null;

  if (
    HOST_RESULT_TYPES.has(value.type)
    && hasExactKeys(value, ['type', 'version', 'requestId', 'status', 'workingDirectory'])
    && isValidDesktopRequestId(value.requestId)
    && isValidBoundedText(value.status, OPENCODE_HOST_LIMITS.resultStatusChars)
    && (
      value.workingDirectory === null
      || isValidBoundedText(value.workingDirectory, OPENCODE_HOST_LIMITS.workingDirectoryChars, true)
    )
  ) {
    return value;
  }

  const normalizedResponseHeaders = value.type === 'opencode.responseStart'
    ? normalizeResponseHeaders(value.headers)
    : null;
  if (
    value.type === 'opencode.responseStart'
    && hasExactKeys(value, ['type', 'version', 'requestId', 'status', 'statusText', 'headers'])
    && isValidOpencodeRequestId(value.requestId)
    && Number.isInteger(value.status)
    && value.status >= 200
    && value.status <= 599
    && (
      value.statusText === null
      || (
        typeof value.statusText === 'string'
        && value.statusText.length <= 128
        && isValidHeaderValue(value.statusText)
      )
    )
    && normalizedResponseHeaders !== null
  ) {
    return { ...value, headers: normalizedResponseHeaders };
  }

  if (
    value.type === 'opencode.responseData'
    && hasExactKeys(value, ['type', 'version', 'requestId', 'dataBase64'])
    && isValidOpencodeRequestId(value.requestId)
    && isValidBase64(value.dataBase64, OPENCODE_HOST_LIMITS.responseChunkBytes, false)
  ) {
    return value;
  }

  if (
    value.type === 'opencode.responseEnd'
    && hasExactKeys(value, ['type', 'version', 'requestId'])
    && isValidOpencodeRequestId(value.requestId)
  ) {
    return value;
  }

  if (
    value.type === 'opencode.error'
    && hasExactKeys(value, ['type', 'version', 'requestId', 'code', 'message'])
    && isValidDesktopRequestId(value.requestId)
    && isValidBoundedText(value.code, OPENCODE_HOST_LIMITS.errorCodeChars)
    && isValidBoundedText(value.message, OPENCODE_HOST_LIMITS.errorMessageChars)
  ) {
    return value;
  }

  return null;
};

const encodeUtf8Base64 = (value) => {
  if (typeof btoa !== 'function') {
    if (typeof Buffer === 'undefined') throw new Error('base64 encoding is unavailable');
    return Buffer.from(value, 'utf8').toString('base64');
  }

  const bytes = textEncoder.encode(value);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
};

const normalizeCloseReason = (reason) => (
  typeof reason === 'string' && /^[a-z0-9-]{1,64}$/.test(reason) ? reason : 'token-rotated'
);

const disposeLifecycleType = (reason) => (
  CLOSE_ON_DISPOSE_REASONS.has(normalizeCloseReason(reason)) ? 'opencode.close' : 'opencode.revoke'
);

const cancelRequestId = (targetRequestId) => `cancel_${targetRequestId}`;

/**
 * Validates and mediates the exact postMessage contract between the opaque OpenCode iframe,
 * this trusted React document, and the narrow WebView2 host channel. The frame is treated as
 * untrusted input even though it carries a per-load token. Native-host messages use the instance-scoped
 * C# DesktopBridgeProtocol contract and are correlated by this controller's lifecycle/request ids.
 */
export const createOpencodeFrameBridgeController = ({
  token,
  userBinding,
  getFrameWindow,
  postToHost,
  onTransportMode,
  onBridgeStatusChange,
  getAssistantGrant,
  handshakeTimeoutMs = OPENCODE_FRAME_LIMITS.handshakeTimeoutMs,
  maxActiveRequests = OPENCODE_FRAME_LIMITS.activeRequests,
  maxRequestsPerMinute = OPENCODE_FRAME_LIMITS.requestsPerMinute,
  now = () => Date.now(),
}) => {
  if (!isValidOpencodeFrameToken(token)) throw new Error('A valid 128-bit OpenCode frame token is required');
  if (typeof getFrameWindow !== 'function') throw new Error('getFrameWindow is required');
  if (typeof postToHost !== 'function') throw new Error('postToHost is required');

  const normalizedUserBinding = normalizeOpencodeUserBinding(userBinding);
  // The native instance is the lifecycle authority shared by open/api/cancel/close/revoke.
  // Lifecycle request ids stay operation-specific correlation ids instead of reusing that value.
  const instanceId = token;
  const createLifecycleRequestId = (kind) => `${kind}_${generateOpencodeFrameToken()}`;
  const openRequestId = createLifecycleRequestId('open');
  const closeRequestId = createLifecycleRequestId('close');
  const revokeRequestId = createLifecycleRequestId('revoke');
  const lifecycleEndRequestId = (type) => (type === 'opencode.close' ? closeRequestId : revokeRequestId);
  const lifecycleRequestIdsValid = [instanceId, openRequestId, closeRequestId, revokeRequestId]
    .every(isValidDesktopRequestId)
    && openRequestId !== instanceId
    && closeRequestId !== instanceId
    && revokeRequestId !== instanceId;
  let disposed = false;
  let closeSent = false;
  let hostContacted = false;
  let handshakeStarted = false;
  let handshakeSettled = false;
  let hostReady = false;
  let handshakeTimer = null;
  let grantRefreshTimer = null;
  const activeRequests = new Map();
  let requestTimestamps = [];

  const status = (value) => {
    if (typeof onBridgeStatusChange === 'function') onBridgeStatusChange(value);
  };

  const sendFrame = (message) => {
    const target = getFrameWindow();
    if (!target) return false;
    try {
      // The iframe has an opaque origin. The important check is the exact contentWindow object;
      // '*' never goes through the native host and is used only for this direct object reference.
      target.postMessage(message, '*');
      return true;
    } catch {
      return false;
    }
  };

  const sendHost = (message) => {
    try {
      return postToHost(message) !== false;
    } catch {
      return false;
    }
  };

  const clearHandshakeTimer = () => {
    if (handshakeTimer !== null) clearTimeout(handshakeTimer);
    handshakeTimer = null;
  };

  const clearGrantRefreshTimer = () => {
    if (grantRefreshTimer !== null) clearTimeout(grantRefreshTimer);
    grantRefreshTimer = null;
  };

  const scheduleAssistantGrantRefresh = (assistantGrant) => {
    clearGrantRefreshTimer();
    if (typeof getAssistantGrant !== 'function') return;
    const expiresAtMs = Date.parse(assistantGrant.expiresAt);
    const remainingMs = expiresAtMs - now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return;

    grantRefreshTimer = setTimeout(() => {
      grantRefreshTimer = null;
      if (disposed || !hostContacted) return;
      Promise.resolve()
        .then(() => getAssistantGrant())
        .then((rawGrant) => {
          if (disposed || !hostContacted) return;
          const refreshed = normalizeAssistantGrant(rawGrant);
          if (!refreshed) throw new Error('invalid assistant grant');
          sendHost({
            version: OPENCODE_FRAME_PROTOCOL_VERSION,
            type: 'opencode.grant',
            requestId: createLifecycleRequestId('grant'),
            instanceId,
            grant: refreshed.grant,
            expiresAt: refreshed.expiresAt,
          });
          scheduleAssistantGrantRefresh(refreshed);
        })
        .catch(() => {
          hostReady = false;
          status('unavailable');
          sendFrame({
            version: OPENCODE_FRAME_PROTOCOL_VERSION,
            type: 'opencode.unavailable',
            token,
            reason: 'assistant-grant-failed',
          });
        });
    }, Math.max(1, Math.floor(remainingMs * 0.8)));
  };

  const sendLifecycleEnd = (type) => {
    if (!hostContacted || closeSent || !lifecycleRequestIdsValid) return false;
    closeSent = true;
    return sendHost({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type,
      requestId: lifecycleEndRequestId(type),
      instanceId,
    });
  };

  const settleUnavailable = (reason) => {
    if (disposed || handshakeSettled) return;
    handshakeSettled = true;
    hostReady = false;
    clearHandshakeTimer();
    status('unavailable');
    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.unavailable',
      token,
      reason,
    });
  };

  const startHandshake = () => {
    if (handshakeStarted || disposed) return;
    handshakeStarted = true;

    if (!normalizedUserBinding || !lifecycleRequestIdsValid) {
      settleUnavailable('invalid-user-binding');
      return;
    }

    status('connecting');
    const user = {
      hubUserId: normalizedUserBinding.hubUserId,
      hubUsername: normalizedUserBinding.hubUsername,
    };
    if (hasOwn(normalizedUserBinding, 'sessionGeneration')) {
      user.sessionGeneration = normalizedUserBinding.sessionGeneration;
    }

    const startOpenTimeout = () => {
      handshakeTimer = setTimeout(() => {
        settleUnavailable('handshake-timeout');
        // The native open may still be starting a heavyweight runtime after the frame-side
        // deadline. Revoke that abandoned lifecycle once so a timed-out attempt cannot leak
        // a broker process behind an unavailable bridge.
        sendLifecycleEnd('opencode.revoke');
      }, handshakeTimeoutMs);
    };

    const postOpen = (assistantGrant) => {
      if (disposed) return;
      const openMessage = {
        version: OPENCODE_FRAME_PROTOCOL_VERSION,
        type: 'opencode.open',
        requestId: openRequestId,
        instanceId,
        user,
      };
      if (assistantGrant) openMessage.assistantGrant = assistantGrant;
      const posted = sendHost(openMessage);
      if (!posted) {
        settleUnavailable('webview-unavailable');
        return;
      }

      hostContacted = true;
      startOpenTimeout();
      if (assistantGrant) scheduleAssistantGrantRefresh(assistantGrant);
    };

    if (typeof getAssistantGrant === 'function') {
      const acceptGrant = (rawGrant) => {
        const assistantGrant = normalizeAssistantGrant(rawGrant);
        if (!assistantGrant) {
          settleUnavailable('assistant-grant-invalid');
          return;
        }
        postOpen(assistantGrant);
      };
      try {
        const produced = getAssistantGrant();
        if (produced && typeof produced.then === 'function') {
          produced.then(acceptGrant).catch(() => settleUnavailable('assistant-grant-failed'));
        } else {
          acceptGrant(produced);
        }
      } catch {
        settleUnavailable('assistant-grant-failed');
      }
      return;
    }

    postOpen(null);
    if (!hostContacted) return;

  };

  const sendSyntheticErrorResponse = (requestId, statusCode, code, message) => {
    const body = encodeUtf8Base64(JSON.stringify({ type: code, message }));
    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.responseStart',
      token,
      requestId,
      status: statusCode,
      statusText: '',
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.responseData',
      token,
      requestId,
      dataBase64: body,
    });
    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.responseEnd',
      token,
      requestId,
      error: null,
    });
  };

  const sendHostCancel = (targetRequestId) => {
    sendHost({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.cancel',
      requestId: cancelRequestId(targetRequestId),
      instanceId,
      targetRequestId,
    });
  };

  const acceptRateLimitedRequest = () => {
    const current = now();
    requestTimestamps = requestTimestamps.filter((timestamp) => current - timestamp < 60_000);
    if (requestTimestamps.length >= maxRequestsPerMinute) return false;
    requestTimestamps.push(current);
    return true;
  };

  const handleFrameHello = (message) => {
    if (typeof onTransportMode === 'function') onTransportMode(message.transport);
    if (message.transport === 'mock') return;
    startHandshake();
  };

  const handleFrameRequest = (message) => {
    // Count every schema-valid request before doing any potentially amplifying work. Once the
    // rolling quota is exhausted, additional frame input is dropped silently rather than producing
    // three unbounded synthetic response messages per hostile request.
    if (!acceptRateLimitedRequest()) return;

    if (!hostReady) {
      sendSyntheticErrorResponse(
        message.requestId,
        503,
        'hub.bridge.unavailable',
        'The OpenCode local runtime bridge is not ready. The mock backend is not enabled implicitly.',
      );
      return;
    }

    const bodyBytes = message.bodyBase64 === null ? 0 : base64ByteLength(message.bodyBase64) ?? 0;
    if (bodyBytes > OPENCODE_HOST_LIMITS.requestBodyBytes) {
      sendSyntheticErrorResponse(
        message.requestId,
        413,
        'hub.bridge.request-too-large',
        `The request body exceeds the ${OPENCODE_HOST_LIMITS.requestBodyBytes}-byte desktop bridge limit.`,
      );
      return;
    }

    if (activeRequests.has(message.requestId) || activeRequests.size >= maxActiveRequests) {
      sendSyntheticErrorResponse(
        message.requestId,
        429,
        'hub.bridge.request-limit',
        `Too many concurrent OpenCode bridge requests (limit ${maxActiveRequests}).`,
      );
      return;
    }

    activeRequests.set(message.requestId, {
      phase: 'requested',
      responseBytes: 0,
      eventStream: false,
    });

    const hostMessage = {
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.apiRequest',
      requestId: message.requestId,
      instanceId,
      method: message.method,
      path: message.path,
    };
    if (Object.keys(message.headers).length > 0) hostMessage.headers = { ...message.headers };
    if (message.bodyBase64 !== null) hostMessage.bodyBase64 = message.bodyBase64;

    const posted = sendHost(hostMessage);

    if (!posted) {
      activeRequests.delete(message.requestId);
      sendSyntheticErrorResponse(
        message.requestId,
        503,
        'hub.bridge.unavailable',
        'The WebView2 host channel is unavailable.',
      );
    }
  };

  const handleFrameAbort = (message) => {
    if (!activeRequests.delete(message.requestId)) return;
    sendHostCancel(message.requestId);
  };

  const handleResponseStart = (message) => {
    const active = activeRequests.get(message.requestId);
    if (!active || active.phase !== 'requested') return;

    active.phase = 'started';
    active.responseBytes = 0;
    active.eventStream = String(message.headers['content-type'] || '').toLowerCase().includes('text/event-stream');
    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.responseStart',
      token,
      requestId: message.requestId,
      status: message.status,
      statusText: message.statusText ?? '',
      headers: { ...message.headers },
    });
  };

  const endWithProtocolError = (requestId, code, message) => {
    activeRequests.delete(requestId);
    sendHostCancel(requestId);
    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.responseEnd',
      token,
      requestId,
      error: { code, message },
    });
  };

  const handleResponseData = (message) => {
    const active = activeRequests.get(message.requestId);
    if (!active || active.phase !== 'started') return;

    const chunkLength = base64ByteLength(message.dataBase64) ?? 0;
    const responseBytes = active.responseBytes + chunkLength;
    if (!active.eventStream && responseBytes > OPENCODE_FRAME_LIMITS.nonEventResponseBytes) {
      endWithProtocolError(
        message.requestId,
        'hub.bridge.response-too-large',
        'The OpenCode bridge response exceeded the non-streaming byte limit.',
      );
      return;
    }

    active.responseBytes = responseBytes;
    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.responseData',
      token,
      requestId: message.requestId,
      dataBase64: message.dataBase64,
    });
  };

  const handleResponseEnd = (message) => {
    if (!activeRequests.delete(message.requestId)) return;
    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.responseEnd',
      token,
      requestId: message.requestId,
      error: null,
    });
  };

  const handleLifecycleResult = (message) => {
    if (!handshakeStarted || handshakeSettled || message.requestId !== openRequestId) return;
    if ((message.type === 'opencode.openResult' || message.type === 'opencode.bindResult') && message.status === 'bound') {
      handshakeSettled = true;
      hostReady = true;
      clearHandshakeTimer();
      status('ready');
      sendFrame({
        version: OPENCODE_FRAME_PROTOCOL_VERSION,
        type: 'opencode.ready',
        token,
      });
      return;
    }

    settleUnavailable('bind-rejected');
  };

  const handleHostError = (message) => {
    if (!hostReady) {
      if (handshakeStarted && !handshakeSettled && message.requestId === openRequestId) {
        settleUnavailable(message.code);
      }
      return;
    }

    if (!activeRequests.delete(message.requestId)) return;

    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.responseEnd',
      token,
      requestId: message.requestId,
      error: {
        code: message.code,
        message: message.message,
      },
    });
  };

  return {
    handleFrameMessage(event) {
      if (disposed || !event) return;
      const frameWindow = getFrameWindow();
      if (!frameWindow || event.source !== frameWindow) return;

      const message = validateOpencodeFrameMessage(event.data, token);
      if (!message) return;

      if (message.type === 'opencode.hello') {
        handleFrameHello(message);
        return;
      }

      if (message.type === 'opencode.abort') {
        handleFrameAbort(message);
        return;
      }

      handleFrameRequest(message);
    },

    handleHostMessage(data) {
      if (disposed) return;
      const message = validateOpencodeHostMessage(data);
      if (!message) return;

      if (message.type === 'opencode.openResult' || message.type === 'opencode.bindResult') {
        handleLifecycleResult(message);
        return;
      }

      if (
        message.type === 'opencode.closeResult'
        || message.type === 'opencode.revokeResult'
        || message.type === 'opencode.cancelResult'
      ) {
        return;
      }

      if (message.type === 'opencode.error') {
        handleHostError(message);
        return;
      }

      if (message.type === 'opencode.responseStart') {
        handleResponseStart(message);
        return;
      }

      if (message.type === 'opencode.responseData') {
        handleResponseData(message);
        return;
      }

      handleResponseEnd(message);
    },

    dispose(reason = 'token-rotated') {
      if (disposed) return;
      disposed = true;
      clearHandshakeTimer();
      activeRequests.clear();

      sendLifecycleEnd(disposeLifecycleType(reason));
    },

    activeRequestCount: () => activeRequests.size,
    isHostReady: () => !disposed && hostReady,
  };
};

/* global TextEncoder, TextDecoder, window, URL, Buffer, atob, btoa, clearTimeout, setTimeout */
import {
  canAskMailRecipient, DOCUMENT_HISTORY_LIMIT, documentMailSuggestion,
  mailPromptCandidate, mailSourceRequest, namedMailRecipient, plainComposerInput,
  uniqueMailContact, wantsMailSend, watchMailQuestion,
} from './opencodeMailPrompt';
import { createTemplatePrompt } from './opencodeTemplatePrompt';

export { isWebView2OpenCodeHostAvailable } from './assistantAccess';

const textEncoder = new TextEncoder();

export const OPENCODE_FRAME_PROTOCOL_VERSION = 1;
export const OPENCODE_SERVER_ORIGIN = 'https://hub-opencode.local';
export const OPENCODE_FRAME_LIMITS = Object.freeze({
  activeRequests: 16,
  requestsPerMinute: 300,
  uploadChunkRequestsPerMinute: 600,
  totalRequestsPerMinute: 600,
  // The iframe-side schema intentionally keeps the wider transport bound. The narrower
  // current desktop relay budget is enforced by the trusted React mediator below, so an
  // oversized payload gets an explicit bounded 413 instead of a generic transport failure.
  requestBodyBytes: 256 * 1024,
  nonEventResponseBytes: 8 * 1024 * 1024,
  pathBytes: 2048,
  urlChars: 4096,
  headerValueBytes: 1024,
  // Starting the isolated broker process can legitimately take most of its own 15 second
  // startup budget, so a browser-style one-second handshake would produce false negatives.
  handshakeTimeoutMs: 20_000,
  packageTimeoutMs: 16 * 60_000,
  // When the open is posted eagerly (before the frame finishes booting) the broker bind can
  // complete while no frame listener exists yet. A frame that never says hello leaves a bound
  // heavyweight broker with no consumer, so the lifecycle is revoked after this budget.
  frameHelloTimeoutMs: 20_000,
});

export const OPENCODE_HOST_LIMITS = Object.freeze({
  packageBytes: 1024 ** 3,
  requestBodyBytes: 64 * 1024,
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
// Matches the desktop envelope budget in DesktopBridgeProtocol.TryParseAssistantGrantEvidence;
// which model aliases are approved is a server/broker policy decision, not a transport concern.
const ASSISTANT_MODEL_ID_CHARS = 32;
const ASSISTANT_MODEL_COUNT_LIMIT = 4;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const ALLOWED_METHODS = new Set(['GET', 'POST']);
const QUESTION_CANCEL_PATH = /^\/api\/session\/ses_[A-Za-z0-9]{26}\/form\/frm_[A-Za-z0-9]{1,60}$/;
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
// Only the results this controller can actually trigger: it opens with opencode.open, ends the
// lifecycle exclusively with opencode.revoke and cancels individual requests with opencode.cancel.
// bind/close results are impossible on this channel and therefore invalid input.
const HOST_RESULT_TYPES = new Set([
  'opencode.openResult',
  'opencode.revokeResult',
  'opencode.cancelResult',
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

// Startup milestones the embedded GUI reports itself: `booting` (the startup channel exists, so the
// frame can take over a startup draft), `shell` (the first stock composer is painted) and `composer`
// (sending is possible). They drive only host presentation, never authorization.
const OPENCODE_STARTUP_PHASES = new Set(['booting', 'shell', 'composer']);
const STARTUP_HANDOFF_ID_PATTERN = /^hnd_[0-9a-f]{32}$/;
export const OPENCODE_STARTUP_DRAFT_CHARS = 32 * 1024;

export const isValidStartupHandoffId = (value) => typeof value === 'string' && STARTUP_HANDOFF_ID_PATTERN.test(value);

export const createStartupHandoffId = () => `hnd_${generateOpencodeFrameToken()}`;

const isValidDesktopRequestId = (value) => typeof value === 'string' && DESKTOP_REQUEST_ID_PATTERN.test(value);

export const isValidAssistantGrantToken = (value) => (
  typeof value === 'string'
  && value.length <= 2048
  && ASSISTANT_GRANT_PATTERN.test(value)
);

/**
 * Validates the assistant grant envelope shape before it is forwarded over the host channel.
 * This is intentionally limited to transport framing: exact keys, bounded control-free text,
 * a parseable expiry and internal envelope consistency. Which model aliases are approved is a
 * server/broker policy decision enforced authoritatively by the desktop grant parser and the
 * broker runtime — the mediator must not hardcode an alias allowlist here, or a legitimate
 * server-side model addition would require a synchronized React change.
 */
export const normalizeAssistantGrant = (value) => {
  if (!isRecord(value)) return null;
  const includeEmployee = hasOwn(value, 'employee');
  const envelopeKeys = includeEmployee ? ['grant', 'expiresAt', 'profile', 'employee'] : ['grant', 'expiresAt', 'profile'];
  if (!hasExactKeys(value, envelopeKeys)) return null;
  if (!isValidAssistantGrantToken(value.grant)) return null;
  if (!isValidBoundedText(value.expiresAt, 64) || Number.isNaN(Date.parse(value.expiresAt))) return null;

  let employee;
  if (includeEmployee) {
    const candidate = value.employee;
    if (
      !isRecord(candidate)
      || !hasExactKeys(candidate, ['username', 'display_name', 'position', 'department'])
      || !isValidBoundedText(candidate.username, 128)
      || !isValidBoundedText(candidate.display_name, 256)
      || !(candidate.position === null || isValidBoundedText(candidate.position, 256, true))
      || !(candidate.department === null || isValidBoundedText(candidate.department, 256, true))
    ) {
      return null;
    }
    employee = {
      username: candidate.username,
      display_name: candidate.display_name,
      position: candidate.position,
      department: candidate.department,
    };
  }

  const profile = value.profile;
  const requiredProfileKeys = ['version', 'provider_id', 'default_model', 'models', 'limits'];
  if (
    !isRecord(profile)
    || !requiredProfileKeys.every((key) => hasOwn(profile, key))
    || !Object.keys(profile).every((key) => requiredProfileKeys.includes(key) || key === 'web')
    || profile.version !== 1
    || profile.provider_id !== 'hub'
    || !isValidBoundedText(profile.default_model, ASSISTANT_MODEL_ID_CHARS)
    || !Array.isArray(profile.models)
    || profile.models.length === 0
    || profile.models.length > ASSISTANT_MODEL_COUNT_LIMIT
    || !isRecord(profile.limits)
  ) {
    return null;
  }

  const modelIds = new Set();
  for (const model of profile.models) {
    if (
      !isRecord(model)
      || !isValidBoundedText(model.id, ASSISTANT_MODEL_ID_CHARS)
      || modelIds.has(model.id)
    ) {
      return null;
    }
    modelIds.add(model.id);
  }

  if (!modelIds.has(profile.default_model)) return null;

  return {
    grant: value.grant,
    expiresAt: value.expiresAt,
    profile: {
      version: profile.version,
      provider_id: profile.provider_id,
      default_model: profile.default_model,
      models: profile.models,
      limits: profile.limits,
    },
    ...(includeEmployee ? { employee } : {}),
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
    && !/[\\#]/.test(path)
    && /^[\x21-\uffff]+$/.test(path);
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

/**
 * Validates frame input against the closed transport contract — exactly what the stock embedded
 * GUI emit schema (hub-bridge.ts) can produce: GET/POST/DELETE methods, accept/content-type headers,
 * canonical /api targets on the synthetic origin and bounded base64 bodies. This is transport
 * framing, not security policy: endpoint allowlists, session ownership and model approval are
 * enforced authoritatively by the desktop OpenCodeApiPolicy and must not be re-decided here,
 * so a broker-side policy evolution never requires a synchronized React change.
 */
export const validateOpencodeFrameMessage = (value, expectedToken) => {
  if (!hasValidMessageToken(value, expectedToken)) return null;

  if (value.type === 'opencode.activeSession' && hasExactKeys(value, ['version', 'type', 'token', 'sessionId'])
    && (value.sessionId === null || (typeof value.sessionId === 'string' && /^ses_[A-Za-z0-9]{26}$/.test(value.sessionId)))) return value;

  if (
    value.type === 'opencode.hello'
    && hasExactKeys(value, ['type', 'version', 'token', 'transport'])
    // The stock embedded GUI always uses the real brokered bridge; the pre-V3 mock transport
    // no longer exists in the iframe, so any other transport label is malformed input.
    && value.transport === 'bridge'
  ) {
    return value;
  }

  if (
    value.type === 'opencode.startup'
    && hasExactKeys(value, ['type', 'version', 'token', 'phase'])
    && OPENCODE_STARTUP_PHASES.has(value.phase)
  ) {
    return value;
  }

  if (
    value.type === 'opencode.startupHandoffApplied'
    && hasExactKeys(value, ['type', 'version', 'token', 'handoffId'])
    && isValidStartupHandoffId(value.handoffId)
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
    && isValidOpencodeRequestTarget(value.url, value.path)
    && (
      ALLOWED_METHODS.has(value.method)
      || (value.method === 'DELETE' && QUESTION_CANCEL_PATH.test(value.path) && value.bodyBase64 === null)
    )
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

const isPackageSize = (bytes) => Number.isInteger(bytes) && bytes > 0 && bytes <= OPENCODE_HOST_LIMITS.packageBytes;
const isPackageComponent = (component) => component === 'agent' || component === 'ocr';

/**
 * Validates messages produced by the C# DesktopBridgeHost. Unlike frame messages,
 * native-host messages intentionally carry no frame token; their authority is the
 * WebView2 channel plus strict type/request-id correlation in this controller.
 */
export const validateOpencodeHostMessage = (value) => {
  if (!isRecord(value) || value.version !== OPENCODE_FRAME_PROTOCOL_VERSION) return null;

  if (
    value.type === 'opencode.packageStatus'
    && hasExactKeys(value, ['type', 'version', 'requestId', 'agentInstalled', 'ocrInstalled', 'agentBytes', 'ocrBytes'])
    && isValidDesktopRequestId(value.requestId)
    && typeof value.agentInstalled === 'boolean' && typeof value.ocrInstalled === 'boolean'
    && isPackageSize(value.agentBytes)
    && (isPackageSize(value.ocrBytes) || (value.ocrInstalled === false && value.ocrBytes === 0))
  ) {
    return value;
  }

  if (
    value.type === 'opencode.packageProgress'
    && hasExactKeys(value, ['type', 'version', 'requestId', 'stage', 'receivedBytes', 'totalBytes',
      ...(hasOwn(value, 'component') ? ['component'] : [])])
    && (!hasOwn(value, 'component') || isPackageComponent(value.component))
    && isValidDesktopRequestId(value.requestId)
    && ['download', 'extract', 'waiting'].includes(value.stage)
    && isPackageSize(value.totalBytes)
    && Number.isInteger(value.receivedBytes) && value.receivedBytes >= 0 && value.receivedBytes <= value.totalBytes
  ) {
    return value;
  }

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
  onBridgeStatusChange,
  installPackage,
  onPackageStatus,
  onPackageProgress,
  onOcrInstall,
  onFrameStartup,
  onActiveSession,
  getAssistantGrant,
  handshakeTimeoutMs = OPENCODE_FRAME_LIMITS.handshakeTimeoutMs,
  frameHelloTimeoutMs = OPENCODE_FRAME_LIMITS.frameHelloTimeoutMs,
  maxActiveRequests = OPENCODE_FRAME_LIMITS.activeRequests,
  maxRequestsPerMinute = OPENCODE_FRAME_LIMITS.requestsPerMinute,
  maxUploadChunkRequestsPerMinute = OPENCODE_FRAME_LIMITS.uploadChunkRequestsPerMinute,
  maxTotalRequestsPerMinute = OPENCODE_FRAME_LIMITS.totalRequestsPerMinute,
  isMailDraftEnabled,
  isMailSendEnabled,
  searchMailContacts,
  onMailPromptChange,
  onMailSourceRequest,
  onTemplateRequest,
  onMailRequestFailed,
  onPromptObserved,
  now = () => Date.now(),
}) => {
  if (!isValidOpencodeFrameToken(token)) throw new Error('A valid 128-bit OpenCode frame token is required');
  if (typeof getFrameWindow !== 'function') throw new Error('getFrameWindow is required');
  if (typeof postToHost !== 'function') throw new Error('postToHost is required');
  if (installPackage != null && !isPackageComponent(installPackage)) throw new Error('Invalid installation component');
  // The assistant grant is not optional post-V3: an open without it would start the heavyweight
  // isolated runtime with no approved models or egress, which can never serve a request.
  if (typeof getAssistantGrant !== 'function') throw new Error('getAssistantGrant is required');

  const normalizedUserBinding = normalizeOpencodeUserBinding(userBinding);
  // The native instance is the lifecycle authority shared by open/api/cancel/revoke. Lifecycle
  // request ids stay operation-specific correlation ids instead of reusing that value. Every
  // teardown is a revoke: a binding that outlives its controlling frame would be a dangling
  // authority, so the graceful close-without-revoke verb is intentionally never emitted here.
  const instanceId = token;
  const createLifecycleRequestId = (kind) => `${kind}_${generateOpencodeFrameToken()}`;
  const openRequestId = createLifecycleRequestId('open');
  const revokeRequestId = createLifecycleRequestId('revoke');
  const lifecycleRequestIdsValid = [instanceId, openRequestId, revokeRequestId]
    .every(isValidDesktopRequestId)
    && openRequestId !== instanceId
    && revokeRequestId !== instanceId;
  let disposed = false;
  let revokeSent = false;
  let hostContacted = false;
  let handshakeStarted = false;
  let handshakeSettled = false;
  let hostReady = false;
  let handshakeTimer = null;
  let openStartedAt = 0;
  let installingPackage = false;
  let packageStatus = null;
  let ocrAttempt = null;
  let grantRefreshTimer = null;
  // Eager-open state: the handshake may settle before the frame has booted far enough to post
  // its hello, and postMessage never queues for future listeners. The terminal handshake state
  // is latched so a late hello can be answered with an exact replay.
  let frameHelloSeen = false;
  let frameHelloTimer = null;
  let latchedHandshakeFrameState = null;
  const activeRequests = new Map();
  // At most one held mail prompt at a time. The held request sits in activeRequests like
  // any other (so aborts and limits behave uniformly) but is forwarded to the native side
  // only after a trusted top-level approval. The seen/denied key sets are bounded id-only
  // controller memory: exact retries of an approved action pass unmarked without minting
  // new authority, while denied/expired input ids are never forwarded again.
  let mailPrompt = null;
  let mailQuestion = null;
  let mailSourceSession = null;
  const canOfferSource = typeof onMailSourceRequest === 'function';
  const canOfferDraft = typeof onMailPromptChange === 'function';
  const mailSourceKeys = new Set();
  const mailApprovedKeys = new Set();
  const mailDeniedKeys = new Set();
  const MAIL_SEEN_KEY_LIMIT = 8192;
  let requestTimestamps = [];
  let uploadChunkRequestTimestamps = [];
  let totalRequestTimestamps = [];

  const status = (value, detail) => {
    if (typeof onBridgeStatusChange === 'function') onBridgeStatusChange(value, detail);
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

  const canRefreshGrant = () => !disposed && hostContacted && !installingPackage && (!handshakeSettled || hostReady);

  const scheduleAssistantGrantRefresh = (assistantGrant) => {
    clearGrantRefreshTimer();
    const expiresAtMs = Date.parse(assistantGrant.expiresAt);
    const remainingMs = expiresAtMs - now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return;

    grantRefreshTimer = setTimeout(() => {
      grantRefreshTimer = null;
      if (!canRefreshGrant()) return;
      Promise.resolve()
        .then(() => getAssistantGrant())
        .then((rawGrant) => {
          if (!canRefreshGrant()) return;
          const refreshed = normalizeAssistantGrant(rawGrant);
          if (!refreshed) throw new Error('invalid assistant grant');
          // Grant rotation invalidates every snapshot authorization: the desktop host clears
          // pending intents on the same event, so the held prompt must die here first.
          resetHeldPrompts();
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
          if (!canRefreshGrant()) return;
          hostReady = false;
          resetHeldPrompts();
          status('unavailable', 'assistant-grant-failed');
          sendFrame({
            version: OPENCODE_FRAME_PROTOCOL_VERSION,
            type: 'opencode.unavailable',
            token,
            reason: 'assistant-grant-failed',
          });
        });
    }, Math.max(1, Math.floor(remainingMs * 0.8)));
  };

  const sendRevoke = () => {
    if (!hostContacted || revokeSent || !lifecycleRequestIdsValid) return false;
    revokeSent = true;
    return sendHost({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.revoke',
      requestId: revokeRequestId,
      instanceId,
    });
  };

  const emitTerminalUnavailable = (reason) => {
    hostReady = false;
    stopOcr(null, true);
    resetHeldPrompts();
    clearHandshakeTimer();
    latchedHandshakeFrameState = {
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.unavailable',
      token,
      reason,
    };
    status('unavailable', reason);
    sendFrame(latchedHandshakeFrameState);
  };

  const settleUnavailable = (reason) => {
    if (disposed || handshakeSettled) return;
    handshakeSettled = true;
    clearGrantRefreshTimer();
    // Installation belongs to Desktop, not the embedded GUI. Never latch or replay its
    // outcome to the frame: the next open needs a fresh grant and a fresh lifecycle.
    if (reason === 'agent-package-ready' || reason === 'agent-package-failed' || reason === 'agent-package-required') {
      clearHandshakeTimer();
      status('unavailable', reason);
      return;
    }
    emitTerminalUnavailable(reason);
  };

  const expireOpen = () => {
    if (disposed || handshakeSettled) return;
    settleUnavailable(installingPackage ? 'agent-package-failed' : 'handshake-timeout');
    // A late broker bind must not outlive its abandoned lifecycle.
    sendRevoke();
  };

  const clearFrameHelloTimer = () => {
    if (frameHelloTimer !== null) clearTimeout(frameHelloTimer);
    frameHelloTimer = null;
  };

  const noteFrameHello = () => {
    frameHelloSeen = true;
    clearFrameHelloTimer();
    if (latchedHandshakeFrameState !== null) sendFrame({ ...latchedHandshakeFrameState });
  };

  const armFrameHelloWatchdog = () => {
    if (frameHelloSeen || frameHelloTimer !== null) return;
    frameHelloTimer = setTimeout(() => {
      frameHelloTimer = null;
      if (disposed || frameHelloSeen) return;
      // The broker is bound but no frame ever arrived to consume it: leaving the lifecycle
      // bound would run the heavyweight runtime for nobody, so it is revoked exactly once.
      // The latched unavailable state still reaches a frame that boots after the revoke.
      sendRevoke();
      emitTerminalUnavailable('handshake-timeout');
    }, frameHelloTimeoutMs);
  };

  const startHandshake = () => {
    if (handshakeStarted || disposed) return;
    handshakeStarted = true;

    if (!normalizedUserBinding || !lifecycleRequestIdsValid) {
      settleUnavailable('invalid-user-binding');
      return;
    }

    status('connecting', 'grant');
    const user = {
      hubUserId: normalizedUserBinding.hubUserId,
      hubUsername: normalizedUserBinding.hubUsername,
    };
    if (hasOwn(normalizedUserBinding, 'sessionGeneration')) {
      user.sessionGeneration = normalizedUserBinding.sessionGeneration;
    }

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
      if (installPackage) openMessage.installPackage = installPackage;
      // The first native progress report can arrive immediately on open.
      hostContacted = true;
      openStartedAt = now();
      const posted = sendHost(openMessage);
      if (!posted) {
        hostContacted = false;
        settleUnavailable('webview-unavailable');
        return;
      }

      if (!canRefreshGrant()) return;
      if (!handshakeSettled) {
        status('connecting', 'runtime');
        handshakeTimer = setTimeout(expireOpen, handshakeTimeoutMs);
      }
      scheduleAssistantGrantRefresh(assistantGrant);
    };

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

  const forwardRequest = (hostMessage) => {
    const posted = sendHost(hostMessage);

    if (!posted) {
      const active = activeRequests.get(hostMessage.requestId);
      activeRequests.delete(hostMessage.requestId);
      if (mailQuestion?.requestId === hostMessage.requestId) mailQuestion = null;
      if (active?.hostOnly) {
        onMailRequestFailed?.(undefined, active.sessionId);
        return;
      }
      sendSyntheticErrorResponse(
        hostMessage.requestId,
        503,
        'hub.bridge.unavailable',
        'The WebView2 host channel is unavailable.',
      );
    }
    return posted;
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

  // An optional component must never take over the open handshake or receive frame requests.
  const stopOcr = (stage, cancel = false) => {
    const attempt = ocrAttempt;
    if (!attempt) return;
    ocrAttempt = null;
    clearTimeout(attempt.timer);
    if (cancel && attempt.sent) sendHostCancel(attempt.requestId);
    if (!disposed) onOcrInstall?.(stage ? { stage } : null);
  };

  const installOcr = async () => {
    if (disposed || !hostReady || ocrAttempt || !packageStatus?.agentInstalled
      || packageStatus.ocrInstalled || !packageStatus.ocrBytes) return;
    const attempt = { requestId: createLifecycleRequestId('ocr'), sent: false };
    ocrAttempt = attempt;
    onOcrInstall?.({ stage: 'waiting', component: 'ocr' });
    const expire = () => { if (ocrAttempt === attempt) stopOcr('failed', true); };
    attempt.timer = setTimeout(expire, handshakeTimeoutMs);
    try {
      const grant = normalizeAssistantGrant(await getAssistantGrant());
      if (disposed || ocrAttempt !== attempt) return;
      if (!hostReady || !grant) return stopOcr('failed');
      attempt.sent = true;
      const posted = sendHost({
        version: OPENCODE_FRAME_PROTOCOL_VERSION, type: 'opencode.installOcr', instanceId,
        requestId: attempt.requestId, grant: grant.grant, expiresAt: grant.expiresAt,
      });
      if (!posted && ocrAttempt === attempt) stopOcr('failed');
    } catch {
      if (ocrAttempt === attempt) stopOcr('failed');
    }
  };

  const isBrokeredUploadChunk = (message) => (
    message.method === 'POST' && message.path.startsWith('/api/hub-documents/upload?')
  );

  const acceptRateLimitedRequest = (message) => {
    const current = now();
    const prune = (timestamps) => timestamps.filter((timestamp) => current - timestamp < 60_000);
    const totalKept = prune(totalRequestTimestamps);
    const uploadChunk = isBrokeredUploadChunk(message);
    const bucketKept = prune(uploadChunk ? uploadChunkRequestTimestamps : requestTimestamps);
    const bucketLimit = uploadChunk ? maxUploadChunkRequestsPerMinute : maxRequestsPerMinute;
    const accepted = totalKept.length < maxTotalRequestsPerMinute && bucketKept.length < bucketLimit;

    if (accepted) {
      totalKept.push(current);
      bucketKept.push(current);
    }

    totalRequestTimestamps = totalKept;
    if (uploadChunk) {
      uploadChunkRequestTimestamps = bucketKept;
    } else {
      requestTimestamps = bucketKept;
    }
    return accepted;
  };

  const notifyMailPrompt = (info) => {
    if (canOfferDraft) onMailPromptChange(info);
  };

  const cancelMailPrompt = () => {
    mailQuestion = null;
    const prompt = mailPrompt;
    if (!prompt) return;
    mailPrompt = null;
    clearTimeout(prompt.timer);
    mailDeniedKeys.add(prompt.key);
    if (!prompt.followUp) activeRequests.delete(prompt.info.requestId);
    if (!disposed && !prompt.followUp) {
      sendSyntheticErrorResponse(
        prompt.info.requestId,
        403,
        'hub.bridge.mail-cancelled',
        'Поручение на черновик письма отменено.',
      );
    }
    notifyMailPrompt(null);
  };

  // A picker is a best-effort notification, never a held request or an approval.
  const notifyMailSource = (request) => {
    mailSourceSession = request?.sessionId ?? null;
    try {
      Promise.resolve(onMailSourceRequest(request)).catch(() => {});
    } catch {
      // A synchronous UI failure must not affect the ordinary relay either.
    }
  };

  const templates = createTemplatePrompt({
    instanceId, notify: onTemplateRequest, now,
    ready: () => hostReady && !disposed,
    randomId: generateOpencodeFrameToken,
    accept: (request) => activeRequests.size < maxActiveRequests && acceptRateLimitedRequest(request),
    sendHost, cancelHost: sendHostCancel, forward: forwardRequest,
    reject: (id, reason) => {
      activeRequests.delete(id);
      if (!disposed) sendSyntheticErrorResponse(id, 409, 'hub.bridge.template-cancelled', reason);
    },
  });

  // Only the portal can initiate this bounded local lookup. Do not forward
  // history to the frame, cache it, or issue another model request.
  const readDocumentMail = async (receipt) => {
    if (disposed || !hostReady || receipt?.instanceId !== instanceId || !receipt.receiptId
      || !/^ses_[A-Za-z0-9]{26}$/.test(receipt.sessionId) || activeRequests.size >= maxActiveRequests) return null;
    const requestId = createLifecycleRequestId('req');
    const request = {
      version: OPENCODE_FRAME_PROTOCOL_VERSION, type: 'opencode.apiRequest', requestId, instanceId,
      method: 'GET', path: `/api/session/${receipt.sessionId}/message?limit=${DOCUMENT_HISTORY_LIMIT}&order=desc`,
    };
    if (activeRequests.has(requestId) || !acceptRateLimitedRequest(request)) return null;
    return new Promise((resolve) => {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let bytes = 0;
      let text = '';
      let started = false;
      const finish = (value, cancel = false) => {
        clearTimeout(timer);
        activeRequests.delete(requestId);
        if (cancel) sendHostCancel(requestId);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null, true), 3000);
      const consumeHistory = (message) => {
        try {
          if (message.type === 'opencode.responseStart' && !started && message.status === 200) {
            started = true;
            return;
          }
          if (message.type === 'opencode.responseData' && started) {
            const chunk = atob(message.dataBase64);
            bytes += chunk.length;
            if (bytes > 512 * 1024) return finish(null, true);
            text += decoder.decode(Uint8Array.from(chunk, (c) => c.charCodeAt(0)), { stream: true });
            return;
          }
          if (message.type === 'opencode.responseEnd' && started) {
            return finish(documentMailSuggestion(JSON.parse(text + decoder.decode()), receipt));
          }
        } catch { /* Optional suggestion: an invalid or incomplete reply leaves the form empty. */ }
        finish(null, message.type !== 'opencode.error' && message.type !== 'opencode.responseEnd');
      };
      activeRequests.set(requestId, { hostOnly: true, consumeHistory, cancelHistory: () => finish(null, true) });
      if (!sendHost(request)) finish(null);
    });
  };

  const resetHeldPrompts = () => {
    for (const request of activeRequests.values()) request.cancelHistory?.();
    templates.cancel();
    if (mailSourceSession) notifyMailSource(null);
    cancelMailPrompt();
  };

  const holdMailPrompt = (candidate, hostMessage, key, followUp = false) => {
    const prompt = {
      hostMessage,
      info: Object.freeze({
        requestId: hostMessage.requestId, instanceId, recipient: candidate.recipient, text: candidate.text,
        sessionId: candidate.sessionId,
        ...(candidate.contactName ? { contactName: candidate.contactName } : {}),
        ...(candidate.preview ? { preview: candidate.preview, inputId: candidate.inputId } : {}),
      }),
      key,
      followUp,
      session: candidate.sessionId,
      body: candidate.body,
      deadline: now() + 45_000,
      timer: null,
    };
    mailPrompt = prompt;
    // The stock bridge response-header timeout is 60s; settle before it.
    prompt.timer = setTimeout(() => {
      if (mailPrompt === prompt) cancelMailPrompt();
    }, 45_000);
    notifyMailPrompt(prompt.info);
  };

  const trackQuestion = (input, requestId, addressedRecipient = null) => {
    const key = `${input.sessionId}:${input.inputId}`;
    const deadline = now() + 180_000;
    const named = !addressedRecipient && searchMailContacts && isMailSendEnabled?.() && namedMailRecipient(input.text);
    const finish = (recipient, preview, contactName) => {
      mailQuestion = null;
      if (!recipient || mailPrompt || now() >= deadline || !isMailDraftEnabled?.()
        || mailApprovedKeys.has(key) || mailDeniedKeys.has(key)
        || mailApprovedKeys.size + mailDeniedKeys.size >= MAIL_SEEN_KEY_LIMIT) return true;
      if (isMailSendEnabled?.() && wantsMailSend(input.text)) {
        if (preview) {
          holdMailPrompt({ ...input, recipient, preview, contactName }, { requestId: createLifecycleRequestId('req') }, key, true);
        } else {
          onMailRequestFailed?.(undefined, input.sessionId);
        }
        return true;
      }
      const text = `Подготовь письмо на ${recipient}:\n${input.text}`;
      if (text.length > 16_000 || utf8Length(text) > 16 * 1024) return true;
      const body = { id: `msg_${generateOpencodeFrameToken().slice(0, 26)}`, text };
      holdMailPrompt({ recipient, text, body, sessionId: input.sessionId }, {
        version: OPENCODE_FRAME_PROTOCOL_VERSION,
        type: 'opencode.apiRequest',
        requestId: createLifecycleRequestId('req'),
        instanceId,
        method: 'POST',
        path: `/api/session/${input.sessionId}/prompt`,
        headers: { 'content-type': 'application/json' },
      }, key, true);
      return true;
    };
    const consume = watchMailQuestion(input, (recipient, preview, issue) => {
      if ((issue === 'content-conflict' || issue === 'preview-invalid') && isMailSendEnabled?.() && wantsMailSend(input.text)) {
        mailQuestion = null;
        onMailRequestFailed?.(issue, input.sessionId);
        return true;
      }
      if (!named || recipient || !preview?.proposed) return finish(recipient, preview);
      const pending = mailQuestion;
      pending.consume = () => {};
      // Keep the observation cancellable on a new prompt, reconnect, or grant rotation.
      Promise.resolve().then(() => searchMailContacts(named)).then((rows) => {
        if (pending !== mailQuestion) return;
        const contact = uniqueMailContact(named, rows);
        if (contact?.recipient !== preview.proposed || input.text.toLowerCase().includes(contact.recipient)) {
          mailQuestion = null;
          onMailRequestFailed?.(undefined, input.sessionId);
          return;
        }
        finish(contact.recipient, Object.freeze({ subject: preview.subject, body: preview.body }), contact.name);
      }).catch(() => {
        if (pending !== mailQuestion) return;
        mailQuestion = null;
        onMailRequestFailed?.(undefined, input.sessionId);
      });
      return true;
    }, addressedRecipient, named);
    mailQuestion = { consume, deadline, session: input.sessionId, requestId };
  };

  const decideMailPrompt = (info, allowed) => {
    const prompt = mailPrompt;
    // Reference comparison first: a stale React callback or a reused request id can never
    // match, because the info object identity is unique per held prompt.
    if (!prompt || !info || prompt.info !== info) return false;
    const stillValid = !disposed
      && hostReady
      && (prompt.followUp || activeRequests.has(info.requestId))
      && info.instanceId === instanceId
      && now() < prompt.deadline
      && isMailDraftEnabled?.() === true;
    if (info.preview) {
      // Consume the preview synchronously. It must never mint a mailDraftOnce
      // marker, trigger a second model turn, or relay any decision to the iframe.
      const confirmed = allowed === true && stillValid && isMailSendEnabled?.() === true;
      cancelMailPrompt();
      return confirmed;
    }
    if (allowed === true && stillValid) {
      if (prompt.followUp && (activeRequests.has(info.requestId) || activeRequests.size >= maxActiveRequests
        || !acceptRateLimitedRequest(prompt.hostMessage))) {
        cancelMailPrompt();
        onMailRequestFailed?.(undefined, prompt.session);
        return false;
      }
      clearTimeout(prompt.timer);
      mailPrompt = null;
      mailApprovedKeys.add(prompt.key);
      notifyMailPrompt(null);
      if (prompt.followUp) {
        activeRequests.set(info.requestId, { phase: 'requested', hostOnly: true, sessionId: prompt.session });
      }
      // The canonical re-encode is critical: JavaScript object key order is fixed at parse
      // time, so the exact parsed/displayed snapshot — never the source bytes, which may
      // carry duplicate keys the .NET side would interpret differently — crosses the bridge.
      forwardRequest({
        ...prompt.hostMessage,
        mailDraftOnce: true,
        bodyBase64: encodeUtf8Base64(JSON.stringify(prompt.body)),
      });
      return true;
    }

    cancelMailPrompt();
    return false;
  };

  const handleFrameRequest = (message) => {
    // Count every schema-valid request before doing any potentially amplifying work. A rejected
    // request receives one small terminal error frame: silently dropping it would leave the stock
    // bridge occupied until its own response-header timeout and turn throttling into a retry storm.
    if (!acceptRateLimitedRequest(message)) {
      sendFrame({
        version: OPENCODE_FRAME_PROTOCOL_VERSION,
        type: 'opencode.responseEnd',
        token,
        requestId: message.requestId,
        error: {
          code: 'hub.bridge.request-limit',
          message: 'Too many OpenCode bridge requests in the current rolling minute.',
        },
      });
      return;
    }

    if (!hostReady) {
      sendSyntheticErrorResponse(
        message.requestId,
        503,
        'hub.bridge.unavailable',
        'The OpenCode local runtime bridge is not ready.',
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
      sessionEvents: message.method === 'GET' && message.path === '/api/event',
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

    // A direct interrupt for the same session clears the held submission synchronously:
    // the SSE terminal event may be delayed or absent while the user's escape is final.
    if (message.method === 'POST') {
      const interrupt = /^\/api\/session\/(ses_[A-Za-z0-9]{26})\/interrupt(?:\?|$)/.exec(message.path);
      if (interrupt) templates.interrupt(interrupt[1]);
      if (interrupt && interrupt[1] === mailSourceSession) notifyMailSource(null);
      if (interrupt && interrupt[1] === (mailPrompt || mailQuestion)?.session) cancelMailPrompt();
    }

    const mailEnabled = (canOfferSource || canOfferDraft) && isMailDraftEnabled?.() === true;
    const composer = (onTemplateRequest || mailEnabled) ? plainComposerInput(message) : null;
    if (!mailPrompt && templates.offer(composer, hostMessage)) {
      if (mailSourceSession) notifyMailSource(null);
      mailQuestion = null;
      return;
    }
    const plain = mailEnabled ? composer : null;
    const source = canOfferSource && mailSourceRequest(plain);
    const input = canOfferDraft && !source ? plain : null;
    const candidate = mailPromptCandidate(input);
    if (message.method === 'POST' && /\/prompt(?:\?|$)/.test(message.path)) {
      if (typeof onPromptObserved === 'function') {
        try {
          // Structured-send review data: the strict composer shape means only genuine
          // human turns (never automation, queue or file-carrying submissions) become
          // observations. Best-effort annotation — a failure here must never decide
          // anything about the relay itself.
          const observed = plainComposerInput(message);
          if (observed) onPromptObserved({ sessionId: observed.sessionId, inputId: observed.inputId, text: observed.text });
        } catch { /* observation is best-effort */ }
      }
      const sourceKey = source && `${source.sessionId}:${source.inputId}`;
      // Replays are normal transport requests, not new UI turns.
      if (source && mailSourceKeys.has(sourceKey)) {
        forwardRequest(hostMessage);
        return;
      }
      if (mailSourceSession) notifyMailSource(null);
      mailQuestion = null;
      if (mailPrompt?.followUp) cancelMailPrompt();
      if (source) {
        const posted = forwardRequest(hostMessage);
        if (posted && !disposed && isMailSendEnabled?.() === true && mailSourceKeys.size < MAIL_SEEN_KEY_LIMIT) {
          mailSourceKeys.add(sourceKey);
          notifyMailSource(source);
        }
        return;
      }
      if (input && !mailPrompt && isMailSendEnabled?.() && wantsMailSend(input.text)
        && (candidate || canAskMailRecipient(input.text))) {
        trackQuestion(input, message.requestId, candidate?.recipient);
        forwardRequest(hostMessage);
        return;
      }
      if (input && !candidate && !mailPrompt && canAskMailRecipient(input.text)) trackQuestion(input, message.requestId);
    }
    if (candidate) {
      const key = `${candidate.sessionId}:${candidate.inputId}`;
      if (mailDeniedKeys.has(key)) {
        // Denial or expiry is terminal for the input id, including automatic stock retries.
        activeRequests.delete(message.requestId);
        sendSyntheticErrorResponse(message.requestId, 403, 'hub.bridge.mail-cancelled', 'Поручение на черновик письма отменено.');
        return;
      }

      if (mailApprovedKeys.has(key)) {
        // Exact automatic retry of an already approved action passes unmarked; the native
        // side is idempotent for the same input id and no new authority is ever added here.
        forwardRequest(hostMessage);
        return;
      }

      if (mailPrompt) {
        activeRequests.delete(message.requestId);
        sendSyntheticErrorResponse(message.requestId, 409, 'hub.bridge.permission-busy', 'Сначала завершите предыдущее поручение.');
        return;
      }

      if (mailApprovedKeys.size + mailDeniedKeys.size >= MAIL_SEEN_KEY_LIMIT) {
        // Bounded id memory: new candidates fail closed, ordinary traffic passes.
        activeRequests.delete(message.requestId);
        sendSyntheticErrorResponse(message.requestId, 429, 'hub.bridge.permission-busy', 'Откройте ассистент заново, чтобы подготовить черновик.');
        return;
      }

      holdMailPrompt(candidate, hostMessage, key);
      return;
    }

    forwardRequest(hostMessage);
  };

  const endMailObservation = (requestId, active) => {
    if (active?.sessionEvents && mailPrompt?.followUp) cancelMailPrompt();
    if (active?.sessionEvents || requestId === mailQuestion?.requestId) mailQuestion = null;
  };

  const handleFrameAbort = (message) => {
    if (templates.owns(message.requestId)) {
      templates.cancel();
      return;
    }
    if (mailPrompt && mailPrompt.info.requestId === message.requestId) {
      // The held request never reached the native side: nothing to cancel there, but the
      // input id is spent — an automatic retry of the same action must not re-prompt.
      cancelMailPrompt();
      return;
    }
    const active = activeRequests.get(message.requestId);
    if (active?.hostOnly) return;
    endMailObservation(message.requestId, active);
    if (!activeRequests.delete(message.requestId)) return;
    sendHostCancel(message.requestId);
  };

  const handleResponseStart = (message) => {
    const active = activeRequests.get(message.requestId);
    if (!active || active.phase !== 'requested') return;

    active.phase = 'started';
    active.responseBytes = 0;
    active.eventStream = String(message.headers['content-type'] || '').toLowerCase().includes('text/event-stream');
    if (message.status >= 300) {
      if (message.requestId === mailQuestion?.requestId) mailQuestion = null;
      if (active.hostOnly) onMailRequestFailed?.(undefined, active.sessionId);
    }
    if (active.hostOnly) return;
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
    if (active.hostOnly) return;
    if (active.sessionEvents && active.eventStream && mailQuestion) {
      mailQuestion.streamId ??= message.requestId;
      if (now() >= mailQuestion.deadline || mailQuestion.streamId !== message.requestId) mailQuestion = null;
      else mailQuestion.consume(message.dataBase64);
    }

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
    const active = activeRequests.get(message.requestId);
    if (active?.sessionEvents) endMailObservation(message.requestId, active);
    if (!activeRequests.delete(message.requestId) || active.hostOnly) return;
    sendFrame({
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.responseEnd',
      token,
      requestId: message.requestId,
      error: null,
    });
  };

  const beginPackageInstall = (elapsed) => {
    if (installingPackage) return;
    installingPackage = true;
    clearGrantRefreshTimer();
    clearHandshakeTimer();
    handshakeTimer = setTimeout(expireOpen, OPENCODE_FRAME_LIMITS.packageTimeoutMs - elapsed);
  };

  const handleOpenMessage = (message) => {
    if (!hostContacted || handshakeSettled || message.requestId !== openRequestId) return;
    // Also enforce the deadline if WebView2 has throttled background timers.
    const elapsed = Math.max(0, now() - openStartedAt);
    if (elapsed >= (installingPackage ? OPENCODE_FRAME_LIMITS.packageTimeoutMs : handshakeTimeoutMs)) {
      expireOpen();
      return;
    }
    if (message.type === 'opencode.packageStatus') {
      if (packageStatus || installingPackage) return;
      packageStatus = message;
      if (installPackage) beginPackageInstall(elapsed);
      onPackageStatus?.(message);
      return;
    }
    if (message.type === 'opencode.packageProgress') {
      if (packageStatus) {
        if (!installPackage || message.component !== installPackage) return;
      } else {
        // Older Desktop versions report a single bundled download with no status or component.
        if (installPackage || hasOwn(message, 'component')) return;
        beginPackageInstall(elapsed);
      }
      onPackageProgress?.(message);
      return;
    }
    if (message.type === 'opencode.error') {
      if (message.code === 'agent-package-ready' && Boolean(packageStatus) !== Boolean(installPackage)) {
        settleUnavailable('agent-package-failed');
        return;
      }
      settleUnavailable(message.code);
      return;
    }
    // An installation cannot bind the old grant, even if a late openResult arrives.
    if (installingPackage || installPackage) {
      expireOpen();
      return;
    }
    if (packageStatus?.agentInstalled === false) return;
    if (message.type === 'opencode.openResult' && message.status === 'bound') {
      handshakeSettled = true;
      hostReady = true;
      clearHandshakeTimer();
      latchedHandshakeFrameState = {
        version: OPENCODE_FRAME_PROTOCOL_VERSION,
        type: 'opencode.ready',
        token,
      };
      status('ready');
      sendFrame(latchedHandshakeFrameState);
      armFrameHelloWatchdog();
      return;
    }

    settleUnavailable('bind-rejected');
  };

  const handleHostError = (message) => {
    const active = activeRequests.get(message.requestId);
    endMailObservation(message.requestId, active);
    if (active?.hostOnly) onMailRequestFailed?.(undefined, active.sessionId);
    if (!activeRequests.delete(message.requestId) || active.hostOnly) return;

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

      if (message.type === 'opencode.activeSession') {
        onActiveSession?.(message.sessionId);
        return;
      }

      if (message.type === 'opencode.hello') {
        noteFrameHello();
        // A consumer that never calls start() keeps the historical hello-triggered open; with
        // an eager start the handshake is already in flight or settled, and the latched state
        // replay inside noteFrameHello is what the freshly booted frame actually needs.
        startHandshake();
        return;
      }

      if (message.type === 'opencode.startup' || message.type === 'opencode.startupHandoffApplied') {
        if (typeof onFrameStartup === 'function') onFrameStartup(message);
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
      if (ocrAttempt?.sent && message.requestId === ocrAttempt.requestId) {
        if (message.type === 'opencode.packageProgress' && message.component === 'ocr'
          && message.totalBytes === packageStatus.ocrBytes) {
          if (!ocrAttempt.started) {
            ocrAttempt.started = true;
            clearTimeout(ocrAttempt.timer);
            ocrAttempt.timer = setTimeout(() => stopOcr('failed', true), OPENCODE_FRAME_LIMITS.packageTimeoutMs);
          }
          onOcrInstall?.(message);
        } else if (message.type === 'opencode.error') {
          if (message.code === 'agent-package-ready') {
            packageStatus = { ...packageStatus, ocrInstalled: true };
            stopOcr('ready');
          } else {
            stopOcr(message.code === 'bridge-message-invalid' ? 'unsupported' : 'failed');
          }
        }
        return;
      }
      const history = activeRequests.get(message.requestId)?.consumeHistory;
      if (history) return history(message);
      if (templates.consume(message)) return;

      if (message.type === 'opencode.openResult' || message.type === 'opencode.packageProgress'
        || message.type === 'opencode.packageStatus'
        || (message.type === 'opencode.error' && !hostReady)) {
        handleOpenMessage(message);
        return;
      }

      if (message.type === 'opencode.revokeResult' || message.type === 'opencode.cancelResult') {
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

    start() {
      // Eager open: the grant fetch and native bind do not depend on anything the frame
      // produces, so waiting for the frame hello only serializes multi-second iframe boot
      // ahead of multi-second broker startup. Starting here overlaps the two; every frame
      // directed state is latched and replayed when the hello eventually arrives.
      startHandshake();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      stopOcr(null);
      resetHeldPrompts();
      clearHandshakeTimer();
      clearGrantRefreshTimer();
      clearFrameHelloTimer();
      activeRequests.clear();

      sendRevoke();
    },

    // The draft typed into the host startup surface, handed to the stock composer once it is painted.
    sendStartupHandoff({ handoffId, text, focus }) {
      if (disposed || !isValidStartupHandoffId(handoffId) || typeof text !== 'string'
        || text.length > OPENCODE_STARTUP_DRAFT_CHARS || typeof focus !== 'boolean') return false;
      return sendFrame({
        version: OPENCODE_FRAME_PROTOCOL_VERSION,
        type: 'opencode.startupHandoff',
        token,
        handoffId,
        text,
        focus,
      });
    },

    installOcr,
    cancelOcr: () => stopOcr(null, true),
    decideMailPrompt,
    readDocumentMail,
    decideTemplate: templates.decide,
    activeRequestCount: () => activeRequests.size,
    isHostReady: () => !disposed && hostReady,
  };
};

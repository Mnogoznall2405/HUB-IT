/* global TextEncoder, TextDecoder, URL, Buffer, atob, btoa, clearTimeout, setTimeout */
import {
  DOCUMENT_HISTORY_LIMIT, decodePromptBody, documentMailSuggestion, mailSourceRequest, plainComposerInput, uploadedComposerInput,
} from './opencodeMailPrompt';
import {
  createOpencodeHistorySync, HistoryConflictError, HUB_DEFAULT_AGENT, projectSessionDefaults, PromptSizeError,
  isPromptPost, isHistorySessionId, latestTaskReply, PROMPT_BODY_BYTES, PROMPT_TEXT_BYTES,
} from './opencodeHistory';
import { MAIL_MATCH_PENDING, confirmedActionPrompt, continuationDecision, createMailUploads, matchMailUploadTurn } from './opencodeMailUploads';
import { createTemplatePrompt } from './opencodeTemplatePrompt';
import { isLocalHistoryDocument } from '../api/assistantDocumentTransfer';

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
// Keep one extra code unit so oversized pasted text cannot become a valid
// 128 KiB submission by being silently shortened to the limit at startup.
export const OPENCODE_STARTUP_DRAFT_CHARS = PROMPT_TEXT_BYTES + 1;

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
      || isValidBase64(value.bodyBase64, isPromptPost(value) ? PROMPT_BODY_BYTES : OPENCODE_FRAME_LIMITS.requestBodyBytes, true)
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

const encodeBytesBase64 = (bytes) => {
  if (typeof btoa !== 'function') {
    if (typeof Buffer === 'undefined') throw new Error('base64 encoding is unavailable');
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
};

const cancelRequestId = (targetRequestId) => `cancel_${targetRequestId}`;

// Shared-runtime upload gate: exact literal chunk shape of the stock GUI's brokered
// document upload. Detection is case-insensitive so an alternative spelling can never
// slip past the approval, but only the byte-exact literal is ever forwarded.
const SHARED_UPLOAD_PATH = '/api/hub-documents/upload';
const SHARED_UPLOAD_CHUNK_PATTERN = /^\/api\/hub-documents\/upload\?id=([a-f0-9]{32})&ext=([a-z]{1,10})&last=([01])$/;
const SHARED_UPLOAD_TOTAL_BYTES = 8 * 1024 * 1024;
const SHARED_UPLOAD_HELD_MS = 45_000;
const SHARED_UPLOAD_CHAIN_MS = 120_000;

// Shared-runtime host actions are brokered only by this trusted document, never by
// the frame: any frame-originated spelling of the document/mail host surface is a
// hard deny with no outbound traffic. The exact-case upload literal is excluded here
// because the approval gate below owns its spelling validation.
const isSharedHostActionPath = (path) => {
  const pathOnly = String(path).split('?')[0];
  const lowered = pathOnly.toLowerCase();
  if (lowered.endsWith('/hub-export') || lowered.endsWith('/hub-document')) return true;
  return lowered.startsWith('/api/hub-documents/') && pathOnly !== SHARED_UPLOAD_PATH;
};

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
  onSharedOpenTimeout = null,
  handshakeTimeoutMs = OPENCODE_FRAME_LIMITS.handshakeTimeoutMs,
  frameHelloTimeoutMs = OPENCODE_FRAME_LIMITS.frameHelloTimeoutMs,
  maxActiveRequests = OPENCODE_FRAME_LIMITS.activeRequests,
  maxRequestsPerMinute = OPENCODE_FRAME_LIMITS.requestsPerMinute,
  maxUploadChunkRequestsPerMinute = OPENCODE_FRAME_LIMITS.uploadChunkRequestsPerMinute,
  maxTotalRequestsPerMinute = OPENCODE_FRAME_LIMITS.totalRequestsPerMinute,
  isMailDraftEnabled,
  isMailSendEnabled,
  isDocumentDraftEnabled,
  onMailSourceRequest,
  onTemplateRequest,
  isForeground = () => true,
  submittedSessions = new Set(),
  onPromptObserved,
  onUploadTurnViewed,
  onSessionActivity,
  onSharedUploadRequest,
  getStagedAttachment,
  onStagedForwarded,
  shared = false,
  resumedFrame = null,
  localHistoryOnly = false,
  historyApi = null,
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
  let frameHelloSeen = Boolean(shared && resumedFrame);
  let frameHelloTimer = null;
  let latchedHandshakeFrameState = null;
  const activeRequests = new Map();
  let lastPromptAt = -Infinity;
  // Bounded id-only controller memory for offered mail source selections: exact replays
  // of an already offered selection pass as ordinary transport requests, not new UI turns.
  let mailSourceSession = null;
  const canOfferSource = typeof onMailSourceRequest === 'function';
  const mailSourceKeys = new Set();
  const MAIL_SEEN_KEY_LIMIT = 8192;
  let requestTimestamps = [];
  let uploadChunkRequestTimestamps = [];
  let totalRequestTimestamps = [];
  // Shared upload approval: the first chunk of a frame-initiated document upload is
  // held inside activeRequests without a single byte reaching the host until the
  // trusted portal decision. The approved chain is then bounded to the same id+ext,
  // two minutes and 8 MiB in total, and forgotten when its last chunk is forwarded.
  const uploadGateEnabled = typeof onSharedUploadRequest === 'function';
  let heldUpload = null;
  let uploadChain = null;
  let sessionRevision = 0;
  let reportedSession = shared ? resumedFrame?.sessionId : undefined;
  let uploadRefreshSession = null;
  const editedUploads = new Map();
  const directAttempts = new Set();
  const continued = new Set();
  const confirmations = new Set();
  let userGeneration = 0;
  // Ephemeral approved-upload memory for the structured mail surface: shared-runtime
  // controllers only, never the local archive. Bytes are exactly the approved chunks.
  const mailUploads = shared && !localHistoryOnly ? createMailUploads(now) : null;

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

  const scheduleAssistantGrantRefresh = (assistantGrant, retry = 0) => {
    clearGrantRefreshTimer();
    const expiresAtMs = Date.parse(assistantGrant.expiresAt);
    const remainingMs = expiresAtMs - now();

    // A bounded read-only archive lookup never rotates the grant: the interaction ends
    // at the earlier of the grant expiry and a two-minute ceiling, with a revoke. An
    // already expired grant ends it immediately — a sleeping tab must never keep
    // displaying archive content past the boundary.
    if (localHistoryOnly) {
      const ceiling = Number.isFinite(remainingMs) ? Math.floor(remainingMs) : 0;
      grantRefreshTimer = setTimeout(() => {
        grantRefreshTimer = null;
        if (disposed) return;
        status('unavailable', 'assistant-grant-expired');
        disposeController();
      }, Math.max(1, Math.min(ceiling, 2 * 60 * 1000)));
      return;
    }

    const expired = () => !Number.isFinite(expiresAtMs) || now() >= expiresAtMs;
    const stop = () => {
      if (!canRefreshGrant()) return;
      handshakeSettled = true;
      clearGrantRefreshTimer();
      emitTerminalUnavailable('assistant-grant-failed');
      sendRevoke();
    };
    if (expired()) { stop(); return; }

    grantRefreshTimer = setTimeout(() => {
      grantRefreshTimer = null;
      if (!canRefreshGrant()) return;
      if (expired()) { stop(); return; }
      // A stalled HTTP call must not keep an expired frame authorised.
      grantRefreshTimer = setTimeout(stop, Math.max(1, expiresAtMs - now()));
      Promise.resolve()
        .then(() => getAssistantGrant())
        .then((rawGrant) => {
          if (!canRefreshGrant()) return;
          const refreshed = normalizeAssistantGrant(rawGrant);
          if (expired() || !refreshed || Date.parse(refreshed.expiresAt) <= now()) {
            stop();
            return;
          }
          // Grant rotation invalidates every snapshot authorization: the desktop host clears
          // pending intents on the same event, so the held prompt must die here first.
          resetHeldPrompts();
          const sent = sendHost({
            version: OPENCODE_FRAME_PROTOCOL_VERSION,
            type: 'opencode.grant',
            requestId: createLifecycleRequestId('grant'),
            instanceId,
            grant: refreshed.grant,
            expiresAt: refreshed.expiresAt,
          });
          if (!sent) { stop(); return; }
          scheduleAssistantGrantRefresh(refreshed);
        })
        .catch((error) => {
          if (!canRefreshGrant()) return;
          const temporary = [408, 500, 502, 503, 504].includes(error?.response?.status)
            || ['ERR_NETWORK', 'ETIMEDOUT', 'ECONNABORTED'].includes(error?.code);
          if (temporary && retry < 3 && expiresAtMs - now() > 1000 * (2 ** retry) + 500) {
            scheduleAssistantGrantRefresh(assistantGrant, retry + 1);
          } else {
            stop();
          }
        });
    }, retry ? 1000 * (2 ** (retry - 1)) : Math.max(1, Math.floor(remainingMs * 0.8)));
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
    if (shared && !installingPackage && !installPackage && onSharedOpenTimeout) {
      sendRevoke();
      onSharedOpenTimeout();
      return;
    }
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
      if (!assistantGrant || Date.parse(assistantGrant.expiresAt) <= now()) {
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

  const postRequest = (hostMessage) => {
    const posted = sendHost(hostMessage);

    if (posted && !localHistoryOnly && hostMessage.method === 'POST') {
      const match = /^\/api\/session\/(ses_[a-zA-Z0-9]{26})\/prompt(?:\?|$)/.exec(hostMessage.path);
      if (match) {
        submittedSessions.add(match[1]);
        lastPromptAt = now();
        const entry = activeRequests.get(hostMessage.requestId);
        if (entry) entry.pendingPrompt = true;
      }
    }
    if (posted && shared && !localHistoryOnly && !disposed && hostMessage.method === 'POST' && onSessionActivity) {
      const match = /^\/api\/session\/(ses_[a-zA-Z0-9]{26})\/(view|prompt)(?:\?|$)/.exec(hostMessage.path);
      if (match && match[1] === reportedSession) {
        try { onSessionActivity({ sessionId: match[1], kind: match[2] }); } catch { /* Invalidation never decides relay delivery. */ }
      }
    }

    if (!posted) {
      breakUploadChain(hostMessage.requestId);
      activeRequests.delete(hostMessage.requestId);
      sendSyntheticErrorResponse(
        hostMessage.requestId,
        503,
        'hub.bridge.unavailable',
        'The WebView2 host channel is unavailable.',
      );
    }
    return posted;
  };

  // The one async boundary in the relay: a NEW visible prompt on a synced runtime is
  // admitted into the shared transcript before it is posted exactly once. Without a
  // history coordinator the post is fully synchronous, exactly as before. Conflict
  // and synchronization failures are synthetic terminal responses - never a silent
  // drop, never a fallback into another runtime, never a second execution.
  const forwardRequest = (hostMessage, onPosted) => {
    const notify = (posted) => {
      if (typeof onPosted === 'function') {
        try { onPosted(posted); } catch { /* caller presentation never decides relay delivery */ }
      }
    };
    const promptTarget = historySync && hostMessage.method === 'POST'
      ? /^\/api\/session\/(ses_[A-Za-z0-9]{26})\/prompt(?:\?|$)/.exec(hostMessage.path)
      : null;
    if (!promptTarget) {
      const posted = postRequest(hostMessage);
      notify(posted);
      return posted;
    }
    const sessionId = promptTarget[1];
    const admissionEntry = activeRequests.get(hostMessage.requestId);
    const admissionPending = () => hostReady && !disposed && historyApi.current()
      && activeRequests.get(hostMessage.requestId) === admissionEntry
      && (!admissionEntry?.continuationGuard || admissionEntry.continuationGuard());
    const failAdmission = (kind, detail) => {
      if (!admissionPending()) {
        if (admissionEntry?.continuationGuard) notify(false);
        return;
      }
      activeRequests.delete(hostMessage.requestId);
      if (!disposed && !admissionEntry?.hostOnly) {
        if (kind === 'size') {
          sendSyntheticErrorResponse(hostMessage.requestId, 413, 'hub.bridge.prompt-too-large', detail);
        } else if (kind === 'conflict') {
          sendSyntheticErrorResponse(
            hostMessage.requestId,
            409,
            'hub.bridge.history-conflict',
            'В этом диалоге уже выполняется запрос. Дождитесь ответа.',
          );
        } else {
          sendSyntheticErrorResponse(
            hostMessage.requestId,
            503,
            'hub.bridge.history-unavailable',
            'Не удалось синхронизировать историю. Повторите попытку.',
          );
        }
      }
      notify(false);
    };
    const body = decodePromptBody(hostMessage);
    if (!body || typeof body.id !== 'string' || !/^msg_[A-Za-z0-9]{1,60}$/.test(body.id)) {
      failAdmission('unavailable');
      return false;
    }
    const admission = async () => {
      let prepared;
      try {
        prepared = await historySync.prepareSubmission(sessionId, body, admissionPending, admissionEntry?.expectedInputId);
      } catch (error) {
        // No prompt POST has been attempted. A fresh history read can retry
        // admission. If a reservation actually landed, its unique id wins.
        if (admissionEntry?.continuationCard) continued.delete(admissionEntry.continuationCard);
        if (error instanceof PromptSizeError) {
          failAdmission('size', error.message);
        } else if (error instanceof HistoryConflictError) {
          failAdmission('conflict');
        } else if (admissionEntry?.continuationGuard || !(error instanceof Error && error.message === 'stale')) {
          failAdmission('unavailable');
        }
        return;
      }
      // Identity, readiness and account are re-proven after the awaits: an aborted,
      // replaced or suspended request is never posted, and the definite cancellation
      // settles the reservation empty exactly once instead of leaking a pending turn.
      if (!admissionPending()) {
        historySync.settleEmpty(sessionId, body.id);
        notify(false);
        return;
      }
      const forwardMessage = prepared.body === body
        ? hostMessage
        : { ...hostMessage, bodyBase64: encodeUtf8Base64(JSON.stringify(prepared.body)) };
      const posted = postRequest(forwardMessage);
      if (posted) {
        admissionEntry.admittedPrompt = { sessionId, inputId: body.id };
        historySync.trackSubmission(sessionId, body.id, prepared.visible);
      } else {
        historySync.settleEmpty(sessionId, body.id);
      }
      notify(posted);
    };
    // A user can navigate before history admission completes. Count only this
    // foreground submission, never an upload or a pending confirmation.
    admissionEntry.admitting = true;
    void admission().catch(() => { if (admissionEntry?.continuationGuard) notify(false); }).finally(() => { admissionEntry.admitting = false; });
    return true;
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
    instanceId, notify: onTemplateRequest, now, onStagedForwarded,
    ready: () => hostReady && !disposed,
    randomId: generateOpencodeFrameToken,
    accept: (request) => activeRequests.size < maxActiveRequests && acceptRateLimitedRequest(request),
    sendHost, cancelHost: sendHostCancel, forward: forwardRequest,
    reject: (id, reason) => {
      activeRequests.delete(id);
      if (!disposed) sendSyntheticErrorResponse(id, 409, 'hub.bridge.template-cancelled', reason);
    },
  });

  // Only the portal can initiate these bounded local lookups. Do not forward
  // history to the frame, cache it, or issue another model request. The reader is
  // a JSON projection over exact template paths: no arbitrary method, path construction
  // is the caller's bounded template literal over already validated ids, never frame
  // input. The single writable verb is the shared-transcript session adoption: exact
  // POST /api/session with validated {id, title} and the fixed runtime default.
  const requestJson = async (path, project, createBody = null, byteLimit = 512 * 1024) => {
    if (disposed || !hostReady || activeRequests.size >= maxActiveRequests) return null;
    let request;
    const requestId = createLifecycleRequestId('req');
    if (createBody !== null) {
      if (path !== '/api/session' || typeof createBody !== 'object' || createBody === null
        || Object.keys(createBody).length !== 2
        || !/^ses_[A-Za-z0-9]{26}$/.test(createBody.id)
        || typeof createBody.title !== 'string' || !createBody.title || createBody.title.length > 100) {
        return null;
      }
      request = {
        version: OPENCODE_FRAME_PROTOCOL_VERSION, type: 'opencode.apiRequest', requestId, instanceId,
        method: 'POST', path,
        headers: { 'content-type': 'application/json' },
        bodyBase64: encodeUtf8Base64(JSON.stringify({ id: createBody.id, title: createBody.title, agent: HUB_DEFAULT_AGENT })),
      };
    } else {
      request = {
        version: OPENCODE_FRAME_PROTOCOL_VERSION, type: 'opencode.apiRequest', requestId, instanceId,
        method: 'GET', path,
      };
    }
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
          if (message.type === 'opencode.responseStart' && !started && (message.status === 200 || message.status === 201)) {
            started = true;
            return;
          }
          if (message.type === 'opencode.responseData' && started) {
            const chunk = atob(message.dataBase64);
            bytes += chunk.length;
            if (bytes > byteLimit) return finish(null, true);
            text += decoder.decode(Uint8Array.from(chunk, (c) => c.charCodeAt(0)), { stream: true });
            return;
          }
          if (message.type === 'opencode.responseEnd' && started) {
            return finish(project(JSON.parse(text + decoder.decode())));
          }
        } catch { /* Optional lookup: an invalid or incomplete reply yields no result. */ }
        finish(null, message.type !== 'opencode.error' && message.type !== 'opencode.responseEnd');
      };
      activeRequests.set(requestId, { hostOnly: true, consumeHistory, cancelHistory: () => finish(null, true) });
      if (!sendHost(request)) finish(null);
    });
  };

  // Document readers need the same finite page budget as the transcript itself:
  // two full submissions with echoed display text already exceed the small-JSON cap.
  const readLocalJson = (path, project) => requestJson(path, project, null,
    /^\/api\/session\/ses_[A-Za-z0-9]{26}\/message\?limit=32&order=desc$/.test(path)
      ? OPENCODE_FRAME_LIMITS.nonEventResponseBytes : undefined);

  // Shared-transcript host access for the history coordinator: reads bounded to
  // 2 MiB (the 64-row transcript page), writes only the exact session adoption.
  const historyHostJson = (path, options) => requestJson(
    path,
    (body) => body,
    options?.createBody ?? null,
    2 * 1024 * 1024,
  );

  // A genuinely new remote revision closes only the GUI event stream (never the
  // lifecycle, never an in-flight prompt): the stock client refetches exactly the
  // way it does after a transport resume, and projection merges the new rows.
  const invalidateGuiStreams = (sessionId) => {
    if (disposed || !hostReady || reportedSession !== sessionId) return;
    for (const [requestId, request] of [...activeRequests]) {
      if (request.hostOnly || !request.eventStream) continue;
      activeRequests.delete(requestId);
      sendHostCancel(requestId);
      sendFrame({
        version: OPENCODE_FRAME_PROTOCOL_VERSION,
        type: 'opencode.responseEnd',
        token,
        requestId,
        error: null,
      });
    }
  };

  const historySync = !localHistoryOnly && historyApi ? createOpencodeHistorySync({
    api: historyApi,
    hostJson: historyHostJson,
    now,
    randomToken: generateOpencodeFrameToken,
    onError: historyApi.onError ?? null,
    invalidate: invalidateGuiStreams,
    onResumeReady(sessionId, latest) {
      // Only a freshly bound portal history response can take this path.
      // Neither a frame message nor a stored tool summary can authorize it.
      if (!shared || !isForeground() || !latest?.resume || !latest.input_id) return;
      const card = latest.resume;
      void continueConfirmed(sessionId, card, card.original_id, isForeground, latest.input_id).catch(() => {
        // The reservation may already belong to a peer. Never resubmit here.
      });
    },
  }) : null;

  // Host-only shared document retrieval: the single server-side verified export path.
  // The portal supplies exactly the receipt ids and the save verb — never a path or a
  // filename — and the bytes are assembled strictly in this trusted document. Nothing
  // of the response is ever forwarded to the frame: the hostOnly flag short-circuits
  // every frame-directed fan-out before the chunk consumer even runs.
  const readSharedDocument = (doc, signal) => {
    if (!shared || localHistoryOnly || disposed || !hostReady || !isLocalHistoryDocument(doc)) {
      return Promise.resolve(null);
    }
    if (signal?.aborted || activeRequests.size >= maxActiveRequests) return Promise.resolve(null);
    const requestId = createLifecycleRequestId('req');
    const request = {
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.apiRequest',
      requestId,
      instanceId,
      method: 'POST',
      path: `/api/session/${doc.sessionId}/hub-export`,
      headers: { 'content-type': 'application/json' },
      bodyBase64: encodeUtf8Base64(JSON.stringify({
        messageId: doc.messageId,
        toolId: doc.toolId,
        action: 'save',
      })),
    };
    if (activeRequests.has(requestId) || !acceptRateLimitedRequest(request)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const chunks = [];
      let bytes = 0;
      let started = false;
      let finished = false;
      const finish = (value, cancel = false) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        activeRequests.delete(requestId);
        if (cancel) sendHostCancel(requestId);
        resolve(value);
      };
      const onAbort = () => finish(null, true);
      // The server-side verified export is bounded at 30s; the client deadline leaves
      // a small margin for the relay, then cancels the orphaned stream.
      const timer = setTimeout(() => finish(null, true), 35_000);
      const consumeHistory = (message) => {
        try {
          if (message.type === 'opencode.responseStart' && !started) {
            const headers = message.headers && typeof message.headers === 'object' ? message.headers : {};
            const contentTypeKey = Object.keys(headers).find((key) => key.toLowerCase() === 'content-type');
            const contentType = contentTypeKey ? String(headers[contentTypeKey]).toLowerCase().trim() : '';
            if (message.status === 200 && contentType === 'application/octet-stream') {
              started = true;
              return;
            }
            finish(null, false);
            return;
          }
          if (message.type === 'opencode.responseData' && started) {
            const chunk = atob(message.dataBase64);
            bytes += chunk.length;
            // The byte count is pinned to the verified receipt exactly: an undersized
            // transfer fails at end, an oversized one fails immediately.
            if (bytes > doc.size || bytes > SHARED_UPLOAD_TOTAL_BYTES) return finish(null, true);
            chunks.push(Uint8Array.from(chunk, (c) => c.charCodeAt(0)));
            return;
          }
          if (message.type === 'opencode.responseEnd' && started && bytes === doc.size) {
            const assembled = new Uint8Array(bytes);
            let offset = 0;
            for (const part of chunks) {
              assembled.set(part, offset);
              offset += part.length;
            }
            return finish(assembled);
          }
        } catch { /* An invalid or incomplete reply yields no document. */ }
        finish(null, message.type !== 'opencode.error' && message.type !== 'opencode.responseEnd');
      };
      activeRequests.set(requestId, { hostOnly: true, consumeHistory, cancelHistory: () => finish(null, true) });
      signal?.addEventListener?.('abort', onAbort, { once: true });
      if (!sendHost(request)) finish(null);
    });
  };

  const readDocumentMail = async (receipt) => {
    if (receipt?.instanceId !== instanceId || !receipt.receiptId
      || !/^ses_[A-Za-z0-9]{26}$/.test(receipt.sessionId)) return null;
    return readLocalJson(
      `/api/session/${receipt.sessionId}/message?limit=${DOCUMENT_HISTORY_LIMIT}&order=desc`,
      (body) => documentMailSuggestion(body, receipt),
    );
  };

  const rejectUploadChunk = (requestId, message) => {
    activeRequests.delete(requestId);
    if (!disposed) sendSyntheticErrorResponse(requestId, 409, 'hub.bridge.upload-rejected', message);
  };

  const forgetHeldUpload = () => {
    if (!heldUpload) return;
    clearTimeout(heldUpload.timer);
    activeRequests.delete(heldUpload.hostMessage.requestId);
    heldUpload = null;
  };

  // Every teardown path — grant rotation, account loss, transport disconnect, session
  // switch, dispose — drains the held prompt and the chain authorization without
  // posting anything. Bytes only ever cross the bridge after the trusted approval.
  const drainUploadGate = () => {
    const held = heldUpload;
    if (held) {
      clearTimeout(held.timer);
      heldUpload = null;
      rejectUploadChunk(held.hostMessage.requestId, 'Передача файла отменена.');
      try {
        onSharedUploadRequest?.(null);
      } catch { /* notification is best-effort */ }
    }
    uploadChain = null;
  };

  const expireHeldUpload = () => {
    const held = heldUpload;
    if (!held) return;
    heldUpload = null;
    rejectUploadChunk(held.hostMessage.requestId, 'Время подтверждения передачи файла истекло.');
    try {
      onSharedUploadRequest?.(null);
    } catch { /* notification is best-effort */ }
  };

  // Returns true when the message was consumed by the gate (held, authorized or
  // rejected); false when it is not an upload attempt and must flow normally.
  const gateSharedUpload = (hostMessage) => {
    if (!uploadGateEnabled || hostMessage.method !== 'POST') return false;
    const pathOnly = hostMessage.path.split('?')[0].toLowerCase();
    if (!pathOnly.startsWith(SHARED_UPLOAD_PATH)) return false;
    const match = SHARED_UPLOAD_CHUNK_PATTERN.exec(hostMessage.path);
    const chunkBytes = hostMessage.bodyBase64 == null ? 0 : base64ByteLength(hostMessage.bodyBase64) ?? 0;
    if (!match || chunkBytes <= 0) {
      // A nonliteral or bodyless alternative spelling is never forwarded: the exact
      // stock chunk shape is the only thing the approval can mean.
      rejectUploadChunk(hostMessage.requestId, 'Запрос передачи файла отклонён.');
      return true;
    }
    const [, uploadId, extension, last] = match;
    const current = now();
    if (uploadChain && uploadChain.id === uploadId && uploadChain.extension === extension) {
      if (current >= uploadChain.expiresAt || uploadChain.bytes + chunkBytes > SHARED_UPLOAD_TOTAL_BYTES) {
        uploadChain = null;
        rejectUploadChunk(hostMessage.requestId, 'Передача файла превысила ограничение и отклонена.');
        return true;
      }
      uploadChain.bytes += chunkBytes;
      if (last === '1') uploadChain = null;
      const entry = activeRequests.get(hostMessage.requestId);
      if (entry) entry.uploadChainId = uploadId;
      if (entry && canBindDocuments()) {
        entry.mailChunk = mailUploads?.start({
          uploadId, extension, last, first: false,
          bodyBase64: hostMessage.bodyBase64, sessionId: reportedSession,
        });
      }
      return false;
    }
    // An approved chain of a different id still in progress rejects the concurrent
    // file outright; only an expired authorization is revoked so a genuinely new file
    // may be held for its own approval.
    if (uploadChain) {
      if (current < uploadChain.expiresAt) {
        rejectUploadChunk(hostMessage.requestId, 'Другой файл уже передаётся.');
        return true;
      }
      uploadChain = null;
    }
    // A held or approved upload never races a second id: the concurrent one is
    // rejected instead of overwriting the pending approval.
    if (heldUpload) {
      rejectUploadChunk(hostMessage.requestId, 'Другой файл уже ожидает подтверждения передачи.');
      return true;
    }
    const info = Object.freeze({ requestId: hostMessage.requestId, extension });
    heldUpload = {
      info, hostMessage, uploadId, extension, last,
      deadline: now() + SHARED_UPLOAD_HELD_MS,
      timer: setTimeout(expireHeldUpload, SHARED_UPLOAD_HELD_MS),
    };
    try {
      onSharedUploadRequest(info);
    } catch { /* a UI failure must not corrupt the relay */ }
    return true;
  };

  const decideSharedUpload = (info, approved) => {
    if (!heldUpload || info !== heldUpload.info) return false;
    const held = heldUpload;
    clearTimeout(held.timer);
    heldUpload = null;
    if (!approved || disposed || !hostReady || now() >= held.deadline) {
      rejectUploadChunk(held.hostMessage.requestId, 'Передача файла отменена.');
      return true;
    }
    const chunkBytes = base64ByteLength(held.hostMessage.bodyBase64) ?? 0;
    if (held.last !== '1') {
      uploadChain = {
        id: held.uploadId,
        extension: held.extension,
        bytes: chunkBytes,
        expiresAt: now() + SHARED_UPLOAD_CHAIN_MS,
      };
    }
    const entry = activeRequests.get(held.hostMessage.requestId);
    if (entry) entry.uploadChainId = held.uploadId;
    // Only now — after the trusted approval, inside the exact forward of the held chunk —
    // may the approved bytes enter the ephemeral mail-upload memory of this controller.
    if (entry && canBindDocuments()) {
      entry.mailChunk = mailUploads?.start({
        uploadId: held.uploadId, extension: held.extension, last: held.last, first: true,
        bodyBase64: held.hostMessage.bodyBase64, sessionId: reportedSession,
      });
    }
    forwardRequest(held.hostMessage);
    return true;
  };

  // A cancelled or failed chunk of an approved stream revokes the whole chain
  // authorization: the approval covered one contiguous transfer, never a retried
  // leftover with missing bytes.
  const breakUploadChain = (requestId) => {
    const entry = activeRequests.get(requestId);
    if (entry?.uploadChainId && uploadChain?.id === entry.uploadChainId) uploadChain = null;
    if (entry?.mailChunk) mailUploads?.cancel(entry.mailChunk);
  };

  const resetHeldPrompts = () => {
    for (const request of activeRequests.values()) request.cancelHistory?.();
    templates.cancel();
    drainUploadGate();
    if (mailSourceSession) notifyMailSource(null);
    mailUploads?.reset();
    editedUploads.clear();
    uploadRefreshSession = null;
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

    // Streaming responses and readbacks continue while temporarily off screen.
    // A hidden frame cannot start a new action or mark the answer as viewed.
    if (!isForeground() && message.method !== 'GET') {
      sendSyntheticErrorResponse(message.requestId, 409, 'hub.bridge.inactive', 'Вернитесь в ассистент и повторите действие.');
      return;
    }

    const bodyBytes = message.bodyBase64 === null ? 0 : base64ByteLength(message.bodyBase64) ?? 0;
    const promptPost = isPromptPost(message);
    if (promptPost) userGeneration++;
    const bodyLimit = promptPost ? PROMPT_BODY_BYTES : OPENCODE_HOST_LIMITS.requestBodyBytes;
    if (bodyBytes > bodyLimit) {
      sendSyntheticErrorResponse(
        message.requestId,
        413,
        'hub.bridge.request-too-large',
        `The request body exceeds the ${bodyLimit}-byte desktop bridge limit.`,
      );
      return;
    }

    // Local-only Desktop has no transcript coordinator. Enforce the same UTF-8
    // budget here before admission, including on direct or private prompts.
    if (!historySync && promptPost && bodyBytes > PROMPT_TEXT_BYTES) {
      const body = decodePromptBody(message);
      if ([body?.text, body?.metadata?.displayText].some(
        (text) => typeof text === 'string' && utf8Length(text) > PROMPT_TEXT_BYTES,
      )) {
        sendSyntheticErrorResponse(message.requestId, 413, 'hub.bridge.prompt-too-large', new PromptSizeError().message);
        return;
      }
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

    // The initial message page of a transcript session is the single projection
    // point: the stock GUI issues it descending without cursor/type, while
    // cursor/type-filtered and ascending lookups stay byte-exact. Older server
    // history continues through opaque coordinator cursors, re-validated and
    // rewritten to the exact host access before anything reaches the wire.
    let historyPathRewrite = null;
    if (historySync && message.method === 'GET') {
      // Existing roots created before adoption specified an agent are immutable
      // on re-create. Show the effective default on both list and detail reads.
      const root = /^\/api\/session(?:\/(ses_[A-Za-z0-9]{26}))?(?:\?.*)?$/.exec(message.path);
      if (root) activeRequests.get(message.requestId).sessionRoot = root[1] ?? null;
      const page = /^\/api\/session\/(ses_[A-Za-z0-9]{26})\/message(?:\?(.*))?$/.exec(message.path);
      if (page) {
        const q = new URLSearchParams(page[2] || '');
        if (!q.has('cursor') && !q.has('type') && (q.get('order') ?? 'desc') === 'desc') {
          activeRequests.get(message.requestId).historySessionId = page[1];
        } else {
          const keys = [...q.keys()];
          const cursor = q.get('cursor');
          if (
            keys.length === 2
            && q.getAll('limit').length === 1
            && q.getAll('cursor').length === 1
            && /^\d{1,3}$/.test(q.get('limit') || '')
            && typeof cursor === 'string'
            && cursor.startsWith('hubhistory')
          ) {
            const entry = activeRequests.get(message.requestId);
            const chain = historySync.continuation(page[1], cursor);
            if (!chain) {
              activeRequests.delete(message.requestId);
              sendSyntheticErrorResponse(
                message.requestId,
                409,
                'hub.bridge.history-cursor',
                'Эта страница истории больше недоступна. Откройте диалог заново.',
              );
              return;
            }
            entry.historySessionId = page[1];
            entry.historyBefore = chain.before;
            entry.historySeenIds = chain.seenIds;
            if (chain.nativeCursor) {
              historyPathRewrite = `/api/session/${page[1]}/message?limit=64&cursor=${encodeURIComponent(chain.nativeCursor)}`;
            } else {
              entry.historyRemoteOnly = true;
              historyPathRewrite = `/api/session/${page[1]}/message?limit=1&order=desc`;
            }
          }
        }
      }
    }

    const hostMessage = {
      version: OPENCODE_FRAME_PROTOCOL_VERSION,
      type: 'opencode.apiRequest',
      requestId: message.requestId,
      instanceId,
      method: message.method,
      path: historyPathRewrite ?? message.path,
    };
    if (Object.keys(message.headers).length > 0) hostMessage.headers = { ...message.headers };
    if (message.bodyBase64 !== null) hostMessage.bodyBase64 = message.bodyBase64;

    // Frame-originated host actions have no legitimate shared spelling at all: the
    // retrieval/export surface is host-only, so this never reaches the wire.
    if (shared && isSharedHostActionPath(hostMessage.path)) {
      activeRequests.delete(hostMessage.requestId);
      if (!disposed) {
        sendSyntheticErrorResponse(
          hostMessage.requestId,
          403,
          'hub.bridge.host-action-denied',
          'This action is not available in the shared OpenCode dialog.',
        );
      }
      return;
    }

    // Without the consent surface there is no legitimate shared upload at all: fail
    // closed with a synthetic 403 rather than forwarding bytes nobody approved.
    if (shared && !uploadGateEnabled && hostMessage.method === 'POST'
        && hostMessage.path.split('?')[0].toLowerCase().startsWith(SHARED_UPLOAD_PATH)) {
      activeRequests.delete(hostMessage.requestId);
      if (!disposed) {
        sendSyntheticErrorResponse(
          hostMessage.requestId,
          403,
          'hub.bridge.upload-unavailable',
          'File transfer is not available in this dialog.',
        );
      }
      return;
    }

    // The shared upload gate runs before every trusted-host consumer: frame bytes of
    // an unapproved document upload never leave the browser, not even as a template.
    if (gateSharedUpload(hostMessage)) return;

    // A direct interrupt for the same session clears the held submission synchronously:
    // the SSE terminal event may be delayed or absent while the user's escape is final.
    if (message.method === 'POST') {
      const interrupt = /^\/api\/session\/(ses_[A-Za-z0-9]{26})\/interrupt(?:\?|$)/.exec(message.path);
      if (interrupt) templates.interrupt(interrupt[1]);
      if (interrupt && interrupt[1] === mailSourceSession) notifyMailSource(null);
    }

    const mailEnabled = canOfferSource && isMailDraftEnabled?.() === true;
    const composer = (onTemplateRequest || mailEnabled || onPromptObserved) ? plainComposerInput(message) : null;
    // The staged local-history archive is read for every prompt submission, plain or
    // not: only the plain composer template flow can carry it, anything else must be
    // rejected instead of silently going out fileless.
    let staged = null;
    if (message.method === 'POST' && /\/prompt(?:\?|$)/.test(message.path)
        && typeof getStagedAttachment === 'function') {
      try { staged = getStagedAttachment() ?? null; } catch { staged = null; }
    }
    if (templates.offer(composer, hostMessage, composer && staged ? staged : null)) {
      if (mailSourceSession) notifyMailSource(null);
      return;
    }
    // A staged file must never silently turn into a fileless prompt: when the template
    // flow cannot carry it the submission is rejected and the staging stays put.
    if (staged) {
      activeRequests.delete(hostMessage.requestId);
      if (!disposed) {
        sendSyntheticErrorResponse(
          hostMessage.requestId,
          409,
          'hub.bridge.staged-unsupported',
          'Файл не может быть передан с этим сообщением. Отправьте новое сообщение.',
        );
      }
      return;
    }
    const source = mailEnabled && mailSourceRequest(composer);
    if (message.method === 'POST' && /\/prompt(?:\?|$)/.test(message.path)) {
      // Prompt observations are structured-send review data: native frames always
      // produce them; on the shared runtime they exist only while the mail draft
      // capability they annotate is actually live for this employee.
      if ((!shared || mailEnabled) && typeof onPromptObserved === 'function') {
        try {
          // Structured-send review data: the strict composer shape means only genuine
          // human turns (never automation, queue or file-carrying submissions) become
          // observations. Best-effort annotation - a failure here must never decide
          // anything about the relay itself.
          if (composer) onPromptObserved({ sessionId: composer.sessionId, inputId: composer.inputId, text: composer.text });
        } catch { /* observation is best-effort */ }
      }
      const sourceKey = source && `${source.sessionId}:${source.inputId}`;
      // Replays are normal transport requests, not new UI turns.
      if (source && mailSourceKeys.has(sourceKey)) {
        forwardRequest(hostMessage);
        return;
      }
      if (mailSourceSession) notifyMailSource(null);
      if (source) {
        forwardRequest(hostMessage, (posted) => {
          if (posted && !disposed && isMailSendEnabled?.() === true && mailSourceKeys.size < MAIL_SEEN_KEY_LIMIT) {
            mailSourceKeys.add(sourceKey);
            notifyMailSource(source);
          }
        });
        return;
      }
    }
    // The document-carrying stock submission is observed only here, in the final
    // forward path, only when the relay actually accepted it: binding never decides
    // anything about the relay, and the observation feeds the exact same structured
    // review memory as a plain prompt.
    const upload = shared && (mailEnabled || canBindDocuments()) ? uploadedComposerInput(message) : null;
    const onPosted = (posted) => {
      // The GUI marks an idle turn viewed even when the portal chat socket missed
      // the card event. Only invalidate: the portal still reloads and proves the card.
      if (posted && uploadRefreshSession && message.method === 'POST'
        && message.path === `/api/session/${uploadRefreshSession}/view`
        && (sessionStillLive(uploadRefreshSession) || sessionStillLive(uploadRefreshSession, 'office.task.create'))) {
        const sessionId = uploadRefreshSession;
        uploadRefreshSession = null;
        onUploadTurnViewed?.(sessionId);
      }
      // An unscoped upload belongs only to the first session it is submitted into:
      // once the frame reports a session, a prompt of any other never binds bytes.
      if (posted && upload && (reportedSession == null || reportedSession === upload.sessionId)) {
        try {
          let boundAny = false;
          for (const item of upload.attachments) {
            if (mailUploads?.bind({
              path: item.path,
              name: item.name,
              mime: item.mime,
              sessionId: upload.sessionId,
              inputId: upload.inputId,
              text: upload.text,
            })) boundAny = true;
          }
          if (boundAny) uploadRefreshSession = upload.sessionId;
          // Exactly one observation per accepted submission, carrying only the display
          // text the employee actually saw — never the serialized attachment lines.
          if (mailEnabled && boundAny && upload.text.trim() && typeof onPromptObserved === 'function') {
            onPromptObserved({ sessionId: upload.sessionId, inputId: upload.inputId, text: upload.text });
          }
        } catch { /* binding is best-effort */ }
      }
    };
    // GUI session lists wait for the one bounded transcript bootstrap so server
    // roots are adopted before the stock client paints them. The bootstrap is a
    // memoized singleflight - parallel and later lists share it, never refetch.
    if (historySync && message.method === 'GET' && /^\/api\/session(?:\?|$)/.test(message.path)) {
      const heldEntry = activeRequests.get(hostMessage.requestId);
      void Promise.resolve()
        .then(() => historySync.bootstrap())
        .catch(() => {})
        .then(() => {
          if (disposed || !hostReady || !historyApi.current()
            || activeRequests.get(hostMessage.requestId) !== heldEntry) return;
          forwardRequest(hostMessage, onPosted);
        });
      return;
    }
    forwardRequest(hostMessage, onPosted);
  };

  const handleFrameAbort = (message) => {
    if (heldUpload?.hostMessage.requestId === message.requestId) {
      forgetHeldUpload();
      try {
        onSharedUploadRequest?.(null);
      } catch { /* notification is best-effort */ }
      return;
    }
    if (templates.owns(message.requestId)) {
      templates.cancel();
      return;
    }
    const active = activeRequests.get(message.requestId);
    if (active?.hostOnly) return;
    breakUploadChain(message.requestId);
    if (!activeRequests.delete(message.requestId)) return;
    sendHostCancel(message.requestId);
  };

  const handleResponseStart = (message) => {
    const active = activeRequests.get(message.requestId);
    if (!active || active.phase !== 'requested') return;

    if (typeof message.status === 'number' && message.status >= 400) breakUploadChain(message.requestId);
    // A definite HTTP rejection of an admitted prompt never ran the model: the
    // reservation settles empty exactly once instead of locking the position.
    if (active.admittedPrompt && [400, 403, 422].includes(message.status) && historySync) {
      historySync.settleEmpty(active.admittedPrompt.sessionId, active.admittedPrompt.inputId);
      active.admittedPrompt = null;
    }
    active.phase = 'started';
    active.responseBytes = 0;
    active.eventStream = String(message.headers['content-type'] || '').toLowerCase().includes('text/event-stream');
    if (active.mailChunk) active.mailChunk.status = message.status;
    // Only a successful JSON page is a projection candidate; every other status
    // or content type stays the byte-exact native relay.
    if ((active.historySessionId || active.sessionRoot !== undefined) && message.status === 200
      && String(message.headers['content-type'] || '').toLowerCase().includes('json')) {
      active.historyChunks = [];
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
    if (active.historyChunks) {
      active.historyChunks.push(message.dataBase64);
      return;
    }
    if (active.mailChunk) {
      try {
        active.mailChunk.response = (active.mailChunk.response + atob(message.dataBase64)).slice(0, 512);
      } catch { /* a mangled chunk never completes a candidate */ }
    }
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
    if (active?.mailChunk) mailUploads?.finish(active.mailChunk);
    if (!active || active.hostOnly) {
      activeRequests.delete(message.requestId);
      return;
    }
    if (active.historyChunks && historySync) {
      const chunks = active.historyChunks;
      const sessionId = active.historySessionId;
      const requestId = message.requestId;
      // The projection merge is asynchronous: the entry stays active in the
      // projecting phase so an abort, suspension, account change or a reused
      // request id is exact - no stale page is ever posted afterwards.
      active.phase = 'projecting';
      // The projection merge is asynchronous; the terminal frame waits for it so
      // the stock client sees exactly one consistent page, never a partial splice.
      void (async () => {
        let encoded = null;
        let projectedPage = null;
        try {
          let total = 0;
          const parts = [];
          for (const chunk of chunks) {
            const part = Uint8Array.from(atob(chunk), (c) => c.charCodeAt(0));
            parts.push(part);
            total += part.length;
          }
          const all = new Uint8Array(total);
          let offset = 0;
          for (const part of parts) {
            all.set(part, offset);
            offset += part.length;
          }
          let native = JSON.parse(new TextDecoder('utf-8').decode(all));
          if (active.historyRemoteOnly && Array.isArray(native?.data)) {
            // The ownership check returned live native rows: they belong to the
            // newest page the GUI already shows, so the continuation replays
            // none of them and never loops on the host cursor.
            native = { ...native, data: [], cursor: {} };
          }
          projectedPage = active.sessionRoot !== undefined
            ? projectSessionDefaults(native, active.sessionRoot)
            : await historySync.project(sessionId, native, active.historyBefore, active.historySeenIds ?? []);
          if (!projectedPage && active.historyBefore !== undefined) {
            // A continuation that cannot be produced must end in a visible
            // error: replaying the ownership-check rows would duplicate the
            // newest page as if it were older history.
            throw new Error('history continuation unavailable');
          }
          if (projectedPage) {
            const candidate = textEncoder.encode(JSON.stringify(projectedPage));
            if (candidate.length <= OPENCODE_FRAME_LIMITS.nonEventResponseBytes) {
              encoded = candidate;
            } else if (active.historyBefore !== undefined) {
              throw new Error('history continuation oversized');
            } else {
              try { historyApi?.onError?.('Часть общей истории временно недоступна. Проверьте соединение.'); } catch { /* presentation only */ }
            }
          }
        } catch {
          if (active.historyBefore !== undefined) {
            const stillMineOnError = activeRequests.get(requestId) === active;
            if (stillMineOnError) activeRequests.delete(requestId);
            if (stillMineOnError && !disposed && hostReady && historyApi?.current()) {
              sendFrame({
                version: OPENCODE_FRAME_PROTOCOL_VERSION,
                type: 'opencode.responseEnd',
                token,
                requestId,
                error: {
                  code: 'hub.bridge.history-unavailable',
                  message: 'Не удалось загрузить предыдущие сообщения.',
                },
              });
            }
            return;
          }
          /* malformed or offline: the original page is replayed below */
        }
        // Identity, readiness and account are re-proven after the await: nothing
        // is posted for an aborted, suspended or replaced request.
        const stillMine = activeRequests.get(requestId) === active;
        if (stillMine) activeRequests.delete(requestId);
        if (!stillMine || disposed || !hostReady || !historyApi?.current()) return;
        if (encoded) {
          for (let offset = 0; offset < encoded.length; offset += OPENCODE_HOST_LIMITS.responseChunkBytes) {
            sendFrame({
              version: OPENCODE_FRAME_PROTOCOL_VERSION,
              type: 'opencode.responseData',
              token,
              requestId,
              dataBase64: encodeBytesBase64(encoded.subarray(offset, offset + OPENCODE_HOST_LIMITS.responseChunkBytes)),
            });
          }
        } else {
          // Empty server history and nothing-to-merge are normal: the original
          // native page is replayed byte-exact without any warning.
          for (const chunk of chunks) {
            sendFrame({
              version: OPENCODE_FRAME_PROTOCOL_VERSION,
              type: 'opencode.responseData',
              token,
              requestId,
              dataBase64: chunk,
            });
          }
        }
        sendFrame({
          version: OPENCODE_FRAME_PROTOCOL_VERSION,
          type: 'opencode.responseEnd',
          token,
          requestId,
          error: null,
        });
      })();
      return;
    }
    if (!activeRequests.delete(message.requestId)) return;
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
      if (historySync) void historySync.bootstrap();
      // A re-bound host may hold the finished answer of a turn this runtime
      // reserved before the disconnect: recovery resumes exactly once per id.
      if (historySync && typeof reportedSession === 'string') {
        void historySync.recoverPending(reportedSession, Boolean(resumedFrame && submittedSessions.has(reportedSession)));
      }
      if (shared && resumedFrame) {
        for (const requestId of resumedFrame.streams || []) {
          sendFrame({ version: OPENCODE_FRAME_PROTOCOL_VERSION, type: 'opencode.responseEnd', token, requestId, error: null });
        }
      }
      if (!localHistoryOnly) armFrameHelloWatchdog();
      return;
    }

    settleUnavailable('bind-rejected');
  };

  const isDefinitePromptRejection = (message) => message.type === 'opencode.error' && [
    'invalid-prompt', 'invalid-prompt-text', 'prompt-field-denied', 'body-too-large',
    'prompt-attachments-denied', 'prompt-files-denied', 'metadata-denied',
    'metadata-field-denied', 'invalid-message-id', 'delivery-denied',
    'resume-denied', 'agent-not-approved', 'model-not-approved',
  ].includes(message.code);

  const handleHostError = (message) => {
    const active = activeRequests.get(message.requestId);
    breakUploadChain(message.requestId);
    // A definite host rejection of an admitted prompt is a terminal pre-posting
    // failure: the reservation settles empty exactly once, never a replay.
    if (active?.admittedPrompt && active.phase === 'requested' && isDefinitePromptRejection(message)) {
      historySync?.settleEmpty(active.admittedPrompt.sessionId, active.admittedPrompt.inputId);
    }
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

  const disposeController = () => {
    if (disposed) return;
    disposed = true;
    historySync?.dispose();
    stopOcr(null);
    mailUploads?.clear();
    resetHeldPrompts();
    clearHandshakeTimer();
    clearGrantRefreshTimer();
    clearFrameHelloTimer();
    activeRequests.clear();

    sendRevoke();
  };


  const CLAIM_RETRY_DELAYS = [0, 350, 900, 1800, 3000, 3500];

  const sleep = (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });

  const canBindDocuments = () => isMailSendEnabled?.() === true || isDocumentDraftEnabled?.() === true;
  const sessionStillLive = (sessionId, actionType = 'office.mail.send') => !disposed && hostReady
    && (reportedSession === undefined || reportedSession === sessionId)
    && (['office.task.create', 'helpdesk.request.create'].includes(actionType)
      ? isDocumentDraftEnabled?.() === true : isMailSendEnabled?.() === true);

  // Only the trusted picker follows native cursors. Never combine pages across a
  // navigation, and never allow a clipped transcript to authorize automatic pickup.
  const listReportDocuments = async (id, actionType) => {
    if (localHistoryOnly || !isHistorySessionId(id)) return null;
    const revision = sessionRevision;
    const current = () => revision === sessionRevision && sessionStillLive(id, actionType) && isForeground();
    const rows = [];
    const seen = new Set();
    const ids = new Set();
    let cursor = null;
    for (let page = 0; page < 4; page++) {
      if (!current()) return null;
      const query = cursor ? 'cursor=' + encodeURIComponent(cursor) : 'order=desc';
      const body = await historyHostJson('/api/session/' + id + '/message?limit=' + DOCUMENT_HISTORY_LIMIT + '&' + query);
      if (!current()) return null;
      if (!Array.isArray(body?.data) || body.data.length > DOCUMENT_HISTORY_LIMIT) {
        return rows.length ? { rows, complete: false } : null;
      }
      for (const row of body.data) {
        if (row?.id && ids.has(row.id)) return null;
        if (row?.id) ids.add(row.id);
      }
      rows.push(...body.data);
      cursor = body.cursor?.next;
      if (cursor == null) return { rows, complete: body.data.length < DOCUMENT_HISTORY_LIMIT };
      if (!body.data.length || typeof cursor !== 'string' || !cursor || cursor.length > 1024 || seen.has(cursor)) break;
      seen.add(cursor);
    }
    return { rows, complete: false };
  };

  const validActionId = (id) => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);

  /**
   * Bounded best-effort exact-turn scan on behalf of one waiting card. Retries exist
   * only for the materialization race while the turn may still be running; a
   * conclusive scan ends immediately instead of polling. One successful claim marks
   * the upload claimed — the same document can never ride two actions.
   */
  const claimMailUpload = async (sessionId, actionId, signal, actionType = 'office.mail.send') => {
    if (!shared || localHistoryOnly || disposed || !hostReady || !mailUploads) return null;
    if (typeof sessionId !== 'string' || !/^ses_[A-Za-z0-9]{26}$/.test(sessionId)) return null;
    if (!validActionId(actionId) || signal?.aborted) return null;
    if (!sessionStillLive(sessionId, actionType)) return null;
    const candidates = () => mailUploads.candidates(sessionId).filter((bound) => !bound.claimed);
    if (!candidates().length) return null;
    for (const delay of CLAIM_RETRY_DELAYS) {
      if (signal?.aborted || !sessionStillLive(sessionId, actionType)) return null;
      if (delay) await sleep(delay, signal);
      if (signal?.aborted || !sessionStillLive(sessionId, actionType)) return null;
      const data = await readLocalJson(`/api/session/${sessionId}/message?limit=${DOCUMENT_HISTORY_LIMIT}&order=desc`, (body) => body.data);
      if (signal?.aborted || !sessionStillLive(sessionId, actionType)) return null;
      if (!Array.isArray(data)) return null;
      const result = matchMailUploadTurn(data, actionId, candidates(), actionType);
      if (result === MAIL_MATCH_PENDING) continue;
      if (!result) return null;
      if (!mailUploads.claimOnce(result, actionId)) return null;
      if (signal?.aborted || !sessionStillLive(sessionId, actionType)) return null;
      return result.file;
    }
    return null;
  };

  // Direct confirmations use local tool evidence. On restart the server
  // checks the original MCP link and the current portal outcome twice.
  const resumeConfirmedAction = (sessionId, card, originalId = card?.id, allowed = isForeground) =>
    continueConfirmed(sessionId, card, originalId, allowed);

  async function continueConfirmed(sessionId, card, originalId, allowed, expectedInputId) {
    const type = card?.action_type;
    const generation = userGeneration;
    const live = () => shared && !localHistoryOnly && allowed() && reportedSession === sessionId
      && generation === userGeneration && sessionStillLive(sessionId, type)
      && ![...activeRequests.values()].some((entry) => !entry.hostOnly && (entry.admitting || entry.pendingPrompt));
    if (!confirmedActionPrompt(card) || !validActionId(card.id) || !validActionId(originalId)
      || !/^ses_[A-Za-z0-9]{26}$/.test(sessionId) || !live() || continued.has(originalId)) return false;
    // A portal click is one-shot. Losing its local transcript before
    // dispatch must not suppress a later, independently verified recovery.
    if (!expectedInputId) {
      if (directAttempts.has(originalId)) return false;
      directAttempts.add(originalId);
      if (directAttempts.size > 64) directAttempts.delete(directAttempts.values().next().value);
    }
    for (const delay of CLAIM_RETRY_DELAYS) {
      if (delay) await sleep(delay);
      if (!live()) return false;
      if (!expectedInputId) {
        const rows = await readLocalJson('/api/session/' + sessionId + '/message?limit=' + DOCUMENT_HISTORY_LIMIT + '&order=desc', (body) => body.data);
        if (!live()) return false;
        const decision = continuationDecision(rows, originalId, type);
        if (decision === MAIL_MATCH_PENDING) continue;
        if (!decision) return false;
      }
      if (continued.has(originalId)) return false;
      if (activeRequests.size >= maxActiveRequests) throw new Error('Continuation busy');
      const requestId = createLifecycleRequestId('req');
      const request = {
        version: OPENCODE_FRAME_PROTOCOL_VERSION, type: 'opencode.apiRequest', requestId, instanceId,
        method: 'POST', path: '/api/session/' + sessionId + '/prompt', headers: { 'content-type': 'application/json' },
        bodyBase64: encodeUtf8Base64(JSON.stringify(confirmedActionPrompt(card))),
      };
      if (activeRequests.has(requestId) || !acceptRateLimitedRequest(request)) throw new Error('Continuation limited');
      continued.add(originalId);
      if (continued.size > 64) continued.delete(continued.values().next().value);
      return new Promise((resolve, reject) => {
        let started = false;
        const finish = (ok) => {
          clearTimeout(timer);
          activeRequests.delete(requestId);
          if (ok) resolve(true);
          else reject(new Error('Continuation not acknowledged'));
        };
        const timer = setTimeout(() => finish(false), 15000);
        const entry = {
          hostOnly: true, expectedInputId, continuationCard: originalId,
          continuationGuard: live, cancelHistory: () => finish(false),
          consumeHistory(message) {
            if (!started && entry.admittedPrompt && isDefinitePromptRejection(message)) {
              historySync?.settleEmpty(sessionId, entry.admittedPrompt.inputId);
            }
            if (message.type === 'opencode.responseStart' && !started) {
              started = message.status >= 200 && message.status < 300;
              if (started) return;
              if (entry.admittedPrompt && [400, 403, 422].includes(message.status)) {
                historySync?.settleEmpty(sessionId, entry.admittedPrompt.inputId);
              }
            }
            if (started && message.type === 'opencode.responseData') return;
            finish(started && message.type === 'opencode.responseEnd' && !message.error);
          },
        };
        activeRequests.set(requestId, entry);
        forwardRequest(request, (posted) => {
          if (!posted) finish(false);
        });
      });
    }
    return false;
  }

  return {
    resumeConfirmedAction,
    // Capture only an explicit portal click. The hidden frame still cannot POST.
    // Keep ownership through the HTTP round trip, never across a rebind or turn.
    beginActionConfirmation(sessionId, card, current) {
      if (!shared || localHistoryOnly || !isForeground() || reportedSession !== sessionId
        || !validActionId(card.id) || !sessionStillLive(sessionId, card.action_type)) return null;
      const generation = userGeneration;
      const allowed = () => generation === userGeneration && current()
        && sessionStillLive(sessionId, card.action_type) && reportedSession === sessionId;
      confirmations.add(allowed);
      const release = () => confirmations.delete(allowed);
      return {
        release,
        async resume(result, parent) {
          try {
            if (!confirmations.has(allowed) || result?.id !== card.id || result.action_type !== card.action_type) return false;
            return await resumeConfirmedAction(sessionId, result, parent, allowed);
          } finally {
            release();
          }
        },
      };
    },
    shareEditedUpload(sessionId, key, upload) {
      if (!shared || disposed || !isForeground() || reportedSession !== sessionId) return Promise.reject(new Error('Session changed'));
      if (!editedUploads.has(key)) {
        if (editedUploads.size >= 16) editedUploads.delete(editedUploads.keys().next().value);
        // Keep only the verified identity (or the uncertain outcome), never
        // a second write when a task and a letter refer to the same receipt.
        editedUploads.set(key, upload());
      }
      return editedUploads.get(key);
    },
    handleFrameMessage(event) {
      if (disposed || !event || localHistoryOnly) return;
      const frameWindow = getFrameWindow();
      if (!frameWindow || event.source !== frameWindow) return;

      const message = validateOpencodeFrameMessage(event.data, token);
      if (!message) return;

      if (message.type === 'opencode.activeSession') {
        if (reportedSession !== message.sessionId) {
          const previousSession = reportedSession;
          sessionRevision += 1;
          userGeneration++;
          editedUploads.clear();
          reportedSession = message.sessionId;
          drainUploadGate();
          // Unbound approved bytes belong to the tab they were uploaded in; the initial
          // null-to-session assignment is not a switch and must not clear them.
          if (previousSession != null) { mailUploads?.reset(); uploadRefreshSession = null; }
        }
        onActiveSession?.(message.sessionId);
        if (historySync && typeof message.sessionId === 'string') void historySync.recoverPending(message.sessionId);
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

    suspendSharedTransport() {
      if (disposed || !shared || localHistoryOnly || !hostReady || !frameHelloSeen) return null;
      hostReady = false;
      latchedHandshakeFrameState = null;
      clearGrantRefreshTimer();
      clearFrameHelloTimer();
      historySync?.dispose();
      resetHeldPrompts();
      // Ending an event stream starts OpenCode's catalog resync. Signal that boundary only
      // once the new channel is usable. Never carry input or API requests across a bind.
      const streams = [];
      for (const [requestId, request] of activeRequests) {
        if (request.hostOnly) continue;
        if (request.eventStream) streams.push(requestId);
        else handleHostError({ requestId, code: 'hub.bridge.disconnected', message: 'Соединение с ассистентом прервано. Перед повтором проверьте результат.' });
      }
      activeRequests.clear();
      return streams;
    },

    disconnect(reason) {
      // Terminal transport loss (shared relay socket closed, evicted, or refused): the
      // latched unavailable state reaches even a late-booting frame, every active request
      // is dropped with the controller and the lifecycle revoke is the only thing still sent.
      if (disposed) return;
      emitTerminalUnavailable(reason);
      disposeController();
    },

    start() {
      // Eager open: the grant fetch and native bind do not depend on anything the frame
      // produces, so waiting for the frame hello only serializes multi-second iframe boot
      // ahead of multi-second broker startup. Starting here overlaps the two; every frame
      // directed state is latched and replayed when the hello eventually arrives.
      startHandshake();
    },

    dispose: disposeController,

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

    // Foreground/visibility signal for the shared transcript: bounded bootstrap
    // re-scan, remote revision discovery and pending recovery of the open session.
    notifyHistoryVisible: () => {
      if (disposed || !hostReady || !historySync) return;
      historySync.noteVisible();
      if (typeof reportedSession === 'string') void historySync.recoverPending(reportedSession);
    },
    notifyHistoryHidden: () => {
      historySync?.stopRemotePolling();
    },
    installOcr,
    cancelOcr: () => stopOcr(null, true),
    readDocumentMail,
    // Archive-only readers: present solely on a bounded read-only controller, never
    // on the frame-serving one. Both are exact template GETs over validated ids.
    listLocalHistory: () => (localHistoryOnly
      ? readLocalJson('/api/session?limit=32&order=desc&parentID=null', (body) => body.data)
      : null),
    readLocalHistory: (id) => (localHistoryOnly && typeof id === 'string' && /^ses_[A-Za-z0-9]{26}$/.test(id)
      ? readLocalJson(`/api/session/${id}/message?limit=32&order=desc`, (body) => body.data)
      : null),
    // Shared-only host-mediated readers: present but inert (null) on any non-shared
    // controller, so a local desktop frame surface can never reach the export path.
    listSharedDocuments: (id) => (shared && !localHistoryOnly && typeof id === 'string'
      && /^ses_[A-Za-z0-9]{26}$/.test(id)
      ? readLocalJson(`/api/session/${id}/message?limit=32&order=desc`, (body) => body.data)
      : null),
    readSharedDocument: (doc, signal) => readSharedDocument(doc, signal),
    // Exact-turn report metadata reader for the multi-attachment bundle: trusted
    // controller only, valid for desktop and shared, never serialized to the frame.
    async readTaskReply(id, taskId) {
      const revision = sessionRevision;
      const current = () => !disposed && hostReady && isForeground() && reportedSession === id && revision === sessionRevision;
      if (!isHistorySessionId(id) || !taskId || !current()) return null;
      const reply = await readLocalJson(`/api/session/${id}/message?limit=${DOCUMENT_HISTORY_LIMIT}&order=desc`,
        body => latestTaskReply(body.data, taskId));
      return current() ? reply : null;
    },
    listReportDocuments,
    // Portal-only mail-upload surface: safe session-scoped listing and the exact-turn
    // auto-attach claim. Never serialized into postMessage — controller object only.
    listMailUploads: (sessionId, actionType) => (shared && !localHistoryOnly && mailUploads
      && typeof sessionId === 'string' && sessionStillLive(sessionId, actionType)
      ? mailUploads.list(sessionId)
      : []),
    canAttachDocument: sessionStillLive,
    claimMailUpload,
    claimSelectedMailUpload: (sessionId, actionId, row, actionType) => (mailUploads && validActionId(actionId) && sessionStillLive(sessionId, actionType)
      ? mailUploads.claimSelected(sessionId, actionId, row) : null),
    decideTemplate: templates.decide,
    decideSharedUpload,
    activeRequestCount: () => activeRequests.size,
    isHostReady: () => !disposed && hostReady,
    hasRunningTurn: async () => {
      if (localHistoryOnly) return false;
      for (const live of confirmations) if (live()) return true;
      if (historySync?.hasPendingSubagents()) return true;
      // The relay can acknowledge a submission before the worker publishes its state.
      if ([...activeRequests.values()].some((entry) => entry.admitting || entry.pendingPrompt) || now() - lastPromptAt < 2000) return true;
      if (!submittedSessions.size) return false;
      if (disposed || !hostReady) return null;
      return readLocalJson('/api/session/active', ({ data }) => {
        if (!isRecord(data)) return null;
        let unknown = false;
        for (const id of submittedSessions) {
          if (!Object.hasOwn(data, id)) continue;
          if (data[id]?.type === 'running') return true;
          unknown = true;
        }
        return unknown ? null : false;
      });
    },
    cancelPendingSharedOpen: () => {
      if (!shared || disposed || handshakeSettled) return;
      clearHandshakeTimer();
      clearGrantRefreshTimer();
    },
  };
};

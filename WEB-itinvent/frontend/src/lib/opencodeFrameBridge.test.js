import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOpencodeFrameBridgeController,
  createOpencodeUserBinding,
  generateOpencodeFrameToken,
  OPENCODE_FRAME_LIMITS,
  OPENCODE_HOST_LIMITS,
  validateOpencodeFrameMessage,
  validateOpencodeHostMessage,
  normalizeAssistantGrant,
} from './opencodeFrameBridge';

const TOKEN = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const lifecycleRequestIdMatcher = (kind) => expect.stringMatching(new RegExp(`^${kind}_[0-9a-f]{32}$`));
const REQUEST_ID = `req_${'a'.repeat(32)}`;
const SECOND_REQUEST_ID = `req_${'b'.repeat(32)}`;
const API_URL = 'https://hub-opencode.local/api/session';
const USER_BINDING = Object.freeze({ hubUserId: 7, hubUsername: 'admin', sessionGeneration: 3 });

const helloMessage = (overrides = {}) => ({
  version: 1,
  type: 'opencode.hello',
  token: TOKEN,
  transport: 'bridge',
  ...overrides,
});

const requestMessage = (overrides = {}) => ({
  version: 1,
  type: 'opencode.request',
  token: TOKEN,
  requestId: REQUEST_ID,
  method: 'POST',
  url: API_URL,
  path: '/api/session',
  headers: { 'content-type': 'application/json' },
  bodyBase64: null,
  ...overrides,
});

it('only relays DELETE for a bodyless session form dismissal', () => {
  const session = `/api/session/ses_${'a'.repeat(26)}`;
  const form = `${session}/form/frm_choice`;
  const request = (path, bodyBase64 = null) => requestMessage({
    method: 'DELETE', path, url: `https://hub-opencode.local${path}`, bodyBase64,
  });
  expect(validateOpencodeFrameMessage(request(form), TOKEN)).toBeTruthy();
  expect(validateOpencodeFrameMessage(request(session), TOKEN)).toBeFalsy();
  expect(validateOpencodeFrameMessage(request(`${form}?message=feedback`), TOKEN)).toBeFalsy();
  expect(validateOpencodeFrameMessage(request(form, 'e30='), TOKEN)).toBeFalsy();
});

const hostPostByController = new WeakMap();

const defaultAssistantGrant = (offsetMs = 3600_000) => ({
  grant: 'hubag1.testclaims.testsignature',
  expiresAt: new Date(Date.now() + offsetMs).toISOString(),
  profile: {
    version: 1,
    provider_id: 'hub',
    default_model: 'auto',
    models: [{ id: 'auto', name: 'HUB Assistant', tool_call: true, attachment: false, context_window: null, max_output_tokens: 8000 }],
    limits: { max_request_bytes: 160000, grant_ttl_seconds: 3600 },
  },
});

const createHarness = ({
  postToHost = vi.fn(() => true),
  getAssistantGrant = vi.fn(() => defaultAssistantGrant()),
  ...options
} = {}) => {
  const frameWindow = { postMessage: vi.fn() };
  const controller = createOpencodeFrameBridgeController({
    token: TOKEN,
    userBinding: USER_BINDING,
    getFrameWindow: () => frameWindow,
    postToHost,
    getAssistantGrant,
    ...options,
  });
  hostPostByController.set(controller, postToHost);
  return { controller, frameWindow, postToHost, getAssistantGrant };
};

const framePosts = (frameWindow, type) => (
  frameWindow.postMessage.mock.calls
    .map(([message]) => message)
    .filter((message) => message.type === type)
);

const hostMessages = (postToHost, type) => (
  postToHost.mock.calls
    .map(([message]) => message)
    .filter((message) => message.type === type)
);

const openRequestIdFor = (controller, postToHost) => (
  hostMessages(postToHost ?? hostPostByController.get(controller), 'opencode.open').at(-1)?.requestId
);

const completeNativeBind = (controller, type = 'opencode.openResult', postToHost) => {
  const openRequestId = openRequestIdFor(controller, postToHost);
  expect(openRequestId).toMatch(/^open_[0-9a-f]{32}$/);
  controller.handleHostMessage({
    version: 1,
    type,
    requestId: openRequestId,
    status: 'bound',
    workingDirectory: 'C:\\isolated\\project',
  });
};

const startReadyBridge = (harness) => {
  harness.controller.handleFrameMessage({ source: harness.frameWindow, data: helloMessage() });
  completeNativeBind(harness.controller, 'opencode.openResult', harness.postToHost);
};

const hostResponseStart = (requestId, overrides = {}) => ({
  version: 1,
  type: 'opencode.responseStart',
  requestId,
  status: 200,
  statusText: 'OK',
  headers: { 'content-type': 'application/json' },
  ...overrides,
});

describe('opencode frame bridge validation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a 128-bit lowercase hex token exclusively with crypto.getRandomValues', () => {
    const getRandomValues = vi.fn((bytes) => {
      bytes.forEach((_, index) => {
        bytes[index] = index;
      });
      return bytes;
    });

    expect(generateOpencodeFrameToken({ getRandomValues })).toBe('000102030405060708090a0b0c0d0e0f');
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(getRandomValues.mock.calls[0][0]).toHaveLength(16);
  });

  it('requires numeric user binding evidence and uses the documented username fallback', () => {
    expect(createOpencodeUserBinding({ id: 7, username: 'admin', sessionGeneration: 3 })).toEqual({
      hubUserId: 7,
      hubUsername: 'admin',
      sessionGeneration: 3,
    });
    expect(createOpencodeUserBinding({ id: 7, username: 'admin' })).toEqual({
      hubUserId: 7,
      hubUsername: 'admin',
    });
    expect(createOpencodeUserBinding({ id: 7, username: '' })).toEqual({
      hubUserId: 7,
      hubUsername: '7',
    });
    expect(createOpencodeUserBinding({ id: 7 })).toEqual({
      hubUserId: 7,
      hubUsername: '7',
    });

    for (const user of [
      { id: '7', username: 'admin' },
      { id: 0, username: 'admin' },
      { id: -1, username: 'admin' },
      { id: 1.5, username: 'admin' },
      { id: 7, username: 'admin\n' },
      { id: 7, username: 'admin', sessionGeneration: -1 },
      { id: 7, username: 'admin', sessionGeneration: '3' },
    ]) {
      expect(createOpencodeUserBinding(user)).toBeNull();
    }
  });

  it('rejects frame request messages with credentials, unknown fields or inconsistent targets', () => {
    const valid = requestMessage();
    expect(validateOpencodeFrameMessage(valid, TOKEN)).toBe(valid);

    const cases = [
      requestMessage({ headers: { authorization: 'Bearer secret' } }),
      requestMessage({ headers: { cookie: 'session=secret' } }),
      requestMessage({ url: 'https://evil.example/api/session' }),
      requestMessage({ url: API_URL, path: '/api/other' }),
      requestMessage({ requestId: 'req_static' }),
      requestMessage({ bodyBase64: 'not base64!' }),
      { ...requestMessage(), nativeAccess: true },
    ];

    for (const value of cases) {
      expect(validateOpencodeFrameMessage(value, TOKEN)).toBeNull();
    }
  });

  it('accepts only the closed startup milestone and handoff acknowledgement shapes from the frame', () => {
    const handoffId = `hnd_${'c'.repeat(32)}`;
    for (const phase of ['booting', 'shell', 'composer']) {
      expect(validateOpencodeFrameMessage({ version: 1, type: 'opencode.startup', token: TOKEN, phase }, TOKEN)).not.toBeNull();
    }
    expect(validateOpencodeFrameMessage({ version: 1, type: 'opencode.startup', token: TOKEN, phase: 'ready' }, TOKEN)).toBeNull();
    expect(validateOpencodeFrameMessage({ version: 1, type: 'opencode.startup', token: TOKEN, phase: 'shell', text: 'x' }, TOKEN)).toBeNull();
    expect(validateOpencodeFrameMessage({ version: 1, type: 'opencode.startup', token: 'b'.repeat(32), phase: 'shell' }, TOKEN)).toBeNull();
    const applied = { version: 1, type: 'opencode.startupHandoffApplied', token: TOKEN, handoffId };
    expect(validateOpencodeFrameMessage(applied, TOKEN)).toEqual(applied);
    expect(validateOpencodeFrameMessage({ ...applied, handoffId: 'hnd_short' }, TOKEN)).toBeNull();
    expect(validateOpencodeFrameMessage({ ...applied, text: 'echo' }, TOKEN)).toBeNull();
  });

  it('keeps the frame-side body schema limit while the desktop relay limit is enforced separately', () => {
    const tooLarge = Buffer.alloc(OPENCODE_FRAME_LIMITS.requestBodyBytes + 1).toString('base64');
    expect(validateOpencodeFrameMessage(requestMessage({ bodyBase64: tooLarge }), TOKEN)).toBeNull();

    const atLimit = Buffer.alloc(OPENCODE_FRAME_LIMITS.requestBodyBytes).toString('base64');
    expect(validateOpencodeFrameMessage(requestMessage({ bodyBase64: atLimit }), TOKEN)).not.toBeNull();
  });

  it('validates instance-scoped native host envelopes exactly and rejects oversized or legacy-shaped messages', () => {
    const responseStart = hostResponseStart(REQUEST_ID);
    expect(validateOpencodeHostMessage(responseStart)).toEqual(responseStart);
    expect(validateOpencodeHostMessage({
      version: 1,
      type: 'opencode.error',
      requestId: TOKEN,
      code: 'relay-unavailable',
      message: 'missing runtime',
    })).toEqual({
      version: 1,
      type: 'opencode.error',
      requestId: TOKEN,
      code: 'relay-unavailable',
      message: 'missing runtime',
    });

    const oversizedChunk = Buffer.alloc(OPENCODE_HOST_LIMITS.responseChunkBytes + 1).toString('base64');
    const invalid = [
      { ...responseStart, token: TOKEN },
      { version: 1, type: 'opencode.openResult', requestId: TOKEN, status: 'bound' },
      // The controller never sends opencode.bind or opencode.close, so their results can never
      // be legitimate answers on this channel and fail validation like any other unknown type.
      { version: 1, type: 'opencode.bindResult', requestId: TOKEN, status: 'bound', workingDirectory: 'C:\\isolated' },
      { version: 1, type: 'opencode.closeResult', requestId: TOKEN, status: 'closed', workingDirectory: null },
      { version: 1, type: 'opencode.responseEnd', requestId: REQUEST_ID, error: null },
      { version: 1, type: 'opencode.responseData', requestId: REQUEST_ID, dataBase64: oversizedChunk },
      { version: 1, type: 'opencode.error', requestId: TOKEN, code: `x${'x'.repeat(128)}`, message: 'too long' },
      { version: 1, type: 'opencode.ready', token: TOKEN },
    ];

    for (const value of invalid) {
      expect(validateOpencodeHostMessage(value)).toBeNull();
    }
  });
});

describe('opencode frame bridge controller', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores frame messages from another window or with another token', () => {
    const { controller, frameWindow, postToHost } = createHarness();

    controller.handleFrameMessage({ source: {}, data: helloMessage() });
    controller.handleFrameMessage({ source: frameWindow, data: helloMessage({ token: 'f'.repeat(32) }) });

    expect(postToHost).not.toHaveBeenCalled();
  });

  it('requires the assistant grant provider because a grant-less open can never serve post-V3', () => {
    expect(() => createOpencodeFrameBridgeController({
      token: TOKEN,
      userBinding: USER_BINDING,
      getFrameWindow: () => null,
      postToHost: () => true,
    })).toThrow('getAssistantGrant is required');
  });

  it('translates hello into exact instance-scoped opencode.open and streams native responses back with the frame token', () => {
    const { controller, frameWindow, postToHost } = createHarness();

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });

    expect(postToHost).toHaveBeenCalledTimes(1);
    expect(postToHost.mock.calls[0][0]).toEqual({
      version: 1,
      type: 'opencode.open',
      requestId: lifecycleRequestIdMatcher('open'),
      instanceId: TOKEN,
      user: {
        hubUserId: 7,
        hubUsername: 'admin',
        sessionGeneration: 3,
      },
      assistantGrant: defaultAssistantGrant(),
    });

    completeNativeBind(controller, 'opencode.openResult', postToHost);
    expect(framePosts(frameWindow, 'opencode.ready')).toEqual([
      { version: 1, type: 'opencode.ready', token: TOKEN },
    ]);

    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });
    expect(postToHost.mock.calls[1][0]).toEqual({
      version: 1,
      type: 'opencode.apiRequest',
      requestId: REQUEST_ID,
      instanceId: TOKEN,
      method: 'POST',
      path: '/api/session',
      headers: { 'content-type': 'application/json' },
    });
    expect(postToHost.mock.calls[1][0]).not.toHaveProperty('token');
    expect(postToHost.mock.calls[1][0]).not.toHaveProperty('url');
    expect(postToHost.mock.calls[1][0]).not.toHaveProperty('bodyBase64');

    controller.handleHostMessage(hostResponseStart(REQUEST_ID, {
      statusText: null,
      headers: { 'Content-Type': 'application/json' },
    }));
    controller.handleHostMessage({
      version: 1,
      type: 'opencode.responseData',
      requestId: REQUEST_ID,
      dataBase64: 'aGk=',
    });
    controller.handleHostMessage({
      version: 1,
      type: 'opencode.responseEnd',
      requestId: REQUEST_ID,
    });

    expect(framePosts(frameWindow, 'opencode.responseStart')).toEqual([
      expect.objectContaining({
        token: TOKEN,
        requestId: REQUEST_ID,
        status: 200,
        statusText: '',
        headers: { 'content-type': 'application/json' },
      }),
    ]);
    expect(framePosts(frameWindow, 'opencode.responseData')).toEqual([
      expect.objectContaining({ token: TOKEN, requestId: REQUEST_ID, dataBase64: 'aGk=' }),
    ]);
    expect(framePosts(frameWindow, 'opencode.responseEnd')).toEqual([
      expect.objectContaining({ token: TOKEN, requestId: REQUEST_ID, error: null }),
    ]);

    const forwardedAfterEnd = frameWindow.postMessage.mock.calls.length;
    controller.handleHostMessage({
      version: 1,
      type: 'opencode.responseData',
      requestId: REQUEST_ID,
      dataBase64: 'bGF0ZQ==',
    });
    expect(frameWindow.postMessage.mock.calls.length).toBe(forwardedAfterEnd);
  });

  it('ignores a bindResult-shaped host message because the controller never binds', () => {
    const { controller, frameWindow } = createHarness();

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    completeNativeBind(controller, 'opencode.bindResult');

    expect(controller.isHostReady()).toBe(false);
    expect(framePosts(frameWindow, 'opencode.ready')).toHaveLength(0);
  });

  it('treats the removed mock transport label as malformed input instead of a mode', () => {
    const { controller, frameWindow, postToHost } = createHarness();

    for (const transport of ['mock', 'MOCK', 'bridge ', '', null, undefined]) {
      controller.handleFrameMessage({ source: frameWindow, data: helloMessage({ transport }) });
    }

    expect(postToHost).not.toHaveBeenCalled();
    expect(framePosts(frameWindow, 'opencode.unavailable')).toHaveLength(0);
    expect(framePosts(frameWindow, 'opencode.ready')).toHaveLength(0);
  });

  it('makes bridge mode unavailable without weak or missing user binding evidence', () => {
    const { controller, frameWindow, postToHost } = createHarness({ userBinding: null });

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });

    expect(postToHost).not.toHaveBeenCalled();
    expect(framePosts(frameWindow, 'opencode.unavailable')).toEqual([
      expect.objectContaining({ token: TOKEN, reason: 'invalid-user-binding' }),
    ]);
  });

  it('does not relay opencode requests before the native bind completes', () => {
    const { controller, frameWindow, postToHost } = createHarness();

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });

    expect(hostMessages(postToHost, 'opencode.apiRequest')).toHaveLength(0);
    expect(framePosts(frameWindow, 'opencode.responseStart')[0]).toEqual(
      expect.objectContaining({ status: 503, requestId: REQUEST_ID }),
    );
    const errorBody = frameWindow.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'opencode.responseData')
      .map((message) => atob(message.dataBase64))
      .join('\n');
    expect(errorBody).toContain('bridge is not ready');
    expect(errorBody).not.toContain('mock');
  });

  it('translates a native pre-readiness error into frame unavailable using the host error code', () => {
    const { controller, frameWindow } = createHarness();

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    controller.handleHostMessage({
      version: 1,
      type: 'opencode.error',
      requestId: openRequestIdFor(controller),
      code: 'relay-unavailable',
      message: 'The OpenCode relay is not configured.',
    });

    expect(controller.isHostReady()).toBe(false);
    expect(framePosts(frameWindow, 'opencode.unavailable')).toEqual([
      expect.objectContaining({ token: TOKEN, reason: 'relay-unavailable' }),
    ]);
  });

  it('translates every post-readiness native error into responseEnd error for the target request', () => {
    const { controller, frameWindow } = createHarness();
    startReadyBridge({ controller, frameWindow });
    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });

    controller.handleHostMessage({
      version: 1,
      type: 'opencode.error',
      requestId: REQUEST_ID,
      code: 'endpoint-denied',
      message: 'The endpoint is outside the relay allowlist.',
    });

    expect(framePosts(frameWindow, 'opencode.responseStart')).toHaveLength(0);
    expect(framePosts(frameWindow, 'opencode.responseEnd')).toEqual([
      {
        version: 1,
        type: 'opencode.responseEnd',
        token: TOKEN,
        requestId: REQUEST_ID,
        error: {
          code: 'endpoint-denied',
          message: 'The endpoint is outside the relay allowlist.',
        },
      },
    ]);
    expect(controller.activeRequestCount()).toBe(0);
  });

  it('enforces the native apiRequest body limit with an explicit 413 and no host relay', () => {
    const { controller, frameWindow, postToHost } = createHarness();
    startReadyBridge({ controller, frameWindow });

    const atNativeLimit = Buffer.alloc(OPENCODE_HOST_LIMITS.requestBodyBytes).toString('base64');
    controller.handleFrameMessage({
      source: frameWindow,
      data: requestMessage({ bodyBase64: atNativeLimit }),
    });
    expect(hostMessages(postToHost, 'opencode.apiRequest')).toHaveLength(1);
    expect(hostMessages(postToHost, 'opencode.apiRequest')[0].bodyBase64).toBe(atNativeLimit);

    const tooLargeForNative = Buffer.alloc(OPENCODE_HOST_LIMITS.requestBodyBytes + 1).toString('base64');
    controller.handleFrameMessage({
      source: frameWindow,
      data: requestMessage({ requestId: SECOND_REQUEST_ID, bodyBase64: tooLargeForNative }),
    });

    expect(hostMessages(postToHost, 'opencode.apiRequest')).toHaveLength(1);
    expect(framePosts(frameWindow, 'opencode.responseStart').at(-1)).toEqual(
      expect.objectContaining({ status: 413, requestId: SECOND_REQUEST_ID }),
    );
  });

  it('stops relaying valid frame requests after the per-token rolling rate budget', () => {
    const { controller, frameWindow, postToHost } = createHarness({ maxRequestsPerMinute: 2 });
    startReadyBridge({ controller, frameWindow });

    for (const suffix of ['a', 'b', 'c']) {
      controller.handleFrameMessage({
        source: frameWindow,
        data: requestMessage({ requestId: `req_${suffix.repeat(32)}` }),
      });
    }

    expect(hostMessages(postToHost, 'opencode.apiRequest')).toHaveLength(2);
    expect(framePosts(frameWindow, 'opencode.responseEnd').at(-1)).toEqual(
      expect.objectContaining({
        requestId: `req_${'c'.repeat(32)}`,
        error: expect.objectContaining({ code: 'hub.bridge.request-limit' }),
      }),
    );
  });

  it('applies one combined rolling quota across upload chunks and interactive requests', () => {
    const { controller, frameWindow, postToHost } = createHarness({
      maxRequestsPerMinute: 10,
      maxUploadChunkRequestsPerMinute: 10,
      maxTotalRequestsPerMinute: 3,
    });
    startReadyBridge({ controller, frameWindow });
    const uploadRequest = (index) => {
      const id = index.toString(16).padStart(32, '0');
      const path = `/api/hub-documents/upload?id=${id}&ext=png&last=0`;
      return requestMessage({
        requestId: `req_${id}`,
        path,
        url: `https://hub-opencode.local${path}`,
      });
    };

    for (const index of [1, 2]) {
      controller.handleFrameMessage({ source: frameWindow, data: uploadRequest(index) });
    }
    controller.handleFrameMessage({
      source: frameWindow,
      data: requestMessage({ requestId: `req_${'f'.repeat(32)}` }),
    });
    controller.handleFrameMessage({
      source: frameWindow,
      data: requestMessage({ requestId: `req_${'e'.repeat(32)}` }),
    });

    expect(hostMessages(postToHost, 'opencode.apiRequest')).toHaveLength(3);
    expect(framePosts(frameWindow, 'opencode.responseEnd').at(-1)).toEqual(
      expect.objectContaining({
        requestId: `req_${'e'.repeat(32)}`,
        error: expect.objectContaining({ code: 'hub.bridge.request-limit' }),
      }),
    );
  });

  it('uses a separate bounded quota for upload chunks without consuming interactive requests', () => {
    const { controller, frameWindow, postToHost } = createHarness({
      maxRequestsPerMinute: 1,
      maxUploadChunkRequestsPerMinute: 3,
    });
    startReadyBridge({ controller, frameWindow });
    const uploadRequest = (index) => {
      const id = index.toString(16).padStart(32, '0');
      const path = `/api/hub-documents/upload?id=${id}&ext=png&last=0`;
      return requestMessage({
        requestId: `req_${index.toString(16).padStart(32, '0')}`,
        path,
        url: `https://hub-opencode.local${path}`,
      });
    };

    for (const index of [1, 2, 3, 4]) {
      controller.handleFrameMessage({ source: frameWindow, data: uploadRequest(index) });
    }
    expect(hostMessages(postToHost, 'opencode.apiRequest')).toHaveLength(3);

    controller.handleFrameMessage({
      source: frameWindow,
      data: requestMessage({ requestId: `req_${'f'.repeat(32)}` }),
    });
    expect(hostMessages(postToHost, 'opencode.apiRequest')).toHaveLength(4);

    controller.handleFrameMessage({
      source: frameWindow,
      data: requestMessage({ requestId: `req_${'e'.repeat(32)}` }),
    });
    expect(hostMessages(postToHost, 'opencode.apiRequest')).toHaveLength(4);
  });

  it('times out native binds, revokes the abandoned lifecycle once and ignores a late result', () => {
    const { controller, frameWindow, postToHost } = createHarness({ handshakeTimeoutMs: 50 });

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    vi.advanceTimersByTime(51);

    expect(framePosts(frameWindow, 'opencode.unavailable')).toEqual([
      expect.objectContaining({ reason: 'handshake-timeout' }),
    ]);
    expect(hostMessages(postToHost, 'opencode.revoke')).toEqual([
      {
        version: 1,
        type: 'opencode.revoke',
        requestId: lifecycleRequestIdMatcher('revoke'),
        instanceId: TOKEN,
      },
    ]);

    const forwarded = frameWindow.postMessage.mock.calls.length;
    completeNativeBind(controller, 'opencode.openResult', postToHost);
    expect(frameWindow.postMessage.mock.calls.length).toBe(forwarded);
    expect(controller.isHostReady()).toBe(false);

    postToHost.mockClear();
    controller.dispose();
    expect(postToHost).not.toHaveBeenCalled();
  });

  it('sends one narrow native revoke for a contacted broker even when dispose is repeated', () => {
    const { controller, frameWindow, postToHost } = createHarness();

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    postToHost.mockClear();
    controller.dispose();
    controller.dispose();

    expect(postToHost).toHaveBeenCalledTimes(1);
    expect(postToHost).toHaveBeenCalledWith({
      version: 1,
      type: 'opencode.revoke',
      requestId: lifecycleRequestIdMatcher('revoke'),
      instanceId: TOKEN,
    });
  });

  it('never emits the close-without-revoke lifecycle verb, even for legacy dispose reasons', () => {
    const { controller, frameWindow, postToHost } = createHarness();

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    postToHost.mockClear();
    // Pre-cleanup callers could pass a close-style reason; the argument no longer exists and a
    // dangling un-revoked binding must never be possible, so even a legacy call shape revokes.
    controller.dispose('component-unmount');

    expect(hostMessages(postToHost, 'opencode.close')).toHaveLength(0);
    expect(hostMessages(postToHost, 'opencode.revoke')).toEqual([
      {
        version: 1,
        type: 'opencode.revoke',
        requestId: lifecycleRequestIdMatcher('revoke'),
        instanceId: TOKEN,
      },
    ]);
  });

  it('ignores late native lifecycle and response results after listener disposal', () => {
    const { controller, frameWindow } = createHarness();
    startReadyBridge({ controller, frameWindow });
    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });

    controller.dispose();
    frameWindow.postMessage.mockClear();
    completeNativeBind(controller);
    controller.handleHostMessage(hostResponseStart(REQUEST_ID));
    controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId: REQUEST_ID, dataBase64: 'QQ==' });
    controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: REQUEST_ID });

    expect(frameWindow.postMessage).not.toHaveBeenCalled();
    expect(controller.isHostReady()).toBe(false);
    expect(controller.activeRequestCount()).toBe(0);
  });

  it('translates frame aborts into exact instance-scoped native cancel messages', () => {
    const { controller, frameWindow, postToHost } = createHarness();
    startReadyBridge({ controller, frameWindow });
    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });
    controller.handleFrameMessage({
      source: frameWindow,
      data: {
        version: 1,
        type: 'opencode.abort',
        token: TOKEN,
        requestId: REQUEST_ID,
      },
    });

    expect(hostMessages(postToHost, 'opencode.cancel')).toEqual([
      {
        version: 1,
        type: 'opencode.cancel',
        requestId: `cancel_${REQUEST_ID}`,
        instanceId: TOKEN,
        targetRequestId: REQUEST_ID,
      },
    ]);
    expect(controller.activeRequestCount()).toBe(0);
  });

  it('keeps parallel request ids isolated while native response chunks interleave', () => {
    const { controller, frameWindow } = createHarness();
    startReadyBridge({ controller, frameWindow });

    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });
    controller.handleFrameMessage({
      source: frameWindow,
      data: requestMessage({ requestId: SECOND_REQUEST_ID }),
    });

    controller.handleHostMessage(hostResponseStart(SECOND_REQUEST_ID));
    controller.handleHostMessage(hostResponseStart(REQUEST_ID));
    controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId: REQUEST_ID, dataBase64: 'QQ==' });
    controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId: SECOND_REQUEST_ID, dataBase64: 'Qg==' });
    controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: SECOND_REQUEST_ID });
    controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: REQUEST_ID });

    const data = framePosts(frameWindow, 'opencode.responseData');
    expect(data.filter((message) => message.requestId === REQUEST_ID).map((message) => message.dataBase64)).toEqual(['QQ==']);
    expect(data.filter((message) => message.requestId === SECOND_REQUEST_ID).map((message) => message.dataBase64)).toEqual(['Qg==']);
    expect(framePosts(frameWindow, 'opencode.responseEnd')).toHaveLength(2);
    expect(controller.activeRequestCount()).toBe(0);
  });

  it('enforces the native 16 KiB host chunk validation before forwarding data', () => {
    const { controller, frameWindow } = createHarness();
    startReadyBridge({ controller, frameWindow });
    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });
    controller.handleHostMessage(hostResponseStart(REQUEST_ID));

    const atLimit = Buffer.alloc(OPENCODE_HOST_LIMITS.responseChunkBytes).toString('base64');
    const tooLarge = Buffer.alloc(OPENCODE_HOST_LIMITS.responseChunkBytes + 1).toString('base64');
    controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId: REQUEST_ID, dataBase64: atLimit });
    controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId: REQUEST_ID, dataBase64: tooLarge });

    expect(framePosts(frameWindow, 'opencode.responseData')).toEqual([
      expect.objectContaining({ requestId: REQUEST_ID, dataBase64: atLimit }),
    ]);
  });

  it('terminates non-event responses over 8 MiB with a protocol error and native cancel', () => {
    const { controller, frameWindow, postToHost } = createHarness();
    startReadyBridge({ controller, frameWindow });
    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });
    controller.handleHostMessage(hostResponseStart(REQUEST_ID));

    const chunk = Buffer.alloc(OPENCODE_HOST_LIMITS.responseChunkBytes).toString('base64');
    const chunksAtLimit = OPENCODE_FRAME_LIMITS.nonEventResponseBytes / OPENCODE_HOST_LIMITS.responseChunkBytes;
    for (let index = 0; index < chunksAtLimit; index += 1) {
      controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId: REQUEST_ID, dataBase64: chunk });
    }
    expect(framePosts(frameWindow, 'opencode.responseEnd')).toHaveLength(0);

    controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId: REQUEST_ID, dataBase64: chunk });
    expect(framePosts(frameWindow, 'opencode.responseEnd')).toEqual([
      expect.objectContaining({
        requestId: REQUEST_ID,
        error: expect.objectContaining({ code: 'hub.bridge.response-too-large' }),
      }),
    ]);
    expect(hostMessages(postToHost, 'opencode.cancel')).toHaveLength(1);
  });

  it('does not apply the non-event byte cap to SSE streams', () => {
    const { controller, frameWindow } = createHarness();
    startReadyBridge({ controller, frameWindow });
    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });
    controller.handleHostMessage(hostResponseStart(REQUEST_ID, {
      headers: { 'content-type': 'text/event-stream' },
    }));

    const chunk = Buffer.alloc(OPENCODE_HOST_LIMITS.responseChunkBytes).toString('base64');
    const chunksOverNonEventLimit = (OPENCODE_FRAME_LIMITS.nonEventResponseBytes / OPENCODE_HOST_LIMITS.responseChunkBytes) + 1;
    for (let index = 0; index < chunksOverNonEventLimit; index += 1) {
      controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId: REQUEST_ID, dataBase64: chunk });
    }

    expect(framePosts(frameWindow, 'opencode.responseData')).toHaveLength(chunksOverNonEventLimit);
    expect(framePosts(frameWindow, 'opencode.responseEnd')).toHaveLength(0);
  });
});


describe('assistant grant mediation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const validGrant = (offsetMs = 10_000) => ({
    grant: 'hubag1.testclaims.testsignature',
    expiresAt: new Date(Date.now() + offsetMs).toISOString(),
    profile: {
      version: 1,
      provider_id: 'hub',
      default_model: 'auto',
      models: [{ id: 'auto', name: 'HUB Assistant', tool_call: true, attachment: false, context_window: null, max_output_tokens: 8000 }],
      limits: { max_request_bytes: 160000, grant_ttl_seconds: 60 },
    },
  });

  it('accepts only the bounded closed assistant grant/profile envelope', () => {
    expect(normalizeAssistantGrant(validGrant())).not.toBeNull();
    const withWeb = normalizeAssistantGrant({ ...validGrant(), profile: { ...validGrant().profile, web: { enabled: false } } });
    expect(withWeb).not.toBeNull();
    expect(withWeb.profile).not.toHaveProperty('web');

    const employee = {
      username: 'ivan.petrov',
      display_name: 'Иван Петров',
      position: 'Системный администратор',
      department: null,
    };
    const withEmployee = normalizeAssistantGrant({ ...validGrant(), employee });
    expect(withEmployee).not.toBeNull();
    expect(withEmployee.employee).toEqual(employee);
    for (const invalidEmployee of [
      null,
      { ...employee, unexpected: true },
      { ...employee, username: `x${'x'.repeat(128)}` },
      { ...employee, display_name: 'Иван\nПетров' },
      { ...employee, position: 7 },
    ]) {
      expect(normalizeAssistantGrant({ ...validGrant(), employee: invalidEmployee })).toBeNull();
    }

    const modelEntry = (id) => ({ id, name: `HUB ${id}`, tool_call: true, attachment: false, context_window: null, max_output_tokens: 8000 });
    const inconsistent = (profileOverrides) => ({ ...validGrant(), profile: { ...validGrant().profile, ...profileOverrides } });
    for (const value of [
      { ...validGrant(), grant: 'Bearer token' },
      { ...validGrant(), grant: 'hubag1.' + 'a'.repeat(2048) + '.x' },
      { ...validGrant(), expiresAt: 'not-a-date' },
      inconsistent({ provider_id: 'opencode' }),
      // The default model must be one of the envelope's own models; which aliases exist at all
      // is server/broker policy, but an internally inconsistent envelope is malformed input.
      inconsistent({ default_model: 'missing' }),
      inconsistent({ models: [] }),
      inconsistent({ models: [modelEntry('auto'), modelEntry('auto')] }),
      inconsistent({ models: [modelEntry('')] }),
      inconsistent({ models: [modelEntry(`x${'x'.repeat(32)}`)] }),
      inconsistent({ models: [modelEntry('auto\n')] }),
      inconsistent({ models: ['auto', 'fast', 'reasoning', 'vision', 'extra'].map(modelEntry) }),
      inconsistent({ default_model: '' }),
      { ...validGrant(), extra: true },
    ]) {
      expect(normalizeAssistantGrant(value)).toBeNull();
    }
  });

  it('accepts novel server-side model aliases because approval is broker policy, not React shape', () => {
    const modelEntry = (id) => ({ id, name: `HUB ${id}`, tool_call: true, attachment: false, context_window: null, max_output_tokens: 8000 });
    const novel = {
      ...validGrant(),
      profile: {
        ...validGrant().profile,
        default_model: 'fast-pro',
        models: [modelEntry('fast-pro'), modelEntry('reasoning-max')],
      },
    };

    const normalized = normalizeAssistantGrant(novel);
    expect(normalized).not.toBeNull();
    expect(normalized.profile.default_model).toBe('fast-pro');
  });

  it('adds assistantGrant only to the native open message and never sends it to the iframe', () => {
    const grant = validGrant();
    const getAssistantGrant = vi.fn(() => grant);
    const { controller, frameWindow, postToHost } = createHarness({ getAssistantGrant });

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });

    expect(getAssistantGrant).toHaveBeenCalledTimes(1);
    const open = hostMessages(postToHost, 'opencode.open')[0];
    expect(open.assistantGrant).toEqual(grant);
    expect(open.user).toEqual({ hubUserId: 7, hubUsername: 'admin', sessionGeneration: 3 });
    expect(JSON.stringify(frameWindow.postMessage.mock.calls)).not.toContain('hubag1.');
  });

  it('refreshes the grant near eighty percent of its remaining ttl through the native grant message', async () => {
    const first = validGrant(10_000);
    const second = { ...validGrant(20_000), grant: 'hubag1.nextclaims.nextsignature' };
    const getAssistantGrant = vi.fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const { controller, frameWindow, postToHost } = createHarness({ getAssistantGrant });

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    await vi.advanceTimersByTimeAsync(8_000);

    expect(getAssistantGrant).toHaveBeenCalledTimes(2);
    expect(hostMessages(postToHost, 'opencode.grant')).toEqual([
      expect.objectContaining({
        type: 'opencode.grant',
        instanceId: TOKEN,
        grant: second.grant,
        expiresAt: second.expiresAt,
      }),
    ]);
    expect(hostMessages(postToHost, 'opencode.grant')[0]).not.toHaveProperty('profile');
    expect(JSON.stringify(frameWindow.postMessage.mock.calls)).not.toContain('hubag1.');
  });

  it('fails closed with the existing unavailable UI when grant acquisition fails', () => {
    const getAssistantGrant = vi.fn(() => { throw new Error('denied'); });
    const { controller, frameWindow, postToHost } = createHarness({ getAssistantGrant });

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });

    expect(hostMessages(postToHost, 'opencode.open')).toHaveLength(0);
    expect(framePosts(frameWindow, 'opencode.unavailable')).toEqual([
      expect.objectContaining({ reason: 'assistant-grant-failed' }),
    ]);
  });
});


describe('eager overlap handshake', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('start() posts the instance-scoped opencode.open before any frame hello', () => {
    const { controller, postToHost } = createHarness();

    controller.start();

    expect(hostMessages(postToHost, 'opencode.open')).toEqual([
      expect.objectContaining({
        version: 1,
        type: 'opencode.open',
        requestId: lifecycleRequestIdMatcher('open'),
        instanceId: TOKEN,
      }),
    ]);
    expect(hostMessages(postToHost, 'opencode.open')[0].assistantGrant).toBeTruthy();
  });

  it('replays opencode.ready when the frame hello arrives after the bind completed', () => {
    const { controller, frameWindow, postToHost } = createHarness();

    controller.start();
    completeNativeBind(controller, 'opencode.openResult', postToHost);
    expect(framePosts(frameWindow, 'opencode.ready')).toHaveLength(1);

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });

    expect(framePosts(frameWindow, 'opencode.ready')).toHaveLength(2);
    expect(controller.isHostReady()).toBe(true);
  });

  it('replays the latched opencode.unavailable when hello arrives after a rejected bind', () => {
    const { controller, frameWindow, postToHost } = createHarness();
    const openRequestId = () => hostMessages(postToHost, 'opencode.open').at(-1)?.requestId;

    controller.start();
    controller.handleHostMessage({
      version: 1,
      type: 'opencode.error',
      requestId: openRequestId(),
      code: 'assistant-grant-invalid',
      message: 'rejected',
    });
    expect(framePosts(frameWindow, 'opencode.unavailable')).toHaveLength(1);

    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });

    expect(framePosts(frameWindow, 'opencode.unavailable')).toHaveLength(2);
    expect(framePosts(frameWindow, 'opencode.unavailable').at(-1)).toEqual(
      expect.objectContaining({ reason: 'assistant-grant-invalid' }),
    );
  });

  it('revokes the bound lifecycle once when the frame never says hello', () => {
    const { controller, frameWindow, postToHost } = createHarness({ frameHelloTimeoutMs: 60 });

    controller.start();
    completeNativeBind(controller, 'opencode.openResult', postToHost);
    expect(hostMessages(postToHost, 'opencode.revoke')).toHaveLength(0);

    vi.advanceTimersByTime(61);

    expect(hostMessages(postToHost, 'opencode.revoke')).toEqual([
      {
        version: 1,
        type: 'opencode.revoke',
        requestId: lifecycleRequestIdMatcher('revoke'),
        instanceId: TOKEN,
      },
    ]);
    expect(framePosts(frameWindow, 'opencode.unavailable').at(-1)).toEqual(
      expect.objectContaining({ reason: 'handshake-timeout' }),
    );
    expect(controller.isHostReady()).toBe(false);

    postToHost.mockClear();
    controller.dispose();
    expect(postToHost).not.toHaveBeenCalled();
  });

  it('keeps the bound lifecycle when the frame hello arrives before the watchdog', () => {
    const { controller, frameWindow, postToHost } = createHarness({ frameHelloTimeoutMs: 60 });

    controller.start();
    completeNativeBind(controller, 'opencode.openResult', postToHost);
    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });

    vi.advanceTimersByTime(600);

    expect(hostMessages(postToHost, 'opencode.revoke')).toHaveLength(0);
    expect(controller.isHostReady()).toBe(true);
  });

  it('a repeated hello after settle does not restart or duplicate the lifecycle', () => {
    const { controller, frameWindow, postToHost } = createHarness();

    controller.start();
    completeNativeBind(controller, 'opencode.openResult', postToHost);
    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });

    expect(hostMessages(postToHost, 'opencode.open')).toHaveLength(1);
    expect(framePosts(frameWindow, 'opencode.ready')).toHaveLength(3);
  });
});

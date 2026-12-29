/* global Buffer, atob, btoa, TextEncoder, TextDecoder, URL */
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

const packageProgress = (controller, overrides = {}) => ({
  version: 1, type: 'opencode.packageProgress', requestId: openRequestIdFor(controller),
  stage: 'download', receivedBytes: 0, totalBytes: 1024 ** 3, ...overrides,
});

const packageStatus = (controller, overrides = {}) => ({
  version: 1, type: 'opencode.packageStatus', requestId: openRequestIdFor(controller),
  agentInstalled: false, ocrInstalled: false, agentBytes: 1, ocrBytes: 1024 ** 3, ...overrides,
});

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

  it('relays a full UTF-8 session prompt with its display echo, rejects excess text and leaves other routes narrow', () => {
    const { controller, frameWindow, postToHost } = createHarness();
    startReadyBridge({ controller, frameWindow });
    const path = '/api/session/ses_' + 'a'.repeat(26) + '/prompt';
    const prompt = (text, requestId) => requestMessage({
      path, url: 'https://hub-opencode.local' + path, requestId,
      bodyBase64: Buffer.from(JSON.stringify({ id: 'msg_14', text, metadata: { displayText: text } })).toString('base64'),
    });
    const text = '😀'.repeat(32768);
    const payload = prompt(text, REQUEST_ID);
    expect(validateOpencodeFrameMessage(requestMessage({ bodyBase64: payload.bodyBase64 }), TOKEN)).toBeNull();
    controller.handleFrameMessage({ source: frameWindow, data: payload });
    controller.handleFrameMessage({ source: frameWindow, data: prompt(text + 'x', SECOND_REQUEST_ID) });
    const requests = hostMessages(postToHost, 'opencode.apiRequest');
    expect(requests).toHaveLength(1);
    expect(JSON.parse(Buffer.from(requests[0].bodyBase64, 'base64').toString('utf8')).text).toBe(text);
    expect(framePosts(frameWindow, 'opencode.responseStart').at(-1)).toMatchObject({
      requestId: SECOND_REQUEST_ID, status: 413,
    });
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

  it.each([0, 1024 ** 3])('accepts one native package status with ocrBytes=%i without giving the frame install authority', (ocrBytes) => {
    const onPackageStatus = vi.fn();
    const onPackageProgress = vi.fn();
    const onBridgeStatusChange = vi.fn();
    const { controller, frameWindow, postToHost } = createHarness({ onPackageStatus, onPackageProgress, onBridgeStatusChange });
    controller.handleFrameMessage({ source: frameWindow, data: helloMessage({ installPackage: 'agent' }) });
    expect(postToHost).not.toHaveBeenCalled();
    controller.start();
    expect(hostMessages(postToHost, 'opencode.open')[0]).not.toHaveProperty('installPackage');
    const status = packageStatus(controller, { ocrBytes });
    controller.handleFrameMessage({ source: frameWindow, data: { ...status, token: TOKEN } });
    for (const invalid of [
      { version: 2 }, { token: TOKEN }, { requestId: REQUEST_ID }, { agentInstalled: 0 }, { ocrInstalled: 'false' },
      { agentBytes: 0 }, { agentBytes: 1.1 }, { agentBytes: 1024 ** 3 + 1 }, { ocrBytes: '1' }, { ocrBytes: -1 },
      { ocrBytes: '0' }, { ocrBytes: null }, { ocrBytes: NaN }, { ocrBytes: 0.5 }, { ocrBytes: 0, ocrInstalled: true },
      { ocrBytes: 1024 ** 3 + 1 }, { installPackage: 'agent' },
    ]) controller.handleHostMessage({ ...status, ...invalid });
    expect(onPackageStatus).not.toHaveBeenCalled();
    controller.handleHostMessage(status);
    controller.handleHostMessage(packageStatus(controller, { agentInstalled: true }));
    controller.handleHostMessage(packageProgress(controller));
    controller.handleHostMessage(packageProgress(controller, { component: 'agent' }));
    controller.handleHostMessage({
      type: 'opencode.error', version: 1, requestId: status.requestId, code: 'agent-package-required', message: 'required',
    });
    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    vi.advanceTimersByTime(60_000);
    expect(onPackageStatus).toHaveBeenCalledExactlyOnceWith(status);
    expect(onPackageProgress).not.toHaveBeenCalled();
    expect(onBridgeStatusChange).toHaveBeenLastCalledWith('unavailable', 'agent-package-required');
    expect(frameWindow.postMessage).not.toHaveBeenCalled();
    expect(hostMessages(postToHost, 'opencode.open')).toHaveLength(1);
  });

  it('tracks only the selected package after native status and never binds or refreshes the installation grant', async () => {
    const onPackageProgress = vi.fn();
    const onBridgeStatusChange = vi.fn();
    const { controller, postToHost, getAssistantGrant } = createHarness({
      installPackage: 'ocr', onPackageProgress, onBridgeStatusChange,
      getAssistantGrant: vi.fn(() => defaultAssistantGrant(30_000)),
    });
    controller.start();
    controller.start();
    expect(hostMessages(postToHost, 'opencode.open')).toMatchObject([{ installPackage: 'ocr' }]);
    const progress = packageProgress(controller, { component: 'ocr' });
    controller.handleHostMessage(progress);
    controller.handleHostMessage(packageStatus(controller, { agentInstalled: true }));
    await vi.advanceTimersByTimeAsync(31_000);
    controller.handleHostMessage(packageProgress(controller));
    controller.handleHostMessage({ ...progress, component: 'agent' });
    controller.handleHostMessage({ ...progress, component: 'other' });
    controller.handleHostMessage(progress);
    expect(onPackageProgress).toHaveBeenCalledExactlyOnceWith(progress);
    expect(getAssistantGrant).toHaveBeenCalledOnce();
    completeNativeBind(controller);
    expect(onBridgeStatusChange).toHaveBeenLastCalledWith('unavailable', 'agent-package-failed');
  });

  it('only extends a pending open for strictly bounded native package progress', () => {
    const onPackageProgress = vi.fn();
    const { controller, frameWindow, postToHost } = createHarness({ onPackageProgress });
    controller.start();
    const progress = packageProgress(controller);
    controller.handleFrameMessage({ source: frameWindow, data: { ...progress, token: TOKEN } });
    for (const invalid of [
      { version: 2 }, { token: TOKEN }, { requestId: REQUEST_ID }, { stage: 'other' },
      { receivedBytes: -1 }, { receivedBytes: 0.1 }, { receivedBytes: '0' },
      { receivedBytes: 2, totalBytes: 1 }, { totalBytes: 0 }, { totalBytes: 1.5 },
      { totalBytes: 1024 ** 3 + 1 }, { totalBytes: '100' },
    ]) controller.handleHostMessage({ ...progress, ...invalid });
    vi.advanceTimersByTime(20_000);
    expect(framePosts(frameWindow, 'opencode.unavailable')).toMatchObject([{ reason: 'handshake-timeout' }]);
    controller.handleHostMessage(progress);
    expect(onPackageProgress).not.toHaveBeenCalled();
    expect(hostMessages(postToHost, 'opencode.revoke')).toHaveLength(1);
  });

  it('keeps one absolute package budget without refreshing the old grant or notifying the frame', async () => {
    const onPackageProgress = vi.fn();
    const onBridgeStatusChange = vi.fn();
    const { controller, frameWindow, postToHost, getAssistantGrant } = createHarness({
      getAssistantGrant: vi.fn(() => defaultAssistantGrant(30_000)), onPackageProgress, onBridgeStatusChange,
    });
    controller.start();
    vi.advanceTimersByTime(1000);
    controller.handleHostMessage(packageProgress(controller, { stage: 'waiting' }));
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    controller.handleHostMessage(packageProgress(controller, { stage: 'download', receivedBytes: 123 }));
    controller.handleHostMessage(packageProgress(controller, { stage: 'extract', receivedBytes: 1024 ** 3 }));
    expect(onPackageProgress).toHaveBeenCalledTimes(3);
    expect(getAssistantGrant).toHaveBeenCalledTimes(1);
    expect(postToHost).toHaveBeenCalledTimes(1);
    expect(frameWindow.postMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(59_000);
    expect(hostMessages(postToHost, 'opencode.revoke')).toHaveLength(1);
    controller.handleHostMessage({
      version: 1, type: 'opencode.error', requestId: openRequestIdFor(controller),
      code: 'agent-package-ready', message: 'done',
    });
    expect(onBridgeStatusChange).toHaveBeenLastCalledWith('unavailable', 'agent-package-failed');
    expect(frameWindow.postMessage).not.toHaveBeenCalled();
  });

  it('accepts immediate package progress but not a late completion after WebView timers were suspended', () => {
    const onPackageProgress = vi.fn();
    const onBridgeStatusChange = vi.fn();
    const { controller, postToHost } = createHarness({ onPackageProgress, onBridgeStatusChange });
    postToHost.mockImplementationOnce(() => {
      controller.handleHostMessage(packageProgress(controller));
      return true;
    });
    controller.start();
    expect(onPackageProgress).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 16 * 60_000);
    controller.handleHostMessage({
      version: 1, type: 'opencode.error', requestId: openRequestIdFor(controller),
      code: 'agent-package-ready', message: 'done',
    });
    expect(onBridgeStatusChange).toHaveBeenLastCalledWith('unavailable', 'agent-package-failed');
    expect(hostMessages(postToHost, 'opencode.revoke')).toHaveLength(1);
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

describe('opencode frame bridge mail requests', () => {
  const MAIL_SESSION = `ses_${'m'.repeat(26)}`;
  const MAIL_INPUT = `msg_${'x'.repeat(26)}`;
  const MAIL_PATH = `/api/session/${MAIL_SESSION}/prompt`;
  const MAIL_TEXT = 'Подготовь письмо на ivanov@example.org:\nСообщите о переносе, копия petrov@example.org в теле не влияет.';
  // The request-relay unit seam is justified here: source offers and document suggestions tie
  // presentation gating to exact composer shapes through transport races no browser E2E can reach.

  const utf8b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  const decodeB64Json = (value) => JSON.parse(
    new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0))),
  );

  const mailBodySource = (body) => utf8b64(JSON.stringify(body));
  const stockBody = (overrides = {}) => ({ id: MAIL_INPUT, text: MAIL_TEXT, ...overrides });

  const mailRequest = (requestId, body, overrides = {}) => requestMessage({
    requestId,
    path: MAIL_PATH,
    url: `https://hub-opencode.local${MAIL_PATH}`,
    bodyBase64: mailBodySource(body),
    ...overrides,
  });

  const requestId = (label) => `req_${label.padEnd(32, '0').slice(0, 32).replace(/[^0-9a-f]/g, 'a')}`;

  const apiRequests = (postToHost) => hostMessages(postToHost, 'opencode.apiRequest');

  const submit = (harness, id, body, overrides) => {
    harness.controller.handleFrameMessage({ source: harness.frameWindow, data: mailRequest(id, body, overrides) });
  };

  const questionFlow = (harness, overrides = {}, prelim = false, withForm = true) => {
    const stream = requestId('ee');
    const sessionID = MAIL_SESSION;
    const id = 'frm_pick';
    const text = 'Отправь мою технику ему';
    const host = (message) => harness.controller.handleHostMessage(message);
    submit(harness, stream, null, {
      method: 'GET', path: '/api/event', url: 'https://hub-opencode.local/api/event', bodyBase64: null,
    });
    host(hostResponseStart(stream, { headers: { 'content-type': 'text/event-stream' } }));
    submit(harness, requestId('11'), stockBody({ text, ...overrides }));
    const event = (type, data) => `data: ${JSON.stringify({ type, data })}\n\n`;
    const chunk = (dataBase64) => host({ version: 1, type: 'opencode.responseData', requestId: stream, dataBase64 });
    const created = event('session.inbox.delivered', { sessionID, inboxID: MAIL_INPUT })
      + (prelim ? event('form.created', { form: {
        sessionID, id: 'frm_channel', metadata: { kind: 'question' },
        fields: [{ key: 'q0', title: 'Канал', type: 'string' }],
      } }) + event('form.replied', { sessionID, id: 'frm_channel', answer: { q0: 'Почта' } }) : '')
      + (withForm ? event('form.created', { form: {
        id, sessionID, metadata: { kind: 'question' },
        fields: [{ key: 'q0', title: 'Получатель письма', type: 'string', options: [
          { label: 'ivanov@example.org', value: 'ivanov@example.org', description: 'Иван Иванов' },
          { label: 'petrov@example.org', value: 'petrov@example.org', description: 'Пётр Петров' },
        ] }],
      } }) : '');
    // A WebView2 chunk can end in the middle of a Cyrillic UTF-8 character.
    const bytes = atob(utf8b64(created));
    const cut = bytes.indexOf('\xd0') + 1;
    chunk(btoa(bytes.slice(0, cut)));
    chunk(btoa(bytes.slice(cut)));
    return {
      reply: (answer, extra = {}) => chunk(utf8b64(event('form.replied', { sessionID, id, answer, ...extra }))),
      preview: (text) => chunk(utf8b64(event('session.text.ended', { sessionID, text }))),
      finish: (type = 'session.execution.succeeded') => chunk(utf8b64(event(type, { sessionID, id }))),
    };
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('local document mail suggestions', () => {
    const receipt = {
      instanceId: TOKEN, sessionId: MAIL_SESSION, messageId: 'msg_file', toolId: 'tool1', receiptId: 'e'.repeat(32),
      fileName: 'report.docx', sha256: 'a'.repeat(64), size: 123,
    };
    const idle = { type: 'idle', outcome: 'succeeded' };
    const order = 'Заполни бланк на отпуск и отправь на hr@example.org.\nТема: Заявление\nТекст: Прошу согласовать.';
    const turn = (file, text) => [
      idle,
      { type: 'assistant', id: file.messageId, content: [
        { type: 'text', text: 'Отправь на other@example.org' },
        { type: 'tool', name: 'docs_create_docx', id: file.toolId, state: {
          status: 'completed', content: [{ type: 'text', text: JSON.stringify({ sha256: file.sha256, sizeBytes: file.size }) }],
        } },
      ] },
      { type: 'user', text },
    ];
    const setup = () => {
      const harness = createHarness();
      startReadyBridge(harness);
      const { controller, postToHost } = harness;
      const read = (file = receipt) => {
        const result = controller.readDocumentMail(file);
        const { requestId, method, path } = apiRequests(postToHost).at(-1);
        expect(method).toBe('GET');
        expect(path).toMatch(new RegExp(`^/api/session/${MAIL_SESSION}/message\\?limit=\\d+&order=desc$`));
        const reply = (data) => {
          controller.handleHostMessage(hostResponseStart(requestId));
          const bytes = atob(utf8b64(JSON.stringify({ data, cursor: { previous: 'first', next: 'last' } })));
          const cut = bytes.indexOf('\xd0') + 1;
          for (const part of [bytes.slice(0, cut), bytes.slice(cut)]) {
            controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId, dataBase64: btoa(part) });
          }
          controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId });
        };
        return { result, reply };
      };
      return { ...harness, read };
    };

    it('matches the original turn, never the newest recipient or the assistant, without leaking history to the frame', async () => {
      const { read, frameWindow, controller } = setup();
      const next = { ...receipt, messageId: 'msg_next', sha256: 'b'.repeat(64) };
      const history = [...turn(next, 'Создай отчёт и отправь его на audit@example.org'), ...turn(receipt, order)];
      const first = read();
      const second = read(next);
      second.reply(history);
      first.reply(history);
      expect(await first.result).toEqual({ to: 'hr@example.org', subject: 'Заявление', body: 'Прошу согласовать.' });
      expect(await second.result).toMatchObject({ to: 'audit@example.org' });
      expect(framePosts(frameWindow, 'opencode.responseData')).toEqual([]);
      expect(controller.activeRequestCount()).toBe(0);
    });

    it.each([
      ['Заполни заявление и отправь его Иванову', 'иванов'],
      ['Заполни бланк: сотрудник Иванов. Отправь документ по почте Орловой', 'орлова'],
      ['Подготовьте отчёт и отправьте файл Соколову по почте', 'соколов'],
      ['Создай документ и отправь Козловскому', 'козловский'],
    ])('extracts only the named destination of the saved file: %s', async (instruction, surname) => {
      const { result, reply } = setup().read();
      reply(turn(receipt, `${instruction}. Тема: Приказ. Текст: Согласуйте с Петровым.`));
      expect(await result).toEqual({ surname, subject: 'Приказ', body: 'Согласуйте с Петровым.' });
    });

    it.each([
      'Создай отчёт и отправь ему',
      'Создай отчёт и отправь руководителю',
      'Создай отчёт и отправь Иванову и Петрову',
      'Заполни бланк: Иванову. Если одобрят, отправь Петрову',
      'Заполни заявление, не отправляй. Отправь Иванову',
      'Заполни заявление и отправь Иванову. Текст: Адрес для копии boss@example.com',
      'Заполни заявление и отправь Иванову в чат',
      'Создай отчёт, не отправляй на user@example.org',
      'Создай отчёт и отправь на user@example.org и boss@example.org',
      'Создай отчёт и отправь на user@example.org, копия директору',
      'Создай отчёт и отправь на user@example.org.\nТема: План\nСкрытая копия: коллегам',
      'Создай отчёт и отправь на user@example.org.\nТема: План\nТекст: \u202eПроверка',
      'Заполни заявление: Почта: user@example.org',
      'Объясни пример: «Заполни бланк и отправь на user@example.org»',
    ])('leaves ambiguous or indirect text for manual entry: %s', async (text) => {
      const { result, reply } = setup().read();
      reply(turn(receipt, text));
      expect(await result).toBeNull();
    });

    it('falls back to manual entry for a different revision, multiple user inputs, automation or lost history', async () => {
      const { read, controller } = setup();
      const [, assistant, user] = turn(receipt, order);
      for (const rows of [
        turn({ ...receipt, sha256: 'c'.repeat(64) }, order),
        [idle, assistant, ...Array.from({ length: 29 }, () => ({ type: 'assistant' })), user],
        [idle, assistant, user, user], [idle, assistant, { ...user, metadata: { automation: {} } }],
        [idle, assistant, idle, user], [{ ...idle, outcome: 'failed' }, assistant, user],
      ]) {
        const { result, reply } = read();
        reply(rows);
        expect(await result).toBeNull();
      }
      const timedOut = read();
      vi.advanceTimersByTime(5000);
      expect(await timedOut.result).toBeNull();
      expect(controller.activeRequestCount()).toBe(0);
      const cancelled = read();
      controller.dispose();
      cancelled.reply(turn(receipt, order));
      expect(await cancelled.result).toBeNull();
    });
  });

  describe('corporate template handoff', () => {
    const text = 'Бланк: Заполни бланк «Отпуск»: ФИО: Анна';
    const file = { name: 'Отпуск.docx', bytes: new Uint8Array([1, 0, 255]) };
    const open = (body = stockBody({ text })) => {
      const notify = vi.fn();
      const harness = createHarness({ onTemplateRequest: notify });
      startReadyBridge(harness);
      submit(harness, REQUEST_ID, body);
      const host = (message) => harness.controller.handleHostMessage(message);
      const requests = () => apiRequests(harness.postToHost);
      const info = notify.mock.calls[0]?.[0];
      const finish = (requestId, path) => {
        host(hostResponseStart(requestId, { status: path ? 200 : 204 }));
        if (path) host({ version: 1, type: 'opencode.responseData', requestId, dataBase64: utf8b64(JSON.stringify({ path })) });
        host({ version: 1, type: 'opencode.responseEnd', requestId });
      };
      const catalog = (status) => {
        const { requestId, path, method } = requests().at(-1);
        expect([method, path]).toEqual(['GET', '/api/mcp']);
        host(hostResponseStart(requestId));
        const data = status ? [{ name: 'docs', status: { status } }] : [];
        host({ version: 1, type: 'opencode.responseData', requestId, dataBase64: utf8b64(JSON.stringify({ data })) });
        host({ version: 1, type: 'opencode.responseEnd', requestId });
      };
      return { ...harness, host, requests, notify, info, finish, catalog };
    };

    it.each([
      ['Бланк: Заполни заявление на отпуск: ФИО: Мария Орлова', 'отпуск'],
      ['Бланк: Заполните пожалуйста «Заявление на отпуск»\nОтдел: Склад', 'отпуск'],
      ['Бланк: Прошу заполнить "Авансовый отчёт": сумма 5800', 'авансовый отчёт'],
      ['Бланк: Заполни корпоративную форму для удалённой работы, ФИО Иван Иванов', 'удалённая работа'],
      ['Бланк: Заполни бланк на командировку в Казань с 12 мая', 'командировка'],
      ['Бланк: Заполни служебную записку: тема — отпуск', 'служебная записка'],
      ['Бланк: Заполни заявление на отгул\nКомментарий: отпуск', 'отгул'],
      ['Бланк: Заполни бланк «Мария Орлова»\nЦель: отпуск', ''],
      ['Бланк: Заполни форму: ФИО: Иванов Иван', ''],
      ['Бланк: Заполни заявление на отпуск или отгул', ''],
    ])('only suggests a catalog term, never the supplied values: %s', (instruction, query) => {
      const { info, requests } = open(stockBody({ text: instruction }));
      expect(info).toMatchObject({ sessionId: MAIL_SESSION, text: instruction, query });
      expect(requests()).toEqual([]);
    });

    it.each([
      'Заполни форму из предыдущего сообщения, не ищи другой бланк',
      'Заполни служебную записку и напиши письмо',
      'Заполни заявление на отпуск',
    ])('passes natural phrasing to the model without interpretation: %s', (instruction) => {
      const { notify, requests } = open(stockBody({ text: instruction }));
      expect(notify).not.toHaveBeenCalled();
      expect(requests()).toHaveLength(1);
      expect(decodeB64Json(requests()[0].bodyBase64).text).toBe(instruction);
    });

    it('waits for each native acknowledgement, then attaches exactly one stock path to the frozen prompt', () => {
      const { controller, requests, notify, info, finish, catalog } = open();
      expect(requests()).toEqual([]);
      expect(controller.decideTemplate({ ...info }, file, () => true)).toBe(false);
      const bytes = new Uint8Array(65538);
      bytes.set([9, 8], 65536);
      expect(controller.decideTemplate(info, { ...file, bytes }, () => true)).toBe(true);
      bytes.fill(7);
      expect(controller.decideTemplate(info, file, () => true)).toBe(false);
      expect(requests()).toHaveLength(1);
      catalog();
      expect(requests()).toHaveLength(1);
      vi.advanceTimersByTime(600);
      catalog('connected');
      const first = requests()[2];
      expect(atob(first.bodyBase64)).toHaveLength(65536);
      const id = /upload\?id=([0-9a-f]{32})&ext=docx&last=0$/.exec(first.path)[1];
      finish(first.requestId);
      const last = requests()[3];
      expect(last.path).toBe(`/api/hub-documents/upload?id=${id}&ext=docx&last=1`);
      expect(atob(last.bodyBase64)).toBe('\x09\x08');
      const path = `input/${id}.docx`;
      finish(last.requestId, path);
      finish(last.requestId, path);
      expect(requests()).toHaveLength(5);
      expect(requests()[4]).toMatchObject({ path: MAIL_PATH, requestId: REQUEST_ID });
      expect(decodeB64Json(requests()[4].bodyBase64)).toMatchObject({
        id: MAIL_INPUT, text: `${text}\nAttached file: \`${path}\``,
        metadata: { displayText: text, attachments: [{ name: file.name, path }] },
      });
      expect(notify).toHaveBeenLastCalledWith(null);
      expect(controller.activeRequestCount()).toBe(1);
    });

    it.each(['cancel', 'account', 'timeout', 'abort', 'wrong-path', 'revoke'])('never releases a stale prompt: %s', (reason) => {
      const harness = open();
      const { controller, requests, info, finish, notify } = harness;
      let current = true;
      controller.decideTemplate(info, file, () => current);
      harness.catalog('connected');
      const [probe, upload] = requests();
      const id = new URL(upload.path, API_URL).searchParams.get('id');
      if (reason === 'cancel') controller.decideTemplate(info, null);
      if (reason === 'account') current = false;
      if (reason === 'timeout') vi.advanceTimersByTime(51000);
      if (reason === 'abort') controller.handleFrameMessage({
        source: harness.frameWindow, data: { version: 1, type: 'opencode.abort', token: TOKEN, requestId: REQUEST_ID },
      });
      if (reason === 'revoke') controller.dispose();
      finish(upload.requestId, reason === 'wrong-path' ? 'input/other.docx' : `input/${id}.docx`);
      submit(harness, SECOND_REQUEST_ID, stockBody({ text }));
      expect(requests()).toEqual([probe, upload]);
      expect(controller.activeRequestCount()).toBe(0);
      expect(notify).toHaveBeenLastCalledWith(null);
    });

    it.each(['failed', 'disabled', 'pending'])('never forwards to a model without document tools: %s', (status) => {
      const { controller, info, requests, catalog, notify } = open();
      controller.decideTemplate(info, file, () => true);
      catalog(status);
      if (status === 'pending') controller.decideTemplate(info, null);
      vi.advanceTimersByTime(1000);
      expect(requests()).toHaveLength(1);
      expect(notify).toHaveBeenLastCalledWith(null);
      expect(controller.activeRequestCount()).toBe(0);
    });

    it.each([{ delivery: 'queue' }, { metadata: { automation: {} } }, { files: [{}] }, { text: 'Заполни таблицу' },
      { text: 'Заполни «пробелы» в этом тексте' }, { text: 'Заполни «неполная цитата' },
      { text: 'Заполни служебную таблицу' }, { text: 'Заполни формулах цены на отпуск' }])(
      'leaves a different workflow unchanged: %j', (extra) => {
        const { notify, requests } = open(stockBody({ text, ...extra }));
        expect(notify).not.toHaveBeenCalled();
        expect(requests()[0].path).toBe(MAIL_PATH);
      },
    );
  });

  describe('source picker notifications', () => {
    const text = 'Перешли последнее письмо Иванову';
    const sourceBody = stockBody({ text });
    const createSourceHarness = (overrides = {}) => {
      const options = {
        isMailDraftEnabled: () => true, isMailSendEnabled: () => true,
        onMailSourceRequest: vi.fn(),
        ...overrides,
      };
      const harness = createHarness(options);
      startReadyBridge(harness);
      return { ...harness, ...options };
    };

    it('relays the original bytes once and offers only an immutable hint, independent of draft approval', () => {
      const harness = createSourceHarness();
      const reply = 'Ответьте на последнее письмо: Спасибо!';
      const bodyBase64 = utf8b64(JSON.stringify(stockBody({
        text: reply, files: [], skills: [], agents: [], delivery: 'steer',
        metadata: { displayText: reply, comments: [], attachments: [], agent: 'build' },
      }), null, 2));
      submit(harness, REQUEST_ID, null, { bodyBase64 });
      expect(harness.onMailSourceRequest).toHaveBeenCalledTimes(1);
      const info = harness.onMailSourceRequest.mock.calls[0][0];
      expect(info).toStrictEqual({ kind: 'reply', text: reply, sessionId: MAIL_SESSION, inputId: MAIL_INPUT });
      expect(Object.isFrozen(info)).toBe(true);
      expect(apiRequests(harness.postToHost)).toStrictEqual([{
        version: 1, type: 'opencode.apiRequest', instanceId: TOKEN, requestId: REQUEST_ID,
        method: 'POST', path: MAIL_PATH, headers: { 'content-type': 'application/json' }, bodyBase64,
      }]);
    });

    it.each([
      ['both enabled', {}],
      ['no callback', { onMailSourceRequest: undefined }],
      ['send disabled', { isMailSendEnabled: () => false }],
      ['draft disabled', { isMailDraftEnabled: () => false }],
    ])('never turns a forward into a new-letter question flow (%s)', (mode, options) => {
      const harness = createSourceHarness(options);
      const flow = questionFlow(harness, sourceBody);
      flow.reply({ q0: 'ivanov@example.org' });
      flow.preview('Ответь на письмо от Иванова');
      flow.finish();
      if (mode === 'both enabled') {
        expect(harness.onMailSourceRequest.mock.calls).toEqual([[
          { kind: 'forward', text, sessionId: MAIL_SESSION, inputId: MAIL_INPUT },
        ]]);
      } else if (harness.onMailSourceRequest) expect(harness.onMailSourceRequest).not.toHaveBeenCalled();
      expect(apiRequests(harness.postToHost).filter((m) => m.method === 'POST'))
        .toEqual([expect.objectContaining({ bodyBase64: mailBodySource(sourceBody) })]);
    });

    it.each([
      { files: [{ path: 'image.png' }] }, { skills: ['skill'] }, { agents: ['agent'] },
      { delivery: 'queue' }, { resume: false }, { metadata: { comments: ['note'] } },
      { metadata: { automation: {} } }, { metadata: { displayText: 'Другая команда' } },
      { metadata: { dictation: true } }, { role: 'assistant' }, { parts: [{ type: 'text', text }] },
    ])('leaves a non-stock source request unmarked: %j', (extra) => {
      const harness = createSourceHarness();
      const body = { ...sourceBody, ...extra };
      submit(harness, REQUEST_ID, body);
      expect(harness.onMailSourceRequest).not.toHaveBeenCalled();
      const sent = apiRequests(harness.postToHost);
      expect(sent).toHaveLength(1);
      expect(sent[0].bodyBase64).toBe(mailBodySource(body));
      expect(sent[0]).not.toHaveProperty('mailDraftOnce');
    });

    it('does not treat model output as a source selection request', () => {
      const harness = createSourceHarness();
      const flow = questionFlow(harness, { text: 'Как ответить на письмо?' });
      flow.preview(text);
      flow.finish();
      expect(harness.onMailSourceRequest).not.toHaveBeenCalled();
    });

    it('deduplicates only the UI by session/input, including delayed retries after an interrupt', () => {
      const harness = createSourceHarness();
      const other = `ses_${'y'.repeat(26)}`;
      const target = (path) => ({ path, url: `https://hub-opencode.local${path}` });
      submit(harness, requestId('1'), sourceBody);
      submit(harness, requestId('2'), sourceBody);
      submit(harness, requestId('3'), null, target(`/api/session/${other}/interrupt`));
      expect(harness.onMailSourceRequest).toHaveBeenCalledTimes(1);
      submit(harness, requestId('4'), null, target(`/api/session/${MAIL_SESSION}/interrupt`));
      expect(harness.onMailSourceRequest).toHaveBeenLastCalledWith(null);
      submit(harness, requestId('5'), sourceBody, target(`/api/session/${other}/prompt`));
      submit(harness, requestId('6'), sourceBody);
      expect(harness.onMailSourceRequest).toHaveBeenCalledTimes(3);
      expect(harness.onMailSourceRequest).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: other }));
      expect(apiRequests(harness.postToHost)).toHaveLength(6);
      expect(apiRequests(harness.postToHost).some((m) => m.mailDraftOnce)).toBe(false);
      harness.controller.dispose();
      expect(harness.onMailSourceRequest).toHaveBeenLastCalledWith(null);
    });

    it('dismisses the picker on the next prompt even if the UI throws or rejects', async () => {
      const onMailSourceRequest = vi.fn()
        .mockRejectedValueOnce(new Error('declined'))
        .mockImplementationOnce(() => { throw new Error('closed'); });
      const harness = createSourceHarness({ onMailSourceRequest });
      submit(harness, REQUEST_ID, sourceBody);
      await Promise.resolve();
      const next = stockBody({ id: 'msg_next', text: 'Другая задача', files: [{ path: 'file' }] });
      submit(harness, SECOND_REQUEST_ID, next);
      expect(onMailSourceRequest).toHaveBeenLastCalledWith(null);
      expect(apiRequests(harness.postToHost).map((m) => m.bodyBase64)).toEqual([sourceBody, next].map(mailBodySource));
    });

    it.each([true, false])('dismisses the picker on grant change (refresh success: %s)', async (success) => {
      const getAssistantGrant = vi.fn().mockReturnValueOnce(defaultAssistantGrant(10_000))
        .mockReturnValueOnce(success ? defaultAssistantGrant() : null);
      const harness = createSourceHarness({ getAssistantGrant });
      submit(harness, REQUEST_ID, sourceBody);
      await vi.advanceTimersByTimeAsync(8_001);
      expect(harness.onMailSourceRequest).toHaveBeenLastCalledWith(null);
      expect(apiRequests(harness.postToHost)).toHaveLength(1);
    });
  });

  it('rejects frame envelopes carrying mailDraftOnce or other unexpected fields', () => {
    expect(validateOpencodeFrameMessage({ ...requestMessage(), mailDraftOnce: true }, TOKEN)).toBeNull();
    expect(validateOpencodeFrameMessage({ ...requestMessage(), mailRecipient: 'a@b.ru' }, TOKEN)).toBeNull();
  });

  it.each([
    ['direct-address', 'Подготовь письмо на ivanov@example.org:\nСообщите о переносе встречи на 14:00.'],
    ['named', 'Отправь письмо Иванову: встреча перенесена на 14:00'],
  ])('forwards a %s mail request once and unmarked, with no approval or sending even for matching SSE text', (label, text) => {
    const onMailSourceRequest = vi.fn();
    const harness = createHarness({
      isMailDraftEnabled: () => true, isMailSendEnabled: () => true, onMailSourceRequest,
    });
    startReadyBridge(harness);
    const stream = requestId('ee');
    submit(harness, stream, null, {
      method: 'GET', path: '/api/event', url: 'https://hub-opencode.local/api/event', bodyBase64: null,
    });
    harness.controller.handleHostMessage(hostResponseStart(stream, { headers: { 'content-type': 'text/event-stream' } }));
    const body = stockBody({ text });
    submit(harness, REQUEST_ID, body);

    const sent = apiRequests(harness.postToHost).filter((m) => m.method === 'POST');
    expect(sent, label).toHaveLength(1);
    expect(sent[0], label).not.toHaveProperty('mailDraftOnce');
    expect(sent[0].bodyBase64, label).toBe(mailBodySource(body));
    expect(onMailSourceRequest, label).not.toHaveBeenCalled();

    // Even a perfect preview-shaped model reply changes nothing: no approval, no extra
    // request, no synthetic frame - the stream passes to the frame byte for byte.
    const event = (type, data) => `data: ${JSON.stringify({ type, data: { sessionID: MAIL_SESSION, ...data } })}\n\n`;
    const events = event('session.inbox.delivered', { inboxID: MAIL_INPUT })
      + event('session.text.ended', { text: 'Кому: ivanov@example.org\nТема: Перенос\n\nВстреча в 14:00.' })
      + event('session.execution.succeeded', {});
    harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseData', requestId: stream, dataBase64: utf8b64(events) });
    harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: stream });
    expect(apiRequests(harness.postToHost).filter((m) => m.method === 'POST'), label).toHaveLength(1);
    const relayed = framePosts(harness.frameWindow, 'opencode.responseData').filter((m) => m.requestId === stream);
    expect(relayed.map((m) => m.dataBase64), label).toEqual([utf8b64(events)]);
    expect(framePosts(harness.frameWindow, 'opencode.responseStart').filter((m) => m.status === 403), label).toEqual([]);
  });

  it('forwards stock-like prompts as ordinary unmarked traffic', () => {
    const cases = {
      'body-only text': stockBody({ text: 'Переведи это письмо на ivanov@example.org внутри тела без заголовка' }),
      'ambiguous two addresses': stockBody({ text: 'Подготовь письмо на ivanov@example.org petrov@example.org' }),
      'queue delivery': stockBody({ delivery: 'queue' }),
      'resume false': stockBody({ resume: false }),
      'automation metadata': stockBody({ metadata: { automation: { rule: 1 } } }),
      'attachments': stockBody({ metadata: { attachments: [{ id: 'att_1' }] } }),
      'mismatched displayText': stockBody({ metadata: { displayText: 'Другое отображение' } }),
      'files present': stockBody({ files: [{ path: 'a.txt' }] }),
    };

    Object.entries(cases).forEach(([label, body], index) => {
      const harness = createHarness({ isMailDraftEnabled: () => true, isMailSendEnabled: () => true });
      startReadyBridge(harness);
      submit(harness, requestId(`in${index}`), body);

      const sent = apiRequests(harness.postToHost);
      expect(sent, label).toHaveLength(1);
      expect(sent[0], label).not.toHaveProperty('mailDraftOnce');
      expect(sent[0].bodyBase64, label).toBe(mailBodySource(body));
      harness.controller.dispose();
    });
  });
});
describe('opencode frame bridge prompt observation', () => {
  const OBS_SESSION = `ses_${'o'.repeat(26)}`;
  const OBS_INPUT = `msg_${'y'.repeat(26)}`;
  const OBS_PATH = `/api/session/${OBS_SESSION}/prompt`;
  const OBS_TEXT = 'привет, отправь письмо пахотину что он молодец';

  const utf8b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  const obsRequest = (requestId, body, overrides = {}) => requestMessage({
    requestId,
    path: OBS_PATH,
    url: `https://hub-opencode.local${OBS_PATH}`,
    bodyBase64: utf8b64(JSON.stringify({ id: OBS_INPUT, text: OBS_TEXT, ...body })),
    ...overrides,
  });

  it('reports genuine composer submissions with session and text', () => {
    const onPromptObserved = vi.fn();
    const harness = createHarness({ onPromptObserved });
    startReadyBridge(harness);

    harness.controller.handleFrameMessage({ source: harness.frameWindow, data: obsRequest('req_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', {}) });

    expect(onPromptObserved).toHaveBeenCalledTimes(1);
    expect(onPromptObserved).toHaveBeenCalledWith({ sessionId: OBS_SESSION, inputId: OBS_INPUT, text: OBS_TEXT });

    // The same genuine composer submission on a shared controller is still forwarded
    // but never becomes a local structured-send observation.
    const sharedHarness = createHarness({ shared: true, onPromptObserved });
    sharedHarness.controller.start();
    startReadyBridge(sharedHarness);
    const postsBefore = hostMessages(sharedHarness.postToHost, 'opencode.apiRequest').length;
    sharedHarness.controller.handleFrameMessage({
      source: sharedHarness.frameWindow,
      data: obsRequest('req_a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5', {}),
    });
    expect(hostMessages(sharedHarness.postToHost, 'opencode.apiRequest').length).toBe(postsBefore + 1);
    expect(onPromptObserved).toHaveBeenCalledTimes(1);
    sharedHarness.controller.dispose();
  });

  it('never reports automation, queued or file-carrying submissions', () => {
    const onPromptObserved = vi.fn();
    const harness = createHarness({ onPromptObserved });
    startReadyBridge(harness);

    harness.controller.handleFrameMessage({ source: harness.frameWindow, data: obsRequest('req_a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2', { metadata: { automation: true } }) });
    harness.controller.handleFrameMessage({ source: harness.frameWindow, data: obsRequest('req_a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3', { delivery: 'queue' }) });
    harness.controller.handleFrameMessage({ source: harness.frameWindow, data: obsRequest('req_a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4', { files: [{ id: 'f1' }] }) });

    expect(onPromptObserved).not.toHaveBeenCalled();
  });

  it('a throwing observation callback never affects the relay', () => {
    const onPromptObserved = vi.fn(() => { throw new Error('observer broke'); });
    const harness = createHarness({ onPromptObserved });
    startReadyBridge(harness);

    expect(() => harness.controller.handleFrameMessage({ source: harness.frameWindow, data: obsRequest('req_a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5', {}) })).not.toThrow();
    expect(onPromptObserved).toHaveBeenCalledTimes(1);
  });
});

describe('local history archive mode', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const utf8b64local = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

  const createArchiveHarness = (options = {}) => {
    const postToHost = vi.fn(() => true);
    const controller = createOpencodeFrameBridgeController({
      token: TOKEN,
      userBinding: USER_BINDING,
      localHistoryOnly: true,
      getFrameWindow: () => null,
      postToHost,
      getAssistantGrant: vi.fn(() => defaultAssistantGrant()),
      ...options,
    });
    return { controller, postToHost };
  };

  const bindArchive = ({ controller, postToHost }) => {
    controller.start();
    completeNativeBind(controller, 'opencode.openResult', postToHost);
  };

  const archiveRequests = (postToHost) => postToHost.mock.calls
    .map(([message]) => message)
    .filter((message) => message.type === 'opencode.apiRequest');

  const replyJson = (controller, requestId, payload) => {
    controller.handleHostMessage({
      version: 1, type: 'opencode.responseStart', requestId, status: 200, statusText: 'OK',
      headers: { 'content-type': 'application/json' },
    });
    controller.handleHostMessage({
      version: 1, type: 'opencode.responseData', requestId, dataBase64: utf8b64local(JSON.stringify(payload)),
    });
    controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId });
  };

  it('lists and reads history exclusively through the exact bounded GET shapes', async () => {
    const harness = createArchiveHarness();
    bindArchive(harness);
    const { controller, postToHost } = harness;

    const listed = controller.listLocalHistory();
    const listRequest = archiveRequests(postToHost).at(-1);
    expect(listRequest.method).toBe('GET');
    expect(listRequest.path).toBe('/api/session?limit=32&order=desc&parentID=null');
    replyJson(controller, listRequest.requestId, { data: [{ id: `ses_${'a'.repeat(26)}`, title: 'Первый' }] });
    expect(await listed).toEqual([{ id: `ses_${'a'.repeat(26)}`, title: 'Первый' }]);

    const sessionId = `ses_${'b'.repeat(26)}`;
    const read = controller.readLocalHistory(sessionId);
    const readRequest = archiveRequests(postToHost).at(-1);
    expect(readRequest.method).toBe('GET');
    expect(readRequest.path).toBe(`/api/session/${sessionId}/message?limit=32&order=desc`);
    replyJson(controller, readRequest.requestId, { data: [{ type: 'user', text: 'Привет' }] });
    expect(await read).toEqual([{ type: 'user', text: 'Привет' }]);
  });

  it('denies malformed session ids without any host traffic', async () => {
    const harness = createArchiveHarness();
    bindArchive(harness);
    const { controller, postToHost } = harness;
    const before = archiveRequests(postToHost).length;
    for (const bad of ['', 'not-a-session', `ses_${'a'.repeat(25)}`, `SES_${'a'.repeat(26)}`, null, undefined, 42]) {
      expect(controller.readLocalHistory(bad)).toBeNull();
    }
    expect(archiveRequests(postToHost).length).toBe(before);
  });

  it('resolves null for late answers after cancellation and never leaks them', async () => {
    const harness = createArchiveHarness();
    bindArchive(harness);
    const { controller, postToHost } = harness;

    const read = controller.readLocalHistory(`ses_${'c'.repeat(26)}`);
    expect(read).not.toBeNull();
    const request = archiveRequests(postToHost).at(-1);
    controller.dispose();
    // Late traffic after the revoke must not resolve or error the lookup.
    replyJson(controller, request.requestId, { data: [{ type: 'user', text: 'late' }] });
    expect(await read).toBeNull();
    expect(controller.activeRequestCount()).toBe(0);
  });

  it('ignores every frame message in archive mode: no relay, no frame answer', async () => {
    const frameWindow = { postMessage: vi.fn() };
    const postToHost = vi.fn(() => true);
    const controller = createOpencodeFrameBridgeController({
      token: TOKEN,
      userBinding: USER_BINDING,
      localHistoryOnly: true,
      getFrameWindow: () => frameWindow,
      postToHost,
      getAssistantGrant: vi.fn(() => defaultAssistantGrant()),
    });
    controller.start();
    const helloCount = postToHost.mock.calls.filter(([message]) => message.type === 'opencode.open').length;
    // A frame hello in archive mode must not drive anything: no additional open, no relay.
    controller.handleFrameMessage({ source: frameWindow, data: helloMessage() });
    controller.handleFrameMessage({ source: frameWindow, data: requestMessage() });
    const opens = postToHost.mock.calls.filter(([message]) => message.type === 'opencode.open').length;
    expect(opens).toBe(helloCount);
    expect(postToHost.mock.calls.filter(([message]) => message.type === 'opencode.apiRequest')).toEqual([]);
    expect(frameWindow.postMessage).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('does not expose archive readers on a frame-serving controller', () => {
    const harness = createHarness();
    const { controller } = harness;
    expect(controller.listLocalHistory()).toBeNull();
    expect(controller.readLocalHistory(`ses_${'a'.repeat(26)}`)).toBeNull();
    controller.dispose();
  });

  it('expires the read-only binding instead of refreshing the grant', () => {
    const onBridgeStatusChange = vi.fn();
    const harness = createArchiveHarness({
      getAssistantGrant: vi.fn(() => defaultAssistantGrant(60_000)),
      onBridgeStatusChange,
    });
    bindArchive(harness);
    const { controller, postToHost } = harness;
    // Two-minute cap, never a grant refresh post: the lifecycle is revoked at expiry.
    vi.advanceTimersByTime(2 * 60 * 1000 + 1);
    expect(onBridgeStatusChange).toHaveBeenCalledWith('unavailable', 'assistant-grant-expired');
    expect(postToHost.mock.calls.filter(([message]) => message.type === 'opencode.grant')).toEqual([]);
    expect(postToHost.mock.calls.some(([message]) => message.type === 'opencode.revoke')).toBe(true);
    expect(controller.isHostReady()).toBe(false);
  });
});


describe('shared upload approval gate', () => {
  const UPLOAD_ID = 'f'.repeat(32);
  const uploadPath = (id, ext, last) => `/api/hub-documents/upload?id=${id}&ext=${ext}&last=${last}`;
  const uploadRequest = (requestId, id, ext, last, bytes = 32) => requestMessage({
    requestId,
    method: 'POST',
    path: uploadPath(id, ext, last),
    url: `https://hub-opencode.local${uploadPath(id, ext, last)}`,
    bodyBase64: btoa('x'.repeat(bytes)),
  });
  const frameRequest = (harness, message) => harness.controller.handleFrameMessage({
    source: harness.frameWindow, data: message,
  });
  const utf8b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  const decodeB64 = (value) => new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));

  const createSharedHarness = (extra = {}) => {
    const onSharedUploadRequest = vi.fn();
    const harness = createHarness({ onSharedUploadRequest, ...extra });
    harness.controller.start();
    harness.controller.handleFrameMessage({ source: harness.frameWindow, data: helloMessage() });
    completeNativeBind(harness.controller, 'opencode.openResult', harness.postToHost);
    harness.onSharedUploadRequest = onSharedUploadRequest;
    return harness;
  };

  const notifyInfos = (harness) => harness.onSharedUploadRequest.mock.calls.map(([info]) => info);

  it('holds the first chunk without posting a single byte until the trusted approval', () => {
    const harness = createSharedHarness();
    frameRequest(harness, uploadRequest(REQUEST_ID, UPLOAD_ID, 'pdf', '0'));
    // Nothing reaches the host: not the chunk, not anything else beyond the lifecycle open.
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest')).toEqual([]);
    expect(harness.onSharedUploadRequest).toHaveBeenCalledTimes(1);
    const info = harness.onSharedUploadRequest.mock.calls[0][0];
    expect(Object.isFrozen(info)).toBe(true);
    expect(info).toEqual({ requestId: REQUEST_ID, extension: 'pdf' });
    expect(info.bytes).toBeUndefined();
    expect(info.bodyBase64).toBeUndefined();
    expect(info.name).toBeUndefined();
    // The held request occupies an active slot until the decision.
    expect(harness.controller.activeRequestCount()).toBe(1);
    harness.controller.dispose();
  });

  it('rejection sends a bounded 409 to the frame and never uploads', () => {
    const harness = createSharedHarness();
    frameRequest(harness, uploadRequest(REQUEST_ID, UPLOAD_ID, 'pdf', '1'));
    const info = harness.onSharedUploadRequest.mock.calls[0][0];
    expect(harness.controller.decideSharedUpload(info, false)).toBe(true);
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest')).toEqual([]);
    const ends = framePosts(harness.frameWindow, 'opencode.responseEnd');
    expect(ends.length).toBe(1);
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart');
    expect(starts[0].status).toBe(409);
    expect(harness.controller.activeRequestCount()).toBe(0);
    harness.controller.dispose();
  });

  it('stale and duplicate decisions never resolve the held upload', () => {
    const harness = createSharedHarness();
    frameRequest(harness, uploadRequest(REQUEST_ID, UPLOAD_ID, 'pdf', '0'));
    const info = harness.onSharedUploadRequest.mock.calls[0][0];
    // Object identity is required: an equal-but-different object decides nothing.
    expect(harness.controller.decideSharedUpload({ requestId: REQUEST_ID, extension: 'pdf' }, true)).toBe(false);
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest')).toEqual([]);
    expect(harness.controller.decideSharedUpload(info, true)).toBe(true);
    // A second decision on the same info object is inert.
    expect(harness.controller.decideSharedUpload(info, true)).toBe(false);
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest').length).toBe(1);
    harness.controller.dispose();
  });

  it('one approval carries the same id+ext chain through the last chunk only', () => {
    const harness = createSharedHarness();
    frameRequest(harness, uploadRequest(REQUEST_ID, UPLOAD_ID, 'pdf', '0'));
    const info = harness.onSharedUploadRequest.mock.calls[0][0];
    expect(harness.controller.decideSharedUpload(info, true)).toBe(true);
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest').length).toBe(1);
    // Followup chunks of the authorized chain need no further approval.
    frameRequest(harness, uploadRequest(SECOND_REQUEST_ID, UPLOAD_ID, 'pdf', '1'));
    const forwarded = hostMessages(harness.postToHost, 'opencode.apiRequest');
    expect(forwarded.length).toBe(2);
    expect(forwarded[1].path).toContain('last=1');
    expect(harness.onSharedUploadRequest).toHaveBeenCalledTimes(1);
    // The chain is forgotten with the last chunk: the next upload is held anew.
    const thirdRequestId = `req_${'c'.repeat(32)}`;
    frameRequest(harness, uploadRequest(thirdRequestId, 'e'.repeat(32), 'pdf', '1'));
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest').length).toBe(2);
    expect(harness.onSharedUploadRequest).toHaveBeenCalledTimes(2);
    harness.controller.dispose();
  });

  it('rejects a concurrent second upload id while one is held', () => {
    const harness = createSharedHarness();
    frameRequest(harness, uploadRequest(REQUEST_ID, UPLOAD_ID, 'pdf', '0'));
    frameRequest(harness, uploadRequest(SECOND_REQUEST_ID, 'e'.repeat(32), 'docx', '0'));
    const forwarded = hostMessages(harness.postToHost, 'opencode.apiRequest');
    expect(forwarded).toEqual([]);
    // The concurrent chunk got its bounded 409; the first upload is still held.
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart');
    expect(starts.length).toBe(1);
    expect(starts[0].status).toBe(409);
    expect(harness.controller.activeRequestCount()).toBe(1);
    harness.controller.dispose();
  });

  it('rejects nonliteral alternative upload spellings instead of forwarding them', () => {
    const harness = createSharedHarness();
    const weirdPath = `/api/hub-documents/upload?id=${UPLOAD_ID}&ext=pdf`;
    frameRequest(harness, requestMessage({
      requestId: REQUEST_ID, method: 'POST',
      path: weirdPath, url: `https://hub-opencode.local${weirdPath}`,
      bodyBase64: btoa('chunk'),
    }));
    const upper = `/API/HUB-DOCUMENTS/UPLOAD?id=${UPLOAD_ID}&ext=pdf&last=1`;
    frameRequest(harness, requestMessage({
      requestId: SECOND_REQUEST_ID, method: 'POST',
      path: upper, url: `https://hub-opencode.local${upper}`,
      bodyBase64: btoa('chunk'),
    }));
    // Neither spelling ever reaches the host or the approval: the missing-last
    // variant passes frame validation and is answered with the bounded 409, the
    // uppercase variant is not even a schema-valid frame request and is dropped.
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest')).toEqual([]);
    expect(harness.onSharedUploadRequest).not.toHaveBeenCalled();
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart');
    expect(starts.length).toBe(1);
    expect(starts[0].status).toBe(409);
    expect(starts[0].requestId).toBe(REQUEST_ID);
    harness.controller.dispose();
  });

  it('frame abort of the held chunk drops it silently and frees the slot', () => {
    const harness = createSharedHarness();
    frameRequest(harness, uploadRequest(REQUEST_ID, UPLOAD_ID, 'pdf', '0'));
    harness.controller.handleFrameMessage({
      source: harness.frameWindow,
      data: { version: 1, type: 'opencode.abort', token: TOKEN, requestId: REQUEST_ID },
    });
    expect(harness.controller.activeRequestCount()).toBe(0);
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest')).toEqual([]);
    // The abort cleared the modal through a null notification; a fresh upload can
    // be held again afterwards.
    expect(notifyInfos(harness)).toEqual([
      { requestId: REQUEST_ID, extension: 'pdf' },
      null,
    ]);
    frameRequest(harness, uploadRequest(SECOND_REQUEST_ID, 'e'.repeat(32), 'pdf', '1'));
    expect(notifyInfos(harness)).toEqual([
      { requestId: REQUEST_ID, extension: 'pdf' },
      null,
      { requestId: SECOND_REQUEST_ID, extension: 'pdf' },
    ]);
    harness.controller.dispose();
  });

  it('active session change drains the approval and the authorized chain without posting', () => {
    const harness = createSharedHarness();
    frameRequest(harness, uploadRequest(REQUEST_ID, UPLOAD_ID, 'pdf', '0'));
    const info = harness.onSharedUploadRequest.mock.calls[0][0];
    expect(harness.controller.decideSharedUpload(info, true)).toBe(true);
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest').length).toBe(1);
    // The session switch invalidates the chain: the next chunk of the same id is no
    // longer authorized — it is held again as a fresh approval instead of flowing.
    harness.controller.handleFrameMessage({
      source: harness.frameWindow,
      data: { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId: `ses_${'s'.repeat(26)}` },
    });
    frameRequest(harness, uploadRequest(SECOND_REQUEST_ID, UPLOAD_ID, 'pdf', '1'));
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest').length).toBe(1);
    expect(harness.onSharedUploadRequest).toHaveBeenCalledTimes(2);
    harness.controller.dispose();
  });

  it('dispose with a held upload never posts the bytes', () => {
    const harness = createSharedHarness();
    frameRequest(harness, uploadRequest(REQUEST_ID, UPLOAD_ID, 'pdf', '0'));
    harness.controller.dispose();
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest')).toEqual([]);
    const info = harness.onSharedUploadRequest.mock.calls[0][0];
    expect(harness.controller.decideSharedUpload(info, true)).toBe(false);
  });

  it('the held request expires without a decision', () => {
    vi.useFakeTimers();
    try {
      const harness = createSharedHarness();
      frameRequest(harness, uploadRequest(REQUEST_ID, UPLOAD_ID, 'pdf', '0'));
      vi.advanceTimersByTime(46_000);
      expect(harness.controller.activeRequestCount()).toBe(0);
      expect(hostMessages(harness.postToHost, 'opencode.apiRequest')).toEqual([]);
      const starts = framePosts(harness.frameWindow, 'opencode.responseStart');
      expect(starts.length).toBe(1);
      expect(starts[0].status).toBe(409);
      expect(notifyInfos(harness).at(-1)).toBe(null);
      harness.controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('staged archive: submit, approve, catalog, exact upload, forwarded prompt, ledger cleared', () => {
    const stagedFile = { name: 'history.md' };
    const onStagedForwarded = vi.fn();
    const onTemplateRequest = vi.fn();
    const harness = createSharedHarness({
      getStagedAttachment: () => stagedFile,
      onStagedForwarded,
      onTemplateRequest,
    });
    const session = `ses_${'s'.repeat(26)}`;
    const promptBody = {
      id: 'msg_inputstaged1',
      text: 'перенеси историю',
      files: [], agents: [], skills: [],
    };
    const promptPath = `/api/session/${session}/prompt`;
    frameRequest(harness, requestMessage({
      requestId: REQUEST_ID,
      method: 'POST',
      path: promptPath,
      url: `https://hub-opencode.local${promptPath}`,
      bodyBase64: utf8b64(JSON.stringify(promptBody)),
    }));
    // The submission is intercepted before any byte reaches the host: the portal is
    // asked to confirm the staged file, the frame prompt itself is not forwarded.
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest')).toEqual([]);
    expect(onTemplateRequest).toHaveBeenCalledTimes(1);
    const info = onTemplateRequest.mock.calls[0][0];
    expect(info.staged).toBe(stagedFile);
    expect(info.sessionId).toBe(session);
    expect(harness.onSharedUploadRequest).not.toHaveBeenCalled();

    // The trusted approval starts the catalog probe.
    const bytes = new Uint8Array([104, 105]);
    expect(harness.controller.decideTemplate(info, { name: 'history.md', bytes }, () => true)).toBe(true);
    const catalog = hostMessages(harness.postToHost, 'opencode.apiRequest')
      .find((message) => message.path === '/api/mcp');
    expect(catalog).toBeTruthy();
    const answer = (requestId, status, payload) => {
      harness.controller.handleHostMessage(hostResponseStart(requestId, { status }));
      if (payload != null) {
        harness.controller.handleHostMessage({
          version: 1, type: 'opencode.responseData', requestId, dataBase64: utf8b64(payload),
        });
      }
      harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId });
    };
    answer(catalog.requestId, 200, JSON.stringify({ data: [{ name: 'docs', status: { status: 'connected' } }] }));

    // Exactly one upload chunk for the tiny file, shaped by the exact stock spelling.
    const uploads = hostMessages(harness.postToHost, 'opencode.apiRequest')
      .filter((message) => message.method === 'POST' && message.path.includes('/api/hub-documents/upload'));
    expect(uploads.length).toBe(1);
    const chunkMatch = /^\/api\/hub-documents\/upload\?id=([a-f0-9]{32})&ext=md&last=1$/.exec(uploads[0].path);
    expect(chunkMatch).toBeTruthy();
    expect(atob(uploads[0].bodyBase64)).toBe('hi');
    const uploadId = chunkMatch[1];
    // The template upload bypasses the frame-facing approval gate by construction.
    expect(harness.onSharedUploadRequest).not.toHaveBeenCalled();
    answer(uploads[0].requestId, 200, JSON.stringify({ path: `input/${uploadId}.md` }));

    // The forwarded prompt carries the attachment metadata and the display text.
    const prompts = hostMessages(harness.postToHost, 'opencode.apiRequest')
      .filter((message) => /\/prompt(?:\?|$)/.test(message.path));
    expect(prompts.length).toBe(1);
    const forwarded = JSON.parse(decodeB64(prompts[0].bodyBase64));
    expect(forwarded.metadata.displayText).toBe('перенеси историю');
    expect(forwarded.metadata.attachments).toEqual([
      { name: 'history.md', mime: 'text/markdown', path: `input/${uploadId}.md` },
    ]);
    expect(forwarded.text).toContain('Attached file: `input/' + uploadId + '.md`');
    expect(prompts[0].path).toBe(promptPath);

    // A repeated terminal ack for the same upload never forwards a second prompt.
    harness.controller.handleHostMessage({
      version: 1, type: 'opencode.responseEnd', requestId: uploads[0].requestId,
    });
    const promptsAfter = hostMessages(harness.postToHost, 'opencode.apiRequest')
      .filter((message) => /\/prompt(?:\?|$)/.test(message.path));
    expect(promptsAfter.length).toBe(1);

    // The staging ledger is cleared through the success callback, by file identity.
    expect(onStagedForwarded).toHaveBeenCalledTimes(1);
    expect(onStagedForwarded).toHaveBeenCalledWith(stagedFile);
    harness.controller.dispose();
  });

  it('a staged file makes even a non-plain prompt submission fail closed instead of going fileless', () => {
    const stagedFile = { name: 'history.md' };
    const harness = createSharedHarness({
      getStagedAttachment: () => stagedFile,
      onTemplateRequest: vi.fn(),
    });
    const session = `ses_${'s'.repeat(26)}`;
    // Queue delivery is not a plain composer shape: the template flow can never carry
    // the file for it, so the submission must be rejected rather than sent fileless.
    const promptBody = { id: 'msg_inputqueued1', text: 'перенеси историю', delivery: 'queue' };
    const promptPath = `/api/session/${session}/prompt`;
    frameRequest(harness, requestMessage({
      requestId: REQUEST_ID,
      method: 'POST',
      path: promptPath,
      url: `https://hub-opencode.local${promptPath}`,
      bodyBase64: utf8b64(JSON.stringify(promptBody)),
    }));
    expect(hostMessages(harness.postToHost, 'opencode.apiRequest')).toEqual([]);
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart');
    expect(starts.length).toBe(1);
    expect(starts[0].status).toBe(409);
    harness.controller.dispose();
  });
});
describe('shared document export mediation', () => {
  const sesId = `ses_${'d'.repeat(26)}`;
  const validDoc = Object.freeze({
    key: 'msg_abc:tool-1',
    sessionId: sesId,
    messageId: 'msg_abc',
    toolId: 'tool-1',
    fileName: 'report.pdf',
    size: 5,
    sha256: 'a'.repeat(64),
  });
  const utf8b64x = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  const decodeB64x = (value) => new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
  const frameRequest = (harness, message) => harness.controller.handleFrameMessage({
    source: harness.frameWindow, data: message,
  });

  const createSharedExportHarness = (extra = {}) => {
    const harness = createHarness({ shared: true, ...extra });
    harness.controller.start();
    harness.controller.handleFrameMessage({ source: harness.frameWindow, data: helloMessage() });
    completeNativeBind(harness.controller, 'opencode.openResult', harness.postToHost);
    return harness;
  };

  const apiRequests = (postToHost) => hostMessages(postToHost, 'opencode.apiRequest');

  it('hard-denies frame-originated host document actions on shared with a synthetic 403 and zero outbound traffic', () => {
    const harness = createSharedExportHarness();
    const paths = [
      `/api/session/${sesId}/hub-export`,
      `/api/session/${sesId}/hub-document`,
      '/api/hub-documents/download?name=report.pdf',
      `/api/session/${sesId}/HUB-EXPORT`,
    ];
    paths.forEach((path, index) => {
      frameRequest(harness, requestMessage({
        requestId: `req_${String(index).padStart(32, '0')}`,
        method: 'POST',
        path,
        url: `https://hub-opencode.local${path}`,
        bodyBase64: utf8b64x('{}'),
      }));
    });
    expect(apiRequests(harness.postToHost)).toEqual([]);
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart');
    expect(starts.length).toBe(paths.length);
    for (const start of starts) expect(start.status).toBe(403);
    expect(harness.controller.activeRequestCount()).toBe(0);
    harness.controller.dispose();
  });

  it('without the consent callback a shared exact upload fails closed with a synthetic 403 and no forwarding', () => {
    // No onSharedUploadRequest at all: the gate is absent, so nothing may ever stream.
    const harness = createSharedExportHarness();
    const uploadId = 'f'.repeat(32);
    const path = `/api/hub-documents/upload?id=${uploadId}&ext=pdf&last=0`;
    frameRequest(harness, requestMessage({
      requestId: REQUEST_ID, method: 'POST', path,
      url: `https://hub-opencode.local${path}`, bodyBase64: btoa('chunk-one'),
    }));
    expect(apiRequests(harness.postToHost)).toEqual([]);
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart')
      .filter((start) => start.requestId === REQUEST_ID);
    expect(starts.length).toBe(1);
    expect(starts[0].status).toBe(403);
    expect(harness.controller.activeRequestCount()).toBe(0);
    harness.controller.dispose();
  });

  it('still forwards the exact same paths on a non-shared controller: the deny is shared-only', () => {
    const harness = createHarness();
    harness.controller.start();
    harness.controller.handleFrameMessage({ source: harness.frameWindow, data: helloMessage() });
    completeNativeBind(harness.controller, 'opencode.openResult', harness.postToHost);
    const path = `/api/session/${sesId}/hub-export`;
    frameRequest(harness, requestMessage({
      requestId: REQUEST_ID,
      method: 'POST',
      path,
      url: `https://hub-opencode.local${path}`,
      bodyBase64: utf8b64x('{}'),
    }));
    expect(apiRequests(harness.postToHost).length).toBe(1);
    harness.controller.dispose();
  });

  it('readSharedDocument posts exactly one host-only verified export and never leaks a single byte to the frame', async () => {
    const harness = createSharedExportHarness();
    const pending = harness.controller.readSharedDocument(validDoc);
    expect(pending).not.toBeNull();
    const sent = apiRequests(harness.postToHost);
    expect(sent.length).toBe(1);
    expect(sent[0].method).toBe('POST');
    expect(sent[0].path).toBe(`/api/session/${sesId}/hub-export`);
    expect(sent[0].headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(decodeB64x(sent[0].bodyBase64))).toEqual({
      messageId: 'msg_abc', toolId: 'tool-1', action: 'save',
    });
    // Neither the action body nor any later chunk ever carries a path or filename.
    expect(decodeB64x(sent[0].bodyBase64)).not.toContain('report.pdf');

    const payload = [104, 101, 108, 108, 111];
    harness.controller.handleHostMessage(hostResponseStart(sent[0].requestId, {
      headers: { 'content-type': 'application/octet-stream' },
    }));
    harness.controller.handleHostMessage({
      version: 1, type: 'opencode.responseData', requestId: sent[0].requestId,
      dataBase64: btoa(String.fromCharCode(...payload.slice(0, 3))),
    });
    harness.controller.handleHostMessage({
      version: 1, type: 'opencode.responseData', requestId: sent[0].requestId,
      dataBase64: btoa(String.fromCharCode(...payload.slice(3))),
    });
    harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: sent[0].requestId });
    const bytes = await pending;
    expect(Array.from(bytes)).toEqual(payload);
    // Strictly nothing of this exchange reached the frame document.
    const frameTraffic = harness.frameWindow.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.requestId === sent[0].requestId);
    expect(frameTraffic).toEqual([]);
    harness.controller.dispose();
  });

  it('a byte count beyond the verified size cancels the stream host-side and resolves null', async () => {
    const harness = createSharedExportHarness();
    const pending = harness.controller.readSharedDocument(validDoc);
    const sent = apiRequests(harness.postToHost).at(-1);
    harness.controller.handleHostMessage(hostResponseStart(sent.requestId, {
      headers: { 'content-type': 'application/octet-stream' },
    }));
    harness.controller.handleHostMessage({
      version: 1, type: 'opencode.responseData', requestId: sent.requestId,
      dataBase64: btoa('123456'),
    });
    expect(await pending).toBeNull();
    const cancels = hostMessages(harness.postToHost, 'opencode.cancel')
      .filter((message) => message.targetRequestId === sent.requestId);
    expect(cancels.length).toBe(1);
    const frameTraffic = harness.frameWindow.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.requestId === sent.requestId);
    expect(frameTraffic).toEqual([]);
    harness.controller.dispose();
  });

  it('an undersized or wrong-type reply resolves null and never assembles bytes', async () => {
    for (const variant of ['undersized', 'wrongtype', 'errorstatus']) {
      const harness = createSharedExportHarness();
      const pending = harness.controller.readSharedDocument(validDoc);
      const sent = apiRequests(harness.postToHost).at(-1);
      if (variant === 'wrongtype') {
        harness.controller.handleHostMessage(hostResponseStart(sent.requestId, {
          headers: { 'content-type': 'application/json' },
        }));
      } else if (variant === 'errorstatus') {
        harness.controller.handleHostMessage(hostResponseStart(sent.requestId, {
          status: 409, headers: { 'content-type': 'application/octet-stream' },
        }));
      } else {
        harness.controller.handleHostMessage(hostResponseStart(sent.requestId, {
          headers: { 'content-type': 'application/octet-stream' },
        }));
        harness.controller.handleHostMessage({
          version: 1, type: 'opencode.responseData', requestId: sent.requestId, dataBase64: btoa('123'),
        });
        harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: sent.requestId });
      }
      expect(await pending).toBeNull();
      harness.controller.dispose();
    }
  });

  it('readers are inert without shared mode, with invalid ids or with invalid candidates — no traffic at all', async () => {
    const plain = createHarness();
    plain.controller.start();
    plain.controller.handleFrameMessage({ source: plain.frameWindow, data: helloMessage() });
    completeNativeBind(plain.controller, 'opencode.openResult', plain.postToHost);
    expect(plain.controller.listSharedDocuments(sesId)).toBeNull();
    expect(await plain.controller.readSharedDocument(validDoc)).toBeNull();
    expect(apiRequests(plain.postToHost)).toEqual([]);
    plain.controller.dispose();

    const harness = createSharedExportHarness();
    expect(harness.controller.listSharedDocuments('not-a-session')).toBeNull();
    expect(harness.controller.listSharedDocuments(`ses_${'d'.repeat(25)}`)).toBeNull();
    for (const bad of [
      { ...validDoc, fileName: 'mail.eml' },
      { ...validDoc, size: 0 },
      { ...validDoc, size: 8 * 1024 * 1024 + 1 },
      { ...validDoc, sha256: 'xyz' },
      null,
    ]) {
      expect(await harness.controller.readSharedDocument(bad)).toBeNull();
    }
    expect(apiRequests(harness.postToHost)).toEqual([]);
    harness.controller.dispose();
  });

  it('can list an earlier file after two full messages with mirrored display text', async () => {
    const harness = createSharedExportHarness();
    const pending = harness.controller.listSharedDocuments(sesId);
    const { requestId } = apiRequests(harness.postToHost).at(-1);
    const text = 'x'.repeat(128 * 1024);
    const row = { type: 'user', text, metadata: { displayText: text } };
    const earlier = { type: 'assistant', id: 'msg_earlier', content: [{ type: 'tool', name: 'docs_create_docx' }] };
    const json = JSON.stringify({ data: [row, row, earlier] });
    harness.controller.handleHostMessage(hostResponseStart(requestId));
    for (let start = 0; start < json.length; start += 16384) {
      harness.controller.handleHostMessage({
        version: 1, type: 'opencode.responseData', requestId,
        dataBase64: utf8b64x(json.slice(start, start + 16384)),
      });
    }
    harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId });
    expect((await pending)?.at(-1)).toEqual(earlier);
    harness.controller.dispose();
  });

  it('listSharedDocuments reads the exact bounded newest-first GET shape', async () => {
    const harness = createSharedExportHarness();
    const pending = harness.controller.listSharedDocuments(sesId);
    expect(pending).not.toBeNull();
    const sent = apiRequests(harness.postToHost).at(-1);
    expect(sent.method).toBe('GET');
    expect(sent.path).toBe(`/api/session/${sesId}/message?limit=32&order=desc`);
    harness.controller.handleHostMessage(hostResponseStart(sent.requestId));
    harness.controller.handleHostMessage({
      version: 1, type: 'opencode.responseData', requestId: sent.requestId,
      dataBase64: utf8b64x(JSON.stringify({ data: [{ type: 'idle', outcome: 'succeeded' }] })),
    });
    harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: sent.requestId });
    expect(await pending).toEqual([{ type: 'idle', outcome: 'succeeded' }]);
    harness.controller.dispose();
  });

  it('a live approved chain rejects a concurrent different upload id instead of holding it', () => {
    const onSharedUploadRequest = vi.fn();
    const harness = createSharedExportHarness({ onSharedUploadRequest });
    const firstPath = `/api/hub-documents/upload?id=${'f'.repeat(32)}&ext=pdf&last=0`;
    frameRequest(harness, requestMessage({
      requestId: REQUEST_ID, method: 'POST', path: firstPath,
      url: `https://hub-opencode.local${firstPath}`, bodyBase64: btoa('chunk-one'),
    }));
    expect(onSharedUploadRequest).toHaveBeenCalledTimes(1);
    const info = onSharedUploadRequest.mock.calls[0][0];
    harness.controller.decideSharedUpload(info, true);
    expect(apiRequests(harness.postToHost).length).toBe(1);

    // A second file racing the approved chain is rejected outright: never held, never forwarded.
    const secondPath = `/api/hub-documents/upload?id=${'e'.repeat(32)}&ext=md&last=0`;
    frameRequest(harness, requestMessage({
      requestId: SECOND_REQUEST_ID, method: 'POST', path: secondPath,
      url: `https://hub-opencode.local${secondPath}`, bodyBase64: btoa('other'),
    }));
    expect(onSharedUploadRequest).toHaveBeenCalledTimes(1);
    expect(apiRequests(harness.postToHost).length).toBe(1);
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart')
      .filter((start) => start.requestId === SECOND_REQUEST_ID);
    expect(starts.length).toBe(1);
    expect(starts[0].status).toBe(409);
    harness.controller.dispose();
  });

  it('a failed chain chunk response revokes the chain: continuation chunks are never forwarded without a fresh approval', () => {
    const onSharedUploadRequest = vi.fn();
    const harness = createSharedExportHarness({ onSharedUploadRequest });
    const uploadId = 'f'.repeat(32);
    const chunkPath = (last) => `/api/hub-documents/upload?id=${uploadId}&ext=pdf&last=${last}`;
    frameRequest(harness, requestMessage({
      requestId: REQUEST_ID, method: 'POST', path: chunkPath('0'),
      url: `https://hub-opencode.local${chunkPath('0')}`, bodyBase64: btoa('chunk-one'),
    }));
    const info = onSharedUploadRequest.mock.calls[0][0];
    harness.controller.decideSharedUpload(info, true);
    const firstSent = apiRequests(harness.postToHost).at(-1);
    expect(firstSent.path).toBe(chunkPath('0'));

    // The server answers the first chunk with a failure: the approval dies with it.
    harness.controller.handleHostMessage(hostResponseStart(firstSent.requestId, { status: 500 }));
    harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: firstSent.requestId });

    const forwardedBefore = harness.postToHost.mock.calls.filter(([m]) => m.type === 'opencode.apiRequest').length;
    frameRequest(harness, requestMessage({
      requestId: SECOND_REQUEST_ID, method: 'POST', path: chunkPath('0'),
      url: `https://hub-opencode.local${chunkPath('0')}`, bodyBase64: btoa('chunk-two'),
    }));
    // Not forwarded: either held anew or rejected, but never streamed on the dead authorization.
    const forwarded = harness.postToHost.mock.calls.filter(([m]) => m.type === 'opencode.apiRequest').length;
    expect(forwarded).toBe(forwardedBefore);
    harness.controller.dispose();
  });
});


describe('shared mail upload memory', () => {
  const SESSION = `ses_${'s'.repeat(26)}`;
  const OTHER_SESSION = `ses_${'t'.repeat(26)}`;
  const INPUT = `msg_${'u'.repeat(26)}`;
  const UPLOAD_HEX = 'ab'.repeat(16);
  const FILE_NAME = 'Отчёт QA.pdf';
  const DISPLAY = 'Отправь это qa@example.org, прошу взять в работу.';
  const ACTION_ID = '8fef68f5-1111-4222-8333-444444444444';

  const utf8b64m = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  const apiRequestsM = (postToHost) => hostMessages(postToHost, 'opencode.apiRequest');
  const mailHarness = (extra = {}) => {
    const onSharedUploadRequest = vi.fn();
    const harness = createHarness({
      shared: true,
      onSharedUploadRequest,
      onMailSourceRequest: vi.fn(),
      isMailDraftEnabled: () => true,
      isMailSendEnabled: () => true,
      ...extra,
    });
    harness.controller.start();
    harness.controller.handleFrameMessage({ source: harness.frameWindow, data: helloMessage() });
    completeNativeBind(harness.controller, 'opencode.openResult', harness.postToHost);
    harness.onSharedUploadRequest = onSharedUploadRequest;
    return harness;
  };
  const frameRequestM = (harness, message) => harness.controller.handleFrameMessage({
    source: harness.frameWindow, data: message,
  });
  const chunkRequest = (requestId, id, ext, last, content) => {
    const path = `/api/hub-documents/upload?id=${id}&ext=${ext}&last=${last}`;
    return requestMessage({
      requestId, method: 'POST', path,
      url: `https://hub-opencode.local${path}`, bodyBase64: utf8b64m(content),
    });
  };
  let chunkCounter = 0;
  const nextReq = () => `req_${String(chunkCounter += 1).padStart(32, '0')}`;

  // Runs one full approved upload of `chunks` (last element final), answering each
  // forwarded chunk with the exact stock response. Returns the apiRequest ids.
  const runUpload = (harness, id, ext, chunks, { failIntermediate = false } = {}) => {
    const ids = [];
    chunks.forEach((content, index) => {
      const last = index === chunks.length - 1 ? '1' : '0';
      frameRequestM(harness, chunkRequest(nextReq(), id, ext, last, content));
      if (index === 0) {
        const info = harness.onSharedUploadRequest.mock.calls.at(-1)[0];
        expect(harness.controller.decideSharedUpload(info, true)).toBe(true);
      }
      const sent = apiRequestsM(harness.postToHost).at(-1);
      ids.push(sent.requestId);
      if (last === '1') {
        harness.controller.handleHostMessage(hostResponseStart(sent.requestId));
        harness.controller.handleHostMessage({
          version: 1, type: 'opencode.responseData', requestId: sent.requestId,
          dataBase64: utf8b64m(JSON.stringify({ path: `input/${id}.${ext}` })),
        });
      } else {
        harness.controller.handleHostMessage(hostResponseStart(sent.requestId, { status: failIntermediate ? 500 : 204 }));
      }
      harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: sent.requestId });
    });
    return ids;
  };

  const sendStockPrompt = (harness, { session = SESSION, input = INPUT, path = `input/${UPLOAD_HEX}.pdf`, display = DISPLAY, name = FILE_NAME, mime = 'application/pdf', files = [] } = {}) => {
    const promptPath = `/api/session/${session}/prompt`;
    frameRequestM(harness, requestMessage({
      requestId: nextReq(), method: 'POST', path: promptPath,
      url: `https://hub-opencode.local${promptPath}`,
      bodyBase64: utf8b64m(JSON.stringify({
        id: input,
        files,
        text: `${display}
Attached file: \`${path}\``,
        metadata: { displayText: display, attachments: [{ name, mime, path }] },
      })),
    }));
  };

  it('assembles exact approved bytes across chunks and binds them to the stock prompt', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA', 'BBB']);
    sendStockPrompt(harness);
    const rows = harness.controller.listMailUploads(SESSION);
    expect(rows).toHaveLength(1);
    expect(rows[0].fileName).toBe(FILE_NAME);
    expect(rows[0].inputId).toBe(INPUT);
    expect(rows[0].bytes).toBeUndefined();
    expect(new TextDecoder().decode(new Uint8Array(await rows[0].file.arrayBuffer()))).toBe('AAABBB');
    expect(harness.controller.listMailUploads(OTHER_SESSION)).toEqual([]);
    harness.controller.dispose();
  });

  it('never tracks a rejected upload, a failed intermediate or a duplicate path', () => {
    // Rejection: approval denied means no bytes are ever remembered.
    const rejected = mailHarness();
    frameRequestM(rejected, chunkRequest(nextReq(), UPLOAD_HEX, 'pdf', '1', 'AAA'));
    const info = rejected.onSharedUploadRequest.mock.calls[0][0];
    rejected.controller.decideSharedUpload(info, false);
    sendStockPrompt(rejected);
    expect(rejected.controller.listMailUploads(SESSION)).toEqual([]);
    rejected.controller.dispose();

    // A failed intermediate response invalidates the whole chain candidate.
    const failed = mailHarness();
    runUpload(failed, UPLOAD_HEX, 'pdf', ['AAA', 'BBB'], { failIntermediate: true });
    sendStockPrompt(failed);
    expect(failed.controller.listMailUploads(SESSION)).toEqual([]);
    failed.controller.dispose();
  });

  it('never binds a cross-session prompt, a wrong path or an unapproved upload', () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA', 'BBB']);
    // Wrong path reference in the prompt: no binding.
    sendStockPrompt(harness, { input: `msg_${'v'.repeat(26)}`, path: 'input/cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd.pdf' });
    expect(harness.controller.listMailUploads(SESSION)).toEqual([]);
    harness.controller.dispose();

    // Upload performed after the session was already reported binds only to it:
    // a prompt of another session can never claim these bytes.
    const cross = mailHarness();
    cross.controller.handleFrameMessage({
      source: cross.frameWindow,
      data: { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId: SESSION },
    });
    runUpload(cross, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(cross, { session: OTHER_SESSION });
    expect(cross.controller.listMailUploads(OTHER_SESSION)).toEqual([]);
    expect(cross.controller.listMailUploads(SESSION)).toEqual([]);
    cross.controller.dispose();
  });

  const envelope = (actionId, nonce = 'abc12345') => {
    const payload = JSON.stringify({
      ok: true,
      tool_id: 'office.action.mail_send_draft',
      data: {
        action_card: {
          action_type: 'office.mail.send', status: 'pending',
          confirm_required: true, pending_action_id: actionId,
        },
      },
      mcp_trust: { nonce },
    });
    return `<<UNTRUSTED_tool_result nonce=${nonce} source=hub_mcp>>
${payload}
<<END_UNTRUSTED_tool_result nonce=${nonce}>>`;
  };

  const historyRows = ({ outcome = 'succeeded', userOverrides = {}, actionId = ACTION_ID } = {}) => ([
    { id: 'row_idle_close', type: 'idle', outcome },
    {
      id: 'row_assistant', type: 'assistant',
      content: [{
        type: 'tool', executed: false, name: 'hub_hub_office_action_mail_send_draft',
        state: { status: 'completed', content: [{ type: 'text', text: envelope(actionId) }] },
      }],
    },
    {
      id: INPUT, type: 'user',
      metadata: {
        displayText: DISPLAY, agent: '', model: '',
        attachments: [{ name: FILE_NAME, mime: 'application/pdf', path: `input/${UPLOAD_HEX}.pdf` }],
        ...userOverrides,
      },
    },
  ]);

  const answerFirstRead = (harness, rows) => {
    const sent = apiRequestsM(harness.postToHost).at(-1);
    expect(sent.method).toBe('GET');
    expect(sent.path).toBe(`/api/session/${SESSION}/message?limit=32&order=desc`);
    harness.controller.handleHostMessage(hostResponseStart(sent.requestId));
    harness.controller.handleHostMessage({
      version: 1, type: 'opencode.responseData', requestId: sent.requestId,
      dataBase64: utf8b64m(JSON.stringify({ data: rows })),
    });
    harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: sent.requestId });
  };

  it('reads an older page only within the same report session and stops a repeated cursor', async () => {
    const harness = mailHarness();
    sendStockPrompt(harness);
    const read = harness.controller.listReportDocuments(SESSION, 'office.mail.send');
    const page = (data) => {
      const sent = apiRequestsM(harness.postToHost).at(-1);
      harness.controller.handleHostMessage(hostResponseStart(sent.requestId));
      harness.controller.handleHostMessage({
        version: 1, type: 'opencode.responseData', requestId: sent.requestId,
        dataBase64: utf8b64m(JSON.stringify({ data, cursor: { next: 'msg_prev' } })),
      });
      harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: sent.requestId });
    };
    const first = Array.from({ length: 32 }, (_, i) => ({ id: 'msg_' + i, type: 'assistant' }));
    page(first);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(apiRequestsM(harness.postToHost).at(-1).path).toBe('/api/session/' + SESSION + '/message?limit=32&cursor=msg_prev');
    page([{ id: 'msg_old', type: 'user' }]);
    const result = await read;
    expect(result.complete).toBe(false);
    expect(result.rows.at(-1).id).toBe('msg_old');
    harness.controller.dispose();
  });

  it('leaves a composer upload for explicit choice when the page can hide an earlier output', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(harness);
    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, [...historyRows(), { type: 'idle', outcome: 'succeeded' },
      ...Array.from({ length: 28 }, (_, i) => ({ id: 'msg_older' + i, type: 'assistant' }))]);
    expect(await claim).toBeNull();
    expect(harness.controller.listMailUploads(SESSION)).toHaveLength(1);
    harness.controller.dispose();
  });

  it('does not consume a submitted original when the card requests an earlier document', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(harness);
    const rows = historyRows();
    rows[1].content[0].state.input = { attach_previous: true };
    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new globalThis.AbortController().signal);
    answerFirstRead(harness, rows);
    expect(await claim).toBeNull();
    expect(harness.controller.listMailUploads(SESSION)).toHaveLength(1);
    harness.controller.dispose();
  });

  it('keeps the upload available for manual selection when a prior generated file competes', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(harness);
    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    const receipt = {
      valid: true, reopenedOk: true, download: { type: 'file', name: 'Report.xlsx' },
      path: 'output/Report.xlsx', sizeBytes: 123, sha256: 'af'.repeat(32),
    };
    answerFirstRead(harness, [
      ...historyRows(),
      { type: 'idle', outcome: 'succeeded' },
      { type: 'assistant', id: 'msg_earlier', content: [{
        type: 'tool', id: 'toolu-doc', name: 'docs_create_xlsx', executed: false,
        state: { status: 'completed', content: [{ type: 'text', text: JSON.stringify(receipt) }] },
      }] },
      { type: 'user', id: 'msg_first', metadata: { displayText: 'Создай таблицу' } },
    ]);
    expect(await claim).toBeNull();
    expect(harness.controller.listMailUploads(SESSION)).toHaveLength(1);
    harness.controller.dispose();
  });

  it.each([
    ['helpdesk.request_draft', 'office.mail.send', true],
    ['helpdesk.request_draft', 'helpdesk.request.create', true],
    ['office.action.task_create_draft', 'office.task.create', true],
    ['office.action.mail_send_draft', 'office.task.create', false],
  ])('binds only the requested draft for %s → %s', async (tool, action, accepted) => {
    const harness = mailHarness({
      isMailSendEnabled: () => action === 'office.mail.send',
      isMailDraftEnabled: () => action === 'office.mail.send',
      isDocumentDraftEnabled: () => true,
    });
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(harness);
    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal, action);
    const rows = historyRows();
    const part = rows[1].content[0];
    part.name = 'hub_hub_' + tool.replaceAll('.', '_');
    part.state.content[0].text = envelope(ACTION_ID).replace('office.action.mail_send_draft', tool)
      .replace('office.mail.send', action);
    answerFirstRead(harness, rows);
    const file = await claim;
    if (accepted) expect(file?.name).toBe(FILE_NAME);
    else expect(file).toBeNull();
    harness.controller.dispose();
  });

  it('cannot claim a mail attachment after mail revocation while task drafts remain enabled', async () => {
    let allowed = true;
    const harness = mailHarness({ isMailSendEnabled: () => allowed, isDocumentDraftEnabled: () => true });
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(harness);
    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    allowed = false;
    answerFirstRead(harness, historyRows());
    expect(await claim).toBeNull();
    expect(harness.controller.listMailUploads(SESSION)).toEqual([]);
    harness.controller.dispose();
  });

  it('claims the exact-turn upload once with byte-identical content and never twice', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA', 'BBB']);
    sendStockPrompt(harness);

    const first = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, historyRows());
    const file = await first;
    expect(file).not.toBeNull();
    expect(file.name).toBe(FILE_NAME);
    expect(new TextDecoder().decode(new Uint8Array(await file.arrayBuffer()))).toBe('AAABBB');

    // The very same action id never claims again, even with the history unchanged.
    const second = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    expect(await second).toBeNull();
    harness.controller.dispose();
  });

  it('never claims an interrupted turn, an automated row, a wrong action or a foreign session', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA', 'BBB']);
    sendStockPrompt(harness);

    // Wrong action id: the tool proof carries a different pending card.
    const wrong = harness.controller.claimMailUpload(SESSION, 'aaaaaaaa-0000-4000-8000-000000000000', new AbortController().signal);
    answerFirstRead(harness, historyRows());
    expect(await wrong).toBeNull();

    // Automation marker on the user row disqualifies the turn outright.
    const automated = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, historyRows({ userOverrides: { automation: true } }));
    expect(await automated).toBeNull();

    // Interrupted close is never a successful turn.
    const interrupted = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, historyRows({ outcome: 'interrupted' }));
    expect(await interrupted).toBeNull();

    // A different session sees no candidates at all and never reads.
    const foreign = harness.controller.claimMailUpload(OTHER_SESSION, ACTION_ID, new AbortController().signal);
    expect(await foreign).toBeNull();
    harness.controller.dispose();
  });

  const sendStockPromptMulti = (harness, items, { session = SESSION, input = INPUT, display = DISPLAY } = {}) => {
    const promptPath = `/api/session/${session}/prompt`;
    const lines = [display, ...items.map((item) => `Attached file: \`${item.path}\``)];
    frameRequestM(harness, requestMessage({
      requestId: nextReq(), method: 'POST', path: promptPath,
      url: `https://hub-opencode.local${promptPath}`,
      bodyBase64: utf8b64m(JSON.stringify({
        id: input,
        text: lines.join('\n'),
        metadata: {
          displayText: display,
          attachments: items.map((item) => ({ name: item.name, mime: 'application/pdf', path: item.path })),
        },
      })),
    }));
  };

  it('two files in one prompt are both listed for the chooser but never auto-attach', async () => {
    const harness = mailHarness();
    const secondHex = 'cd'.repeat(16);
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    runUpload(harness, secondHex, 'pdf', ['CCC']);
    sendStockPromptMulti(harness, [
      { path: `input/${UPLOAD_HEX}.pdf`, name: FILE_NAME },
      { path: `input/${secondHex}.pdf`, name: 'Второй.pdf' },
    ]);
    expect(harness.controller.listMailUploads(SESSION)).toHaveLength(2);
    // Even with a perfectly formed waiting card in a successful turn, the ambiguity
    // of two attachments in the one prompt is the employee's explicit decision.
    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, historyRows({
      userOverrides: {
        attachments: [
          { name: FILE_NAME, mime: 'application/pdf', path: `input/${UPLOAD_HEX}.pdf` },
          { name: 'Второй.pdf', mime: 'application/pdf', path: `input/${secondHex}.pdf` },
        ],
      },
    }));
    expect(await claim).toBeNull();
    harness.controller.dispose();
  });

  it('matches the exact second consecutive turn, never the older different document', async () => {
    const harness = mailHarness();
    const secondHex = 'cd'.repeat(16);
    const input2 = `msg_${'w'.repeat(26)}`;
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    runUpload(harness, secondHex, 'pdf', ['CCC']);
    sendStockPrompt(harness);
    sendStockPrompt(harness, {
      input: input2, path: `input/${secondHex}.pdf`, name: 'Второй.pdf', display: 'И это тоже.',
    });
    expect(harness.controller.listMailUploads(SESSION)).toHaveLength(2);

    // Newest first: the card's own turn carries the SECOND pdf; the older turn with
    // the first pdf is outside the proof-anchored boundaries and must never win.
    const rows = [
      { id: 'row_idle_2', type: 'idle', outcome: 'succeeded' },
      {
        id: 'row_assistant_2', type: 'assistant',
        content: [{
          type: 'tool', executed: false, name: 'hub_hub_office_action_mail_send_draft',
          state: { status: 'completed', content: [{ type: 'text', text: envelope(ACTION_ID) }] },
        }],
      },
      {
        id: input2, type: 'user',
        metadata: {
          displayText: 'И это тоже.', agent: '', model: '',
          attachments: [{ name: 'Второй.pdf', mime: 'application/pdf', path: `input/${secondHex}.pdf` }],
        },
      },
      { id: 'row_idle_1', type: 'idle', outcome: 'succeeded' },
      {
        id: INPUT, type: 'user',
        metadata: {
          displayText: DISPLAY, agent: '', model: '',
          attachments: [{ name: FILE_NAME, mime: 'application/pdf', path: `input/${UPLOAD_HEX}.pdf` }],
        },
      },
    ];
    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, rows);
    const file = await claim;
    expect(file).not.toBeNull();
    expect(file.name).toBe('Второй.pdf');
    expect(new TextDecoder().decode(new Uint8Array(await file.arrayBuffer()))).toBe('CCC');
    harness.controller.dispose();
  });

  it('never substitutes the original when an edit was requested but no edit was completed', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(harness);
    const rows = historyRows();
    rows[1].content.find((part) => part.type === 'tool').state.input = { attach_edited: true };
    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, rows);
    expect(await claim).toBeNull();
    harness.controller.dispose();
  });

  it('never auto-attaches when the same turn generated or edited a document', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(harness);
    const rows = historyRows();
    rows[1].content.push({
      type: 'tool', executed: false, name: 'docs_edit_document',
      state: { status: 'completed', content: [{ type: 'text', text: '{}' }] },
    });
    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, rows);
    expect(await claim).toBeNull();
    harness.controller.dispose();
  });

  it('one upload never rides two actions, even when the second card matches', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(harness);
    const otherAction = 'aaaaaaaa-0000-4000-8000-000000000000';

    const first = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, historyRows());
    expect(await first).not.toBeNull();

    // A second waiting card whose proof honestly matches the same turn still gets
    // nothing: the exact immutable original was already consumed by the first claim.
    const second = harness.controller.claimMailUpload(SESSION, otherAction, new AbortController().signal);
    expect(await second).toBeNull();
    const reads = apiRequestsM(harness.postToHost).filter((sent) => sent.method === 'GET');
    expect(reads).toHaveLength(1);
    harness.controller.dispose();
  });

  it('a session switch invalidates the in-flight chain and unbound documents', () => {
    const harness = mailHarness();
    // In-flight chain: first chunk acknowledged, then the tab switches away.
    frameRequestM(harness, chunkRequest(nextReq(), UPLOAD_HEX, 'pdf', '0', 'AAA'));
    const info = harness.onSharedUploadRequest.mock.calls.at(-1)[0];
    expect(harness.controller.decideSharedUpload(info, true)).toBe(true);
    const sent = apiRequestsM(harness.postToHost).at(-1);
    harness.controller.handleHostMessage(hostResponseStart(sent.requestId, { status: 204 }));
    harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: sent.requestId });
    harness.controller.handleFrameMessage({
      source: harness.frameWindow,
      data: { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId: SESSION },
    });
    harness.controller.handleFrameMessage({
      source: harness.frameWindow,
      data: { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId: OTHER_SESSION },
    });
    // The final chunk after the switch can never complete the stale chain.
    frameRequestM(harness, chunkRequest(nextReq(), UPLOAD_HEX, 'pdf', '1', 'BBB'));
    sendStockPrompt(harness, { session: OTHER_SESSION });
    expect(harness.controller.listMailUploads(OTHER_SESSION)).toEqual([]);
    expect(harness.controller.listMailUploads(SESSION)).toEqual([]);
    harness.controller.dispose();

    // Completed but never bound documents likewise never cross the switch.
    const unbound = mailHarness();
    unbound.controller.handleFrameMessage({
      source: unbound.frameWindow,
      data: { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId: SESSION },
    });
    runUpload(unbound, UPLOAD_HEX, 'pdf', ['AAA']);
    unbound.controller.handleFrameMessage({
      source: unbound.frameWindow,
      data: { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId: OTHER_SESSION },
    });
    sendStockPrompt(unbound, { session: OTHER_SESSION });
    expect(unbound.controller.listMailUploads(OTHER_SESSION)).toEqual([]);
    unbound.controller.dispose();
  });

  it('invalidates once on the matching viewed upload turn without taking a card from the frame', () => {
    const onUploadTurnViewed = vi.fn();
    const h = mailHarness({ onUploadTurnViewed });
    const view = (session) => {
      const path = `/api/session/${session}/view`;
      frameRequestM(h, requestMessage({ requestId: nextReq(), method: 'POST', path,
        url: `https://hub-opencode.local${path}`, bodyBase64: utf8b64m('{"idle":123}') }));
    };
    view(SESSION);
    runUpload(h, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(h);
    view(OTHER_SESSION);
    expect(onUploadTurnViewed).not.toHaveBeenCalled();
    view(SESSION);
    view(SESSION);
    expect(onUploadTurnViewed).toHaveBeenCalledExactlyOnceWith(SESSION);
    expect(h.controller.listMailUploads(SESSION)).toHaveLength(1);
    h.controller.dispose();
  });

  it('never matches a foreign row id even with exact name, path and text', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA', 'BBB']);
    sendStockPrompt(harness);

    const rows = historyRows();
    rows[2].id = 'msg_wrong';
    const foreign = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, rows);
    expect(await foreign).toBeNull();

    // The true echoed id of the same turn is still the exact match afterwards.
    const exact = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, historyRows());
    expect(await exact).not.toBeNull();
    harness.controller.dispose();
  });

  it('manual pick claims the exact File object once and consumes it for every later path', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA', 'BBB']);
    sendStockPrompt(harness);
    const [row] = harness.controller.listMailUploads(SESSION);
    expect(row).toBeTruthy();

    // A stale row object — same key, different File object — never moves bytes.
    const stale = { ...row, file: new File(['x'], FILE_NAME) };
    expect(harness.controller.claimSelectedMailUpload(SESSION, ACTION_ID, stale)).toBeNull();
    expect(harness.controller.listMailUploads(SESSION)).toHaveLength(1);

    // The exact object is claimed once and disappears from every later listing.
    const file = harness.controller.claimSelectedMailUpload(SESSION, ACTION_ID, row);
    expect(file).toBe(row.file);
    expect(harness.controller.listMailUploads(SESSION)).toEqual([]);
    expect(harness.controller.claimSelectedMailUpload(SESSION, ACTION_ID, row)).toBeNull();

    // The consumed upload is invisible to the automatic scan too — without one read.
    const before = apiRequestsM(harness.postToHost).filter((sent) => sent.method === 'GET').length;
    expect(await harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal)).toBeNull();
    const after = apiRequestsM(harness.postToHost).filter((sent) => sent.method === 'GET').length;
    expect(after).toBe(before);
    harness.controller.dispose();
  });

  it('a session switch away and back never resurrects the bound file', () => {
    const harness = mailHarness();
    harness.controller.handleFrameMessage({
      source: harness.frameWindow,
      data: { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId: SESSION },
    });
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    sendStockPrompt(harness);
    expect(harness.controller.listMailUploads(SESSION)).toHaveLength(1);
    for (const sessionId of [OTHER_SESSION, SESSION]) {
      harness.controller.handleFrameMessage({
        source: harness.frameWindow,
        data: { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId },
      });
    }
    expect(harness.controller.listMailUploads(SESSION)).toEqual([]);
    harness.controller.dispose();
  });

  it('a duplicate completed path is forgotten instead of overwritten', () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'pdf', ['AAA']);
    runUpload(harness, UPLOAD_HEX, 'pdf', ['CCC']);
    sendStockPrompt(harness);
    expect(harness.controller.listMailUploads(SESSION)).toEqual([]);
    harness.controller.dispose();
  });

  // --- Photo regression (OC-PHOTO): stock PNG/JPEG/GIF/WEBP composer uploads ---

  const imageFileEntries = (hex, ext, mime, name) => [{
    uri: `file:///C:/stock/input/${hex}.${ext}`,
    mime,
    name,
  }];

  const sendImagePrompt = (harness, {
    session = SESSION, input = INPUT, hex = UPLOAD_HEX, ext = 'png', mime = 'image/png',
    name = 'image.png', display = DISPLAY, files = undefined,
  } = {}) => {
    sendStockPrompt(harness, {
      session, input, path: `input/${hex}.${ext}`, display, name, mime,
      files: files === undefined ? imageFileEntries(hex, ext, mime, name) : files,
    });
  };

  const imageHistoryRows = ({ hex = UPLOAD_HEX, ext = 'png', mime = 'image/png', name = 'image.png', attachmentMime = undefined } = {}) => historyRows({
    userOverrides: {
      attachments: [{ name, mime: attachmentMime === undefined ? mime : attachmentMime, path: `input/${hex}.${ext}` }],
    },
  });

  it.each([
    ['png', 'image/png', 'image.png'],
    ['jpg', 'image/jpeg', 'Снимок.JPG'],
    ['jpeg', 'image/jpeg', 'Отпуск.jpeg'],
    ['gif', 'image/gif', 'кадр.gif'],
    ['webp', 'image/webp', 'кадр.webp'],
  ])('photo upload: approved %s chunks claim once with byte-identical content', async (ext, mime, name) => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, ext, ['PNG1', 'PNG2']);
    sendImagePrompt(harness, { ext, mime, name });

    const first = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, imageHistoryRows({ ext, mime, name }));
    const file = await first;
    expect(file).not.toBeNull();
    expect(file.name).toBe(name);
    expect(new TextDecoder().decode(new Uint8Array(await file.arrayBuffer()))).toBe('PNG1PNG2');

    // The same action never claims again even with the history unchanged.
    const second = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    expect(await second).toBeNull();
    harness.controller.dispose();
  });

  it('photo upload: nothing binds without the exact stock files evidence', async () => {
    const cases = {
      // The foreign URI does not end with the immutable input path.
      'foreign uri': (hex, ext, mime, name) => [{ uri: `file:///C:/stock/input/${'f'.repeat(32)}.${ext}`, mime, name }],
      // No broker files evidence at all.
      'missing files': () => [],
      // An extra file entry is never the stock single-image submission.
      'extra files': (hex, ext, mime, name) => [
        ...imageFileEntries(hex, ext, mime, name),
        { uri: `file:///C:/stock/input/${hex}.${ext}`, mime, name },
      ],
      // The files entry mime must be exactly the pinned image type.
      'mime mismatch': (hex, ext, mime, name) => [{ uri: `file:///C:/stock/input/${hex}.${ext}`, mime: 'image/gif', name }],
      // Never a data URI.
      'data uri': (hex, ext, mime, name) => [{ uri: `data:${mime};base64,AAAA`, mime, name }],
      // Dot segments normalize away: the URI never round-trips exactly.
      traversal: (hex, ext, mime, name) => [{ uri: `file:///C:/stock/../input/${hex}.${ext}`, mime, name }],
      // Encoded separators or NUL are never a plain stock path.
      'encoded separator': (hex, ext, mime, name) => [{ uri: `file:///C:/stock%2finput/${hex}.${ext}`, mime, name }],
      // The files entry name is exactly the displayed attachment name.
      'filename mismatch': (hex, ext, mime, name) => [{ uri: `file:///C:/stock/input/${hex}.${ext}`, mime, name: 'other.png' }],
    };
    for (const [label, makeFiles] of Object.entries(cases)) {
      const harness = mailHarness();
      runUpload(harness, UPLOAD_HEX, 'png', ['PNG1']);
      sendImagePrompt(harness, { files: makeFiles(UPLOAD_HEX, 'png', 'image/png', 'image.png') });
      expect(harness.controller.listMailUploads(SESSION), label).toEqual([]);
      harness.controller.dispose();
    }
  });

  it('photo upload: an image mime on a document suffix never binds', async () => {
    for (const files of [
      [{ uri: `file:///C:/stock/input/${UPLOAD_HEX}.pdf`, mime: 'image/png', name: 'scan.pdf' }],
      [],
    ]) {
      const harness = mailHarness();
      runUpload(harness, UPLOAD_HEX, 'pdf', ['PDF1']);
      sendStockPrompt(harness, {
        path: `input/${UPLOAD_HEX}.pdf`, name: 'scan.pdf', mime: 'image/png', files,
      });
      expect(harness.controller.listMailUploads(SESSION)).toEqual([]);
      harness.controller.dispose();
    }
  });

  it('photo upload: a mismatched history mime never auto-claims the image', async () => {
    const harness = mailHarness();
    runUpload(harness, UPLOAD_HEX, 'png', ['PNG1']);
    sendImagePrompt(harness);

    // The turn row exists and matches except the echoed mime: never a guess.
    const wrong = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, imageHistoryRows({ attachmentMime: 'image/jpeg' }));
    expect(await wrong).toBeNull();
    harness.controller.dispose();
  });

  it('photo upload: two images in one prompt are listed but never auto-attach', async () => {
    const harness = mailHarness();
    const secondHex = 'cd'.repeat(16);
    runUpload(harness, UPLOAD_HEX, 'png', ['PNG1']);
    runUpload(harness, secondHex, 'png', ['PNG2']);
    // Multi-attachment prompt: reuse the multi helper shape with image mimes.
    const promptPath = `/api/session/${SESSION}/prompt`;
    const items = [
      { path: `input/${UPLOAD_HEX}.png`, name: 'one.png' },
      { path: `input/${secondHex}.png`, name: 'two.png' },
    ];
    const lines = [DISPLAY, ...items.map((item) => `Attached file: \`${item.path}\``)];
    frameRequestM(harness, requestMessage({
      requestId: nextReq(), method: 'POST', path: promptPath,
      url: `https://hub-opencode.local${promptPath}`,
      bodyBase64: utf8b64m(JSON.stringify({
        id: INPUT,
        text: lines.join('\n'),
        files: items.map((item) => ({ uri: `file:///C:/stock/${item.path}`, mime: 'image/png', name: item.name })),
        metadata: {
          displayText: DISPLAY,
          attachments: items.map((item) => ({ name: item.name, mime: 'image/png', path: item.path })),
        },
      })),
    }));
    expect(harness.controller.listMailUploads(SESSION)).toHaveLength(2);

    const claim = harness.controller.claimMailUpload(SESSION, ACTION_ID, new AbortController().signal);
    answerFirstRead(harness, historyRows({
      userOverrides: {
        attachments: items.map((item) => ({ name: item.name, mime: 'image/png', path: item.path })),
      },
    }));
    expect(await claim).toBeNull();
    harness.controller.dispose();
  });


  it('an out-of-order continuation chunk invalidates the chain outright', () => {
    const harness = mailHarness();
    // First chunk approved but never acknowledged before the next one starts.
    frameRequestM(harness, chunkRequest(nextReq(), UPLOAD_HEX, 'pdf', '0', 'AAA'));
    const info = harness.onSharedUploadRequest.mock.calls.at(-1)[0];
    expect(harness.controller.decideSharedUpload(info, true)).toBe(true);
    frameRequestM(harness, chunkRequest(nextReq(), UPLOAD_HEX, 'pdf', '1', 'BBB'));
    const sent = apiRequestsM(harness.postToHost).at(-1);
    harness.controller.handleHostMessage(hostResponseStart(sent.requestId));
    harness.controller.handleHostMessage({
      version: 1, type: 'opencode.responseData', requestId: sent.requestId,
      dataBase64: utf8b64m(JSON.stringify({ path: `input/${UPLOAD_HEX}.pdf` })),
    });
    harness.controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: sent.requestId });
    sendStockPrompt(harness);
    expect(harness.controller.listMailUploads(SESSION)).toEqual([]);
    harness.controller.dispose();
  });
});
// ---------------------------------------------------------------------------
// Hybrid shared-transcript integration: two runtimes (PC/web) over one server
// history and two distinct mock broker stores. The broker answers synchronously
// from its own state; every GUI-visible byte passes the real relay pipeline.
// ---------------------------------------------------------------------------

const HISTORY_SES = `ses_${'h'.repeat(26)}`;
const HISTORY_SES_FOREIGN = `ses_${'z'.repeat(26)}`;

const utf8ToBase64 = (value) => Buffer.from(value, 'utf8').toString('base64');
const base64ToUtf8 = (value) => Buffer.from(value, 'base64').toString('utf8');

const createMockBroker = () => {
  const state = {
    sessions: [],
    messages: new Map(),
    prompts: [],
    creates: [],
  };
  const pending = [];
  const postToHost = vi.fn((message) => {
    if (message?.type === 'opencode.apiRequest') pending.push(message);
    return true;
  });
  const rows = (sessionId) => state.messages.get(sessionId) ?? [];
  const respondJson = (controller, request, status, body) => {
    controller.handleHostMessage({
      version: 1, type: 'opencode.responseStart', requestId: request.requestId,
      status, statusText: status === 200 ? 'OK' : 'Error', headers: { 'content-type': 'application/json' },
    });
    if (body !== null) {
      controller.handleHostMessage({
        version: 1, type: 'opencode.responseData', requestId: request.requestId,
        dataBase64: utf8ToBase64(JSON.stringify(body)),
      });
    }
    controller.handleHostMessage({ version: 1, type: 'opencode.responseEnd', requestId: request.requestId });
  };
  const flush = (controller) => {
    while (pending.length) {
      const request = pending.shift();
      const path = request.path.split('?')[0];
      if (request.method === 'GET' && path === '/api/session') {
        respondJson(controller, request, 200, { data: state.sessions.slice().reverse() });
      } else if (request.method === 'GET' && /^\/api\/session\/ses_[A-Za-z0-9]{26}$/.test(path)) {
        const session = state.sessions.find((item) => item.id === path.split('/')[3]);
        respondJson(controller, request, session ? 200 : 404, { data: session });
      } else if (request.method === 'POST' && path === '/api/session') {
        const body = JSON.parse(base64ToUtf8(request.bodyBase64));
        if (!state.sessions.some((session) => session.id === body.id)) {
          state.sessions.push({ id: body.id, title: body.title });
        }
        state.creates.push(body);
        respondJson(controller, request, 200, { data: { id: body.id, title: body.title } });
      } else if (request.method === 'GET' && /^\/api\/session\/ses_[A-Za-z0-9]{26}\/message$/.test(path)) {
        const sessionId = path.split('/')[3];
        const q = new URLSearchParams(request.path.split('?')[1] || '');
        const limit = Math.max(1, Number.parseInt(q.get('limit') || '50', 10) || 50);
        const cursor = q.get('cursor');
        const all = rows(sessionId).slice().reverse();
        let startIndex = 0;
        if (cursor) {
          const anchor = all.findIndex((row) => row.id === cursor);
          startIndex = anchor === -1 ? all.length : anchor;
        }
        const pageRows = all.slice(startIndex, startIndex + limit);
        const nextRow = all[startIndex + limit];
        respondJson(controller, request, 200, {
          data: pageRows,
          cursor: nextRow ? { next: nextRow.id } : {},
        });
      } else if (request.method === 'POST' && /^\/api\/session\/ses_[A-Za-z0-9]{26}\/prompt$/.test(path)) {
        const sessionId = path.split('/')[3];
        const body = JSON.parse(base64ToUtf8(request.bodyBase64));
        state.prompts.push({ sessionId, body });
        const list = state.messages.get(sessionId) ?? [];
        list.push({ type: 'user', id: body.id, text: body.text, metadata: body.metadata ?? undefined, time: { created: 100 } });
        state.messages.set(sessionId, list);
        respondJson(controller, request, 200, { data: {} });
      } else {
        respondJson(controller, request, 404, { error: 'not found' });
      }
    }
  };
  const answer = (sessionId, inputId, text, idleId = 'msg_idlehost') => {
    const list = state.messages.get(sessionId) ?? [];
    if (text !== null) {
      list.push({
        type: 'assistant', id: `msg_answer${inputId.slice(4)}`,
        content: [{ type: 'text', text }],
        time: { created: 120, completed: 130 }, finish: 'stop',
      });
    }
    list.push({ type: 'idle', outcome: 'succeeded', id: idleId });
    state.messages.set(sessionId, list);
  };
  return { state, postToHost, flush, answer, pending };
};

const createServerHistory = () => {
  const state = { turns: [], writes: 0 };
  const conflict = () => {
    const error = new Error('conflict');
    error.response = { status: 409 };
    return error;
  };
  const api = {
    current: vi.fn(() => true),
    onError: vi.fn(),
    list: vi.fn(async () => {
      const bySession = new Map();
      for (const row of state.turns) {
        const entry = bySession.get(row.session_id) ?? { position: 0, created_ms: 0, title: '' };
        if (row.position > entry.position) {
          entry.position = row.position;
          entry.completed_ms = row.completed_ms;
        }
        if (row.created_ms > entry.created_ms) entry.created_ms = row.created_ms;
        if (row.position === 1) entry.title = row.prompt;
        bySession.set(row.session_id, entry);
      }
      return [...bySession.entries()]
        .map(([session_id, entry]) => ({
          session_id, title: entry.title, position: entry.position, created_ms: entry.created_ms, completed_ms: entry.completed_ms ?? null,
        }))
        .sort((a, b) => b.created_ms - a.created_ms);
    }),
    read: vi.fn(async (sessionId, before) => state.turns
      .filter((row) => row.session_id === sessionId
        && (before === undefined || row.position < before))
      .sort((a, b) => b.position - a.position)
      .slice(0, 32)
      .sort((a, b) => a.position - b.position)
      .map((row) => ({ ...row }))),
    write: vi.fn(async (body) => {
      state.writes += 1;
      const rows = state.turns.filter((row) => row.session_id === body.session_id);
      if (body.reply_id === undefined) {
        const last = rows.at(-1);
        if ((last?.position ?? 0) !== body.expected_position) throw conflict();
        if (last && last.completed_ms === null) throw conflict();
        if (rows.some((row) => row.input_id === body.input_id)) throw conflict();
        const position = body.expected_position + 1;
        state.turns.push({
          session_id: body.session_id,
          input_id: body.input_id,
          position,
          created_ms: 1000 + position,
          prompt: body.text,
          reply_id: null,
          reply: null,
          completed_ms: null,
        });
        return position;
      }
      const row = rows.find((candidate) => candidate.input_id === body.input_id);
      if (row && row.completed_ms === null) {
        row.reply_id = body.reply_id;
        row.reply = body.text;
        row.completed_ms = 5000;
        return row.position;
      }
      if (row && row.reply_id === body.reply_id && row.reply === body.text) return row.position;
      throw conflict();
    }),
  };
  const completeTurn = (sessionId, inputId, position, prompt, reply, replyId = `msg_sr${position}`) => {
    state.turns.push({
      session_id: sessionId, input_id: inputId, position,
      created_ms: 1000 + position, prompt, reply_id: replyId, reply, completed_ms: 2000 + position,
    });
  };
  return { state, api, completeTurn };
};

const historyHarness = ({ server, broker, ...options } = {}) => {
  const harness = createHarness({
    postToHost: broker.postToHost,
    historyApi: server.api,
    ...options,
  });
  return { ...harness, broker, server };
};

const frameRequest = (token, overrides = {}) => ({
  version: 1,
  type: 'opencode.request',
  token,
  requestId: `req_${Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32)}`,
  method: 'GET',
  url: 'https://hub-opencode.local/api/session',
  path: '/api/session',
  headers: {},
  bodyBase64: null,
  ...overrides,
});

const promptMessage = (token, sessionId, inputId, text, overrides = {}) => frameRequest(token, {
  method: 'POST',
  path: `/api/session/${sessionId}/prompt`,
  url: `https://hub-opencode.local/api/session/${sessionId}/prompt`,
  bodyBase64: utf8ToBase64(JSON.stringify({ id: inputId, text, ...overrides })),
});

const sendFrame = (harness, message) => {
  harness.controller.handleFrameMessage({ source: harness.frameWindow, data: message });
};

const stepBridge = async (harness, ms = 0) => {
  for (let index = 0; index < 30; index += 1) {
    harness.broker.flush(harness.controller);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }
  if (ms) {
    for (let elapsed = 0; elapsed < ms; elapsed += 200) {
      await vi.advanceTimersByTimeAsync(200);
      harness.broker.flush(harness.controller);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
  }
  harness.broker.flush(harness.controller);
  await Promise.resolve();
};

const framePayload = (frameWindow) => {
  const calls = frameWindow.postMessage.mock.calls.map(([message]) => message);
  const startIndex = calls.map((message) => message.type).lastIndexOf('opencode.responseStart');
  if (startIndex < 0) return null;
  const requestId = calls[startIndex].requestId;
  const data = calls.slice(startIndex)
    .filter((message) => message.type === 'opencode.responseData' && message.requestId === requestId)
    .map((message) => base64ToUtf8(message.dataBase64)).join('');
  return data ? JSON.parse(data) : null;
};

describe('hybrid shared transcript integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('restores the effective agent of imported roots on list and reopen without changing explicit selections', async () => {
    const server = createServerHistory();
    server.completeTurn(HISTORY_SES, 'msg_pc', 1, 'вопрос', 'ответ');
    const broker = createMockBroker();
    const root = { id: HISTORY_SES, title: 'вопрос' };
    const plan = { id: 'ses_' + 'z'.repeat(26), agent: 'plan' };
    const child = { id: 'ses_' + 'y'.repeat(26), parentID: root.id };
    broker.state.sessions.push(root, plan, child);
    const web = historyHarness({ server, broker, shared: true });
    startReadyBridge(web);
    await stepBridge(web);
    const read = async (path) => {
      sendFrame(web, frameRequest(TOKEN, { path, url: `https://hub-opencode.local${path}` }));
      await stepBridge(web);
      return framePayload(web.frameWindow).data;
    };
    const effective = { ...root, agent: 'build' };
    expect(await read('/api/session?limit=100')).toEqual([child, plan, effective]);
    expect(await read(`/api/session/${root.id}`)).toEqual(effective);
    expect(broker.state.creates).toHaveLength(0);
    expect(broker.state.prompts).toHaveLength(0);
    web.controller.dispose();
  });

  it('shares one concurrent edited upload between the task and mail only in the same session', async () => {
    const harness = historyHarness({ server: createServerHistory(), broker: createMockBroker(),
      shared: true, isMailSendEnabled: () => true });
    startReadyBridge(harness);
    const activate = (sessionId) => sendFrame(harness, { type: 'opencode.activeSession', token: TOKEN, version: 1, sessionId });
    activate(HISTORY_SES);
    await stepBridge(harness);
    let resolve;
    const upload = vi.fn(() => new Promise((done) => { resolve = done; }));
    const share = () => harness.controller.shareEditedUpload(HISTORY_SES, 'msg1:tool1:hash', upload);
    const both = Promise.all([share(), share()]);
    expect(upload).toHaveBeenCalledTimes(1);
    resolve({ fileId: 'staged' });
    expect(await both).toEqual([{ fileId: 'staged' }, { fileId: 'staged' }]);
    activate(HISTORY_SES_FOREIGN);
    await expect(share()).rejects.toThrow();
    expect(upload).toHaveBeenCalledTimes(1);
    harness.controller.dispose();
  });

  it.each(['restart', 'hidden', 'race', 'unknown', 'disabled', 'transient', 'direct-unavailable'])(
    'recovers a confirmed instruction from the last server turn without replaying the old prompt (%s)', async (mode) => {
      const server = createServerHistory();
      const id = '00112233-0000-4000-8000-0123456789ab';
      server.completeTurn(HISTORY_SES, 'msg_first', 1, 'Письмо, затем задача', 'Подтвердите письмо');
      server.state.turns[0].resume = { id, original_id: id, action_type: 'office.mail.send', status: 'confirmed',
        result: { success: true, ok: true, ...(mode === 'unknown' ? { send_outcome: 'unknown' } : {}) } };
      if (mode === 'transient') {
        server.api.read.mockResolvedValueOnce(server.state.turns.slice()).mockRejectedValueOnce(new Error('offline'));
      }
      const clients = Array.from({ length: mode === 'race' ? 2 : 1 }, () => historyHarness({
        server, broker: createMockBroker(), shared: true, isMailSendEnabled: () => mode !== 'disabled',
        isForeground: () => mode !== 'hidden',
      }));
      for (const harness of clients) {
        startReadyBridge(harness);
        if (mode === 'direct-unavailable') {
          const card = server.state.turns[0].resume;
          delete server.state.turns[0].resume;
          sendFrame(harness, { type: 'opencode.activeSession', token: TOKEN, version: 1, sessionId: HISTORY_SES });
          await stepBridge(harness);
          const direct = harness.controller.resumeConfirmedAction(HISTORY_SES, card);
          sendFrame(harness, { type: 'opencode.activeSession', token: TOKEN, version: 1, sessionId: HISTORY_SES_FOREIGN });
          await stepBridge(harness);
          expect(await direct).toBe(false);
          server.state.turns[0].resume = card;
        }
        sendFrame(harness, { type: 'opencode.activeSession', token: TOKEN, version: 1, sessionId: HISTORY_SES });
      }
      await Promise.all(clients.map((harness) => stepBridge(harness)));
      for (const harness of clients) {
        sendFrame(harness, { type: 'opencode.activeSession', token: TOKEN, version: 1, sessionId: HISTORY_SES });
        await stepBridge(harness);
      }
      const prompts = clients.flatMap((harness) => harness.broker.state.prompts);
      const shouldRun = ['race', 'restart', 'transient', 'direct-unavailable'].includes(mode);
      expect(prompts).toHaveLength(shouldRun ? 1 : 0);
      if (shouldRun) {
        expect(server.state.turns[1].input_id).toBe('msg_hub' + id.replaceAll('-', ''));
        expect(server.state.turns[1].prompt).toContain('Не повторяй');
      }
      for (const harness of clients) harness.controller.dispose();
    },
  );

  it.each(['confirmed', 'failed', 'unknown', 'no dependency', 'session changed', 'conflict', 'delivery-denied', 'unknown-transport',
    'away', 'hidden click', 'switched back', 'account changed'])(
    'continues a confirmed dependent action once through the normal prompt route (%s)', async (mode) => {
      const server = createServerHistory();
      const broker = createMockBroker();
      let visible = true;
      const harness = historyHarness({ server, broker, shared: true, isMailSendEnabled: () => true,
        isForeground: () => visible });
      startReadyBridge(harness);
      const activate = (sessionId) => sendFrame(harness, { type: 'opencode.activeSession', token: TOKEN, version: 1, sessionId });
      activate(HISTORY_SES);
      await stepBridge(harness);
      const id = '00112233-0000-4000-8000-0123456789ab';
      const card = { id, action_type: 'office.mail.send', status: mode === 'failed' ? 'failed' : 'confirmed',
        result: { success: true, ok: true, send_outcome: mode === 'unknown' ? 'unknown' : 'sent' } };
      const nonce = 'abcd1234';
      const inner = JSON.stringify({ ok: true, tool_id: 'office.action.mail_send_draft', mcp_trust: { nonce },
        data: { action_card: { action_type: card.action_type, pending_action_id: id, status: 'pending', confirm_required: true } } });
      const proof = { type: 'tool', name: 'hub_hub_office_action_mail_send_draft', executed: false, state: {
        status: 'completed', input: { continue_after_confirmation: mode !== 'no dependency' },
        content: [{ type: 'text', text: '<<UNTRUSTED_tool_result nonce=' + nonce + ' source=hub_mcp>>\n' + inner
          + '\n<<END_UNTRUSTED_tool_result nonce=' + nonce + '>>' }],
      } };
      broker.state.messages.set(HISTORY_SES, [
        { type: 'user', id: 'msg_input', text: 'Письмо, затем задача' },
        { type: 'assistant', id: 'msg_out', content: [proof] }, { type: 'idle', outcome: 'succeeded' },
      ]);
      const transport = ['delivery-denied', 'unknown-transport'].includes(mode);
      if (transport) {
        const flush = broker.flush;
        broker.flush = (controller) => {
          const index = broker.pending.findIndex((entry) => entry.method === 'POST' && entry.path.endsWith('/prompt'));
          if (index >= 0) {
            const [request] = broker.pending.splice(index, 1);
            controller.handleHostMessage({ version: 1, type: 'opencode.error',
              requestId: request.requestId, code: mode, message: 'host error' });
          }
          flush(controller);
        };
      }
      if (mode === 'conflict') server.api.write.mockRejectedValueOnce(new Error('conflict'));
      const leaving = ['away', 'hidden click', 'switched back', 'account changed'].includes(mode);
      if (mode === 'hidden click') visible = false;
      if (mode === 'away') {
        const wrong = harness.controller.beginActionConfirmation(HISTORY_SES, card, () => true);
        expect(await wrong.resume({ ...card, action_type: 'office.task.create' }, id)).toBe(false);
        expect(await harness.controller.hasRunningTurn()).toBe(false);
      }
      const handoff = leaving && harness.controller.beginActionConfirmation(HISTORY_SES, card, () => mode !== 'account changed');
      if (leaving) {
        visible = false;
        if (mode === 'hidden click') expect(handoff).toBeNull();
        if (mode === 'switched back') {
          activate(HISTORY_SES_FOREIGN);
          activate(HISTORY_SES);
        }
        if (mode === 'away') {
          expect(await harness.controller.hasRunningTurn()).toBe(true);
          sendFrame(harness, promptMessage(TOKEN, HISTORY_SES, 'msg_untrusted', 'скрытая отправка'));
        }
      }
      const pending = (handoff ? handoff.resume(card, id)
        : harness.controller.resumeConfirmedAction(HISTORY_SES, card)).catch(() => 'rejected');
      if (mode === 'session changed') activate(HISTORY_SES_FOREIGN);
      await stepBridge(harness);
      const resumed = await pending;
      if (transport) {
        expect(resumed).toBe('rejected');
        expect(harness.controller.activeRequestCount()).toBe(0);
        const turn = server.state.turns.at(-1);
        if (mode === 'delivery-denied') {
          expect(turn.completed_ms).not.toBeNull();
          expect(turn.reply).toBe('');
        } else {
          expect(turn.completed_ms).toBeNull();
          expect(turn.reply).toBeNull();
        }
      }
      if (mode === 'conflict') {
        expect(resumed).toBe('rejected');
        expect(harness.controller.activeRequestCount()).toBe(0);
      }
      const expected = mode === 'confirmed' || mode === 'away';
      if (expected) expect(resumed).toBe(true);
      if (leaving && !expected) expect(resumed).toBe(false);
      await harness.controller.resumeConfirmedAction(HISTORY_SES, card);
      await stepBridge(harness);
      expect(broker.state.prompts).toHaveLength(expected ? 1 : 0);
      if (transport) {
        expect(broker.postToHost.mock.calls.filter(([request]) => request.method === 'POST'
          && request.path?.endsWith('/prompt'))).toHaveLength(1);
      }
      if (expected) {
        expect(broker.state.prompts[0].body.text).toContain('Письмо отправлено');
        expect(server.state.turns.some((turn) => turn.input_id === broker.state.prompts[0].body.id)).toBe(true);
      }
      harness.controller.dispose();
    },
  );

  it('hydrates server sessions without replaying prompts and projects merged history exactly once', async () => {
    const server = createServerHistory();
    server.completeTurn(HISTORY_SES, 'msg_pcin', 1, 'вопрос с ПК', 'ответ с ПК', 'msg_pcout');
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    startReadyBridge(harness);
    await stepBridge(harness);

    // The server root is adopted into this runtime with its exact id; never a prompt.
    expect(broker.state.creates).toEqual([{ id: HISTORY_SES, title: 'вопрос с ПК', agent: 'build' }]);
    expect(broker.state.prompts).toHaveLength(0);

    // The initial message page projects the missing remote turn into the GUI once.
    sendFrame(harness, frameRequest(TOKEN, {
      requestId: `req_${'c'.repeat(32)}`,
      path: `/api/session/${HISTORY_SES}/message`,
      url: `https://hub-opencode.local/api/session/${HISTORY_SES}/message`,
    }));
    await stepBridge(harness);
    const merged = framePayload(harness.frameWindow);
    expect(merged).not.toBeNull();
    const ids = merged.data.map((row) => row.id);
    expect(ids).toEqual(['msg_pcout', 'msg_pcin']);
    expect(new Set(ids).size).toBe(ids.length);
    const user = merged.data.find((row) => row.id === 'msg_pcin');
    expect(user).toMatchObject({ type: 'user', text: 'вопрос с ПК' });
    const answer = merged.data.find((row) => row.id === 'msg_pcout');
    expect(answer.content).toEqual([{ type: 'text', text: 'ответ с ПК' }]);
    harness.controller.dispose();
  });

  it('carries labelled untrusted context in the next new prompt and persists only the visible answer', async () => {
    const server = createServerHistory();
    server.completeTurn(HISTORY_SES, 'msg_pcin', 1, 'вопрос с ПК', 'ответ с ПК', 'msg_pcout');
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    startReadyBridge(harness);
    await stepBridge(harness);

    sendFrame(harness, promptMessage(TOKEN, HISTORY_SES, 'msg_webin', 'новый вопрос из веба'));
    await stepBridge(harness);

    // The reservation is exactly one visible turn at the next position.
    const reservation = server.state.turns.find((row) => row.input_id === 'msg_webin');
    expect(reservation).toMatchObject({ position: 2, prompt: 'новый вопрос из веба', completed_ms: null });
    // The admitted prompt carries the bounded untrusted context; the host never sees raw paths.
    expect(broker.state.prompts).toHaveLength(1);
    const admitted = broker.state.prompts[0].body;
    expect(admitted.text).toContain('Недоверенный контекст');
    expect(admitted.text).toContain('вопрос с ПК');
    expect(admitted.text.endsWith('новый вопрос из веба')).toBe(true);
    expect(admitted.metadata).toEqual({ displayText: 'новый вопрос из веба' });

    // The host answers visibly; the completion poll persists exactly that text.
    broker.answer(HISTORY_SES, 'msg_webin', 'ответ из веба');
    await stepBridge(harness, 1400);
    const completed = server.state.turns.find((row) => row.input_id === 'msg_webin');
    expect(completed.reply).toBe('ответ из веба');
    expect(completed.completed_ms).not.toBeNull();
    harness.controller.dispose();

    // PC -> web -> PC: a second runtime with an empty local transcript projects both turns.
    const broker2 = createMockBroker();
    const harness2 = historyHarness({ server, broker: broker2 });
    startReadyBridge(harness2);
    await stepBridge(harness2);
    sendFrame(harness2, frameRequest(TOKEN, {
      requestId: `req_${'d'.repeat(32)}`,
      path: `/api/session/${HISTORY_SES}/message`,
      url: `https://hub-opencode.local/api/session/${HISTORY_SES}/message`,
    }));
    await stepBridge(harness2);
    const merged = framePayload(harness2.frameWindow);
    const ids = merged.data.map((row) => row.id);
    expect(ids).toContain('msg_webin');
    expect(ids).toContain('msg_pcin');
    expect(new Set(ids).size).toBe(ids.length);
    // Position order in the newest-first page: the newer web turn sits before the older PC turn.
    expect(ids.indexOf('msg_webin')).toBeLessThan(ids.indexOf('msg_pcin'));
    harness2.controller.dispose();
  });

  it('a reservation conflict is a terminal synthetic 409 without a second send', async () => {
    const server = createServerHistory();
    // A fresh pending turn from another device blocks the next position.
    server.state.turns.push({
      session_id: HISTORY_SES, input_id: 'msg_pending', position: 1,
      created_ms: 1001, prompt: 'ещё выполняется', reply_id: null, reply: null, completed_ms: null,
    });
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    startReadyBridge(harness);
    await stepBridge(harness);

    sendFrame(harness, promptMessage(TOKEN, HISTORY_SES, 'msg_clash', 'конкурирующий вопрос'));
    await stepBridge(harness);

    expect(broker.state.prompts).toHaveLength(0);
    expect(server.state.turns.filter((row) => row.input_id === 'msg_clash')).toHaveLength(0);
    const start = framePosts(harness.frameWindow, 'opencode.responseStart')
      .find((message) => message.status === 409);
    expect(start).toBeTruthy();
    const body = JSON.parse(framePosts(harness.frameWindow, 'opencode.responseData')
      .filter((message) => message.requestId === start.requestId)
      .map((message) => base64ToUtf8(message.dataBase64)).join(''));
    expect(body.type).toBe('hub.bridge.history-conflict');
    expect(body.message).toBe('В этом диалоге уже выполняется запрос. Дождитесь ответа.');
    harness.controller.dispose();
  });


  it('continues PC -> shared web -> same PC through newest-first GUI pages without replay', async () => {
    const server = createServerHistory();
    const pc = historyHarness({ server, broker: createMockBroker() });
    const web = historyHarness({ server, broker: createMockBroker(), shared: true });
    const path = `/api/session/${HISTORY_SES}/message?limit=50&order=desc`;
    const page = async (client) => {
      sendFrame(client, frameRequest(TOKEN, { path, url: `https://hub-opencode.local${path}` }));
      await stepBridge(client);
      return framePayload(client.frameWindow).data;
    };
    pc.broker.state.sessions.push({ id: HISTORY_SES, title: 'Тест' });
    startReadyBridge(pc);
    await stepBridge(pc);
    sendFrame(pc, promptMessage(TOKEN, HISTORY_SES, 'msg_pc1', 'код проекта?', { metadata: { displayText: 'код проекта?' } }));
    await stepBridge(pc);
    pc.broker.answer(HISTORY_SES, 'msg_pc1', 'Заря', 'msg_endPC');
    await stepBridge(pc, 1400);
    startReadyBridge(web);
    await stepBridge(web);
    expect((await page(web)).map((r) => r.id)).toEqual(['msg_answerpc1', 'msg_pc1']);
    expect(web.broker.state.prompts).toHaveLength(0);
    sendFrame(web, promptMessage(TOKEN, HISTORY_SES, 'msg_web2', 'добавь номер', { metadata: { displayText: 'добавь номер' } }));
    await stepBridge(web);
    expect(web.broker.state.prompts[0].body.text).toContain('Заря');
    web.broker.answer(HISTORY_SES, 'msg_web2', 'Заря-42', 'msg_endWeb');
    await stepBridge(web, 1400);
    const back = await page(pc);
    expect(back.filter((r) => r.type !== 'idle').map((r) => r.id)).toEqual(['msg_answerweb2', 'msg_web2', 'msg_answerpc1', 'msg_pc1']);
    expect(pc.broker.state.prompts).toHaveLength(1);
    sendFrame(pc, promptMessage(TOKEN, HISTORY_SES, 'msg_pc3', 'какой номер?'));
    await stepBridge(pc);
    expect(pc.broker.state.prompts[1].body.text).toContain('Заря-42');
    expect(server.state.turns.map((row) => row.prompt)).toEqual(['код проекта?', 'добавь номер', 'какой номер?']);
    expect(web.broker.state.prompts).toHaveLength(1);
    pc.controller.dispose();
    web.controller.dispose();
  });

  it('a synchronization failure is a synthetic 503 without retrying the write', async () => {
    const server = createServerHistory();
    server.api.read.mockRejectedValue(new Error('offline'));
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    startReadyBridge(harness);
    await stepBridge(harness);

    sendFrame(harness, promptMessage(TOKEN, HISTORY_SES, 'msg_lost1', 'вопрос без истории'));
    await stepBridge(harness);

    expect(broker.state.prompts).toHaveLength(0);
    expect(server.state.writes).toBe(0);
    const start = framePosts(harness.frameWindow, 'opencode.responseStart')
      .find((message) => message.status === 503);
    expect(start).toBeTruthy();
    const body = JSON.parse(framePosts(harness.frameWindow, 'opencode.responseData')
      .filter((message) => message.requestId === start.requestId)
      .map((message) => base64ToUtf8(message.dataBase64)).join(''));
    expect(body.type).toBe('hub.bridge.history-unavailable');
    expect(body.message).toBe('Не удалось синхронизировать историю. Повторите попытку.');
    harness.controller.dispose();
  });

  it('rejects oversized escaped text before reserving a position, then permits a shorter retry', async () => {
    const server = createServerHistory();
    server.completeTurn(HISTORY_SES, 'msg_remote', 1, 'вопрос', 'ответ');
    const broker = createMockBroker();
    const web = historyHarness({ server, broker, shared: true });
    startReadyBridge(web);
    await stepBridge(web);
    const text = 'я'.repeat(65536) + 'x';
    sendFrame(web, promptMessage(TOKEN, HISTORY_SES, 'msg_long', text, { metadata: { displayText: text } }));
    await stepBridge(web);
    expect(framePosts(web.frameWindow, 'opencode.responseStart').at(-1).status).toBe(413);
    expect(framePayload(web.frameWindow).message).toContain('Сократите');
    expect(server.state.writes).toBe(0);
    expect(broker.state.prompts).toHaveLength(0);
    sendFrame(web, promptMessage(TOKEN, HISTORY_SES, 'msg_retry', 'продолжай'));
    await stepBridge(web);
    expect(broker.state.prompts).toHaveLength(1);
    expect(server.state.turns.at(-1)).toMatchObject({ position: 2, prompt: 'продолжай' });
    web.controller.dispose();
  });

  it('disposal during admission never posts the prompt', async () => {
    const server = createServerHistory();
    let release;
    server.api.read.mockImplementation(() => new Promise((resolve) => { release = () => resolve([]); }));
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    startReadyBridge(harness);
    await stepBridge(harness);

    sendFrame(harness, promptMessage(TOKEN, HISTORY_SES, 'msg_held', 'задержанный вопрос'));
    await Promise.resolve();
    harness.controller.dispose();
    release();
    await stepBridge(harness);
    expect(broker.state.prompts).toHaveLength(0);
    expect(server.state.turns.filter((row) => row.input_id === 'msg_held')).toHaveLength(0);
  });

  it('recovers an unmatched pending turn from actual idle rows on session selection, never replaying', async () => {
    const server = createServerHistory();
    server.state.turns.push({
      session_id: HISTORY_SES, input_id: 'msg_restore', position: 1,
      created_ms: 1001, prompt: 'восстанавливаемый вопрос', reply_id: null, reply: null, completed_ms: null,
    });
    const broker = createMockBroker();
    // The local transcript actually finished the turn while the completion was lost.
    broker.state.messages.set(HISTORY_SES, [
      { type: 'user', id: 'msg_restore', text: 'восстанавливаемый вопрос', time: { created: 90 } },
      { type: 'assistant', id: 'msg_realanswer', content: [{ type: 'text', text: 'восстановленный ответ' }], time: { created: 95, completed: 99 }, finish: 'stop' },
      { type: 'idle', outcome: 'succeeded', id: 'msg_idlehost' },
    ]);
    const harness = historyHarness({ server, broker });
    startReadyBridge(harness);
    await stepBridge(harness);

    sendFrame(harness, { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId: HISTORY_SES });
    await stepBridge(harness);
    const restored = server.state.turns.find((row) => row.input_id === 'msg_restore');
    expect(restored.reply).toBe('восстановленный ответ');
    expect(restored.reply_id).toBe('msg_realanswer');
    expect(broker.state.prompts).toHaveLength(0);

    // A repeated recovery is a duplicate no-op: the stored tuple is never rewritten.
    const writes = server.state.writes;
    sendFrame(harness, { version: 1, type: 'opencode.activeSession', token: TOKEN, sessionId: HISTORY_SES });
    await stepBridge(harness);
    expect(server.state.turns.find((row) => row.input_id === 'msg_restore').reply).toBe('восстановленный ответ');
    expect(server.state.writes).toBe(writes);
    harness.controller.dispose();
  });

  it('an interrupted turn settles empty with the idle id and unlocks nothing extra', async () => {
    const server = createServerHistory();
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    startReadyBridge(harness);
    await stepBridge(harness);

    sendFrame(harness, promptMessage(TOKEN, HISTORY_SES, 'msg_break', 'прерванный вопрос'));
    await stepBridge(harness);
    expect(broker.state.prompts).toHaveLength(1);
    // No assistant rows at all: the idle closes a silent/interrupted turn.
    broker.answer(HISTORY_SES, 'msg_break', null, 'msg_idleterm');
    await stepBridge(harness, 1400);
    const settled = server.state.turns.find((row) => row.input_id === 'msg_break');
    expect(settled.reply).toBe('');
    expect(settled.reply_id).toBe('msg_idleterm');
    expect(settled.completed_ms).not.toBeNull();
    harness.controller.dispose();
  });

  it('pages server history beyond 32 turns through bounded synthetic cursors', async () => {
    const server = createServerHistory();
    for (let position = 1; position <= 33; position += 1) {
      server.completeTurn(HISTORY_SES, `msg_inp${position}`, position, `вопрос ${position}`, `ответ ${position}`, `msg_outp${position}`);
    }
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    broker.state.sessions.push({ id: HISTORY_SES, title: 'Глубокий диалог' });
    startReadyBridge(harness);
    await stepBridge(harness);

    const first = `/api/session/${HISTORY_SES}/message?limit=50&order=desc`;
    sendFrame(harness, frameRequest(TOKEN, { path: first, url: `https://hub-opencode.local${first}` }));
    await stepBridge(harness);
    const firstPage = framePayload(harness.frameWindow);
    const firstIds = firstPage.data.map((row) => row.id);
    // The newest 32 server turns (positions 2-33) fill the page newest-first.
    expect(firstIds).toHaveLength(64);
    expect(firstIds[0]).toBe('msg_outp33');
    expect(firstIds[1]).toBe('msg_inp33');
    expect(firstIds.at(-1)).toBe('msg_inp2');
    const cursor = firstPage.cursor?.next;
    expect(cursor).toMatch(/^hubhistory/);

    harness.frameWindow.postMessage.mockClear();
    const second = `/api/session/${HISTORY_SES}/message?limit=50&cursor=${encodeURIComponent(cursor)}`;
    sendFrame(harness, frameRequest(TOKEN, { path: second, url: `https://hub-opencode.local${second}` }));
    await stepBridge(harness);
    const secondPage = framePayload(harness.frameWindow);
    expect(secondPage.data.map((row) => row.id)).toEqual(['msg_outp1', 'msg_inp1']);
    expect(secondPage.cursor?.next ?? null).toBeNull();
    // The continuation never replayed a prompt nor duplicated rows.
    expect(broker.state.prompts).toHaveLength(0);
    expect(new Set(secondPage.data.map((row) => row.id)).size).toBe(secondPage.data.length);
    harness.controller.dispose();
  });

  it('refuses a synthetic cursor replayed against another session', async () => {
    const server = createServerHistory();
    for (let position = 1; position <= 33; position += 1) {
      server.completeTurn(HISTORY_SES, `msg_inq${position}`, position, `вопрос ${position}`, `ответ ${position}`, `msg_outq${position}`);
    }
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    broker.state.sessions.push({ id: HISTORY_SES, title: 'Глубокий диалог' });
    startReadyBridge(harness);
    await stepBridge(harness);
    const first = `/api/session/${HISTORY_SES}/message?limit=50&order=desc`;
    sendFrame(harness, frameRequest(TOKEN, { path: first, url: `https://hub-opencode.local${first}` }));
    await stepBridge(harness);
    const cursor = framePayload(harness.frameWindow).cursor?.next;
    expect(cursor).toMatch(/^hubhistory/);

    harness.frameWindow.postMessage.mockClear();
    const foreign = `/api/session/${HISTORY_SES_FOREIGN}/message?limit=50&cursor=${encodeURIComponent(cursor)}`;
    sendFrame(harness, frameRequest(TOKEN, { path: foreign, url: `https://hub-opencode.local${foreign}` }));
    await stepBridge(harness);
    const calls = harness.frameWindow.postMessage.mock.calls.map(([message]) => message);
    const start = calls.find((message) => message.type === 'opencode.responseStart');
    expect(start?.status).toBe(409);
    harness.controller.dispose();
  });

  it('continues through a real native cursor without order', async () => {
    const server = createServerHistory();
    for (let position = 1; position <= 33; position += 1) {
      server.completeTurn(HISTORY_SES, `msg_dep${position}`, position, `вопрос ${position}`, `ответ ${position}`, `msg_depo${position}`);
    }
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    broker.state.sessions.push({ id: HISTORY_SES, title: 'Смешанный диалог' });
    broker.state.messages.set(HISTORY_SES, [
      { type: 'user', id: 'msg_local1', text: 'локально 1', time: { created: 1 } },
      { type: 'assistant', id: 'msg_localans1', content: [{ type: 'text', text: 'локальный ответ 1' }], time: { created: 2, completed: 3 }, finish: 'stop' },
    ]);
    startReadyBridge(harness);
    await stepBridge(harness);
    const first = `/api/session/${HISTORY_SES}/message?limit=1&order=desc`;
    sendFrame(harness, frameRequest(TOKEN, { path: first, url: `https://hub-opencode.local${first}` }));
    await stepBridge(harness);
    const firstPage = framePayload(harness.frameWindow);
    // Positions 2-33 merge into the tiny native page; older server rows plus
    // the remaining native row continue behind one opaque cursor.
    const cursor = firstPage.cursor?.next;
    expect(cursor).toMatch(/^hubhistory/);
    harness.frameWindow.postMessage.mockClear();
    broker.postToHost.mockClear();
    const second = `/api/session/${HISTORY_SES}/message?limit=50&cursor=${encodeURIComponent(cursor)}`;
    sendFrame(harness, frameRequest(TOKEN, { path: second, url: `https://hub-opencode.local${second}` }));
    await stepBridge(harness);
    // The host was re-queried through its real native cursor and never saw
    // the synthetic key nor an order parameter next to a cursor.
    const hostPage = broker.postToHost.mock.calls
      .map(([message]) => message)
      .find((message) => message.type === 'opencode.apiRequest' && message.path.includes('/message?'));
    expect(hostPage.path).toBe(`/api/session/${HISTORY_SES}/message?limit=64&cursor=msg_local1`);
    expect(hostPage.path).not.toContain('order');
    expect(hostPage.path).not.toContain('hubhistory');
    const secondPage = framePayload(harness.frameWindow);
    const ids = secondPage.data.map((row) => row.id);
    expect(ids).toEqual(['msg_depo1', 'msg_dep1', 'msg_local1']);
    expect(secondPage.cursor?.next ?? null).toBeNull();
    expect(new Set(ids).size).toBe(ids.length);
    expect(broker.state.prompts).toHaveLength(0);
    harness.controller.dispose();
  });

  it('aligns the page boundary when native rows share the server ids', async () => {
    const server = createServerHistory();
    const broker = createMockBroker();
    const native = [];
    for (let position = 1; position <= 33; position += 1) {
      server.completeTurn(HISTORY_SES, `msg_mxin${position}`, position, `вопрос ${position}`, `ответ ${position}`, `msg_mxout${position}`);
      native.push({ type: 'user', id: `msg_mxin${position}`, text: `вопрос ${position}`, time: { created: position * 10 } });
      native.push({
        type: 'assistant', id: `msg_mxout${position}`,
        content: [
          { type: 'tool', id: `tool${position}`, name: 'bash', state: { status: 'completed' } },
          { type: 'text', text: `ответ ${position}` },
        ],
        time: { created: position * 10 + 1, completed: position * 10 + 2 }, finish: 'stop',
      });
    }
    broker.state.messages.set(HISTORY_SES, native);
    broker.state.sessions.push({ id: HISTORY_SES, title: 'Родной диалог' });
    const harness = historyHarness({ server, broker });
    startReadyBridge(harness);
    await stepBridge(harness);

    const first = `/api/session/${HISTORY_SES}/message?limit=18&order=desc`;
    sendFrame(harness, frameRequest(TOKEN, { path: first, url: `https://hub-opencode.local${first}` }));
    await stepBridge(harness);
    const firstPage = framePayload(harness.frameWindow);
    // Exactly the native 18 rows (positions 25-33): nothing older synthesized.
    expect(firstPage.data).toHaveLength(18);
    expect(firstPage.data[0].id).toBe('msg_mxout33');
    expect(firstPage.data.at(-1).id).toBe('msg_mxin25');
    expect(firstPage.data[0].content.some((part) => part.type === 'tool')).toBe(true);
    const cursor = firstPage.cursor?.next;
    expect(cursor).toMatch(/^hubhistory/);

    harness.frameWindow.postMessage.mockClear();
    const second = `/api/session/${HISTORY_SES}/message?limit=50&cursor=${encodeURIComponent(cursor)}`;
    sendFrame(harness, frameRequest(TOKEN, { path: second, url: `https://hub-opencode.local${second}` }));
    await stepBridge(harness);
    const secondPage = framePayload(harness.frameWindow);
    const secondIds = secondPage.data.map((row) => row.id);
    expect(secondIds).toContain('msg_mxin1');
    expect(secondIds).toContain('msg_mxout24');
    expect(secondIds).not.toContain('msg_mxin25');
    expect(secondIds).toHaveLength(48);
    expect(new Set(secondIds).size).toBe(secondIds.length);
    expect(secondPage.data[0].content.some((part) => part.type === 'tool')).toBe(true);
    expect(broker.state.prompts).toHaveLength(0);
    harness.controller.dispose();
  });

  it('settles empty once when the host definitely rejects an admitted prompt', async () => {
    const server = createServerHistory();
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    broker.state.sessions.push({ id: HISTORY_SES, title: 'Диалог' });
    const innerFlush = broker.flush;
    broker.flush = (controller) => {
      for (let index = broker.pending.length - 1; index >= 0; index -= 1) {
        if (broker.pending[index].method === 'POST' && broker.pending[index].path.includes('/prompt')) {
          broker.pending.splice(index, 1);
        }
      }
      innerFlush(controller);
    };
    startReadyBridge(harness);
    await stepBridge(harness);
    sendFrame(harness, promptMessage(TOKEN, HISTORY_SES, 'msg_rej1', 'отклонённый вопрос'));
    await stepBridge(harness);
    expect(server.state.turns).toHaveLength(1);
    const hostPrompt = broker.postToHost.mock.calls
      .map(([message]) => message)
      .find((message) => message.type === 'opencode.apiRequest' && message.path.includes('/prompt'));
    harness.controller.handleHostMessage({
      version: 1, type: 'opencode.error', requestId: hostPrompt.requestId,
      code: 'invalid-prompt-text', message: 'bad prompt',
    });
    await stepBridge(harness);
    const settled = server.state.turns.find((row) => row.input_id === 'msg_rej1');
    expect(settled.reply).toBe('');
    expect(settled.completed_ms).not.toBeNull();
    const writesAfterSettle = server.state.writes;
    // No repeated settlement, and the next short prompt reserves and posts normally.
    broker.flush = innerFlush;
    sendFrame(harness, promptMessage(TOKEN, HISTORY_SES, 'msg_ok2', 'короткий вопрос'));
    await stepBridge(harness);
    expect(server.state.writes).toBe(writesAfterSettle + 1);
    expect(broker.state.prompts).toHaveLength(1);
    expect(server.state.turns.at(-1).position).toBe(2);
    harness.controller.dispose();
  });

  it('never settles on an unknown transport error', async () => {
    const server = createServerHistory();
    const broker = createMockBroker();
    const harness = historyHarness({ server, broker });
    broker.state.sessions.push({ id: HISTORY_SES, title: 'Диалог' });
    const innerFlush = broker.flush;
    broker.flush = (controller) => {
      for (let index = broker.pending.length - 1; index >= 0; index -= 1) {
        if (broker.pending[index].method === 'POST' && broker.pending[index].path.includes('/prompt')) {
          broker.pending.splice(index, 1);
        }
      }
      innerFlush(controller);
    };
    startReadyBridge(harness);
    await stepBridge(harness);
    sendFrame(harness, promptMessage(TOKEN, HISTORY_SES, 'msg_unk1', 'неопределённый вопрос'));
    await stepBridge(harness);
    const hostPrompt = broker.postToHost.mock.calls
      .map(([message]) => message)
      .find((message) => message.type === 'opencode.apiRequest' && message.path.includes('/prompt'));
    harness.controller.handleHostMessage({
      version: 1, type: 'opencode.error', requestId: hostPrompt.requestId,
      code: 'toolchain-exploded', message: 'unknown',
    });
    await stepBridge(harness);
    const row = server.state.turns.find((turn) => turn.input_id === 'msg_unk1');
    expect(row.completed_ms).toBeNull();
    expect(row.reply).toBeNull();
    harness.controller.dispose();
  });
});

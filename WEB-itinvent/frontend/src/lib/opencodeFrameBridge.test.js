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

describe('opencode frame bridge mail prompt hold', () => {
  const MAIL_SESSION = `ses_${'m'.repeat(26)}`;
  const MAIL_INPUT = `msg_${'x'.repeat(26)}`;
  const MAIL_PATH = `/api/session/${MAIL_SESSION}/prompt`;
  const MAIL_TEXT = 'Подготовь письмо на ivanov@example.org:\nСообщите о переносе, копия petrov@example.org в теле не влияет.';
  // The candidate unit-test seam is justified here: approval ties authority to an immutable
  // snapshot through message-lifecycle races (abort/retry/timeout) that no browser E2E can reach.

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

  const createMailHarness = (enabled = true) => {
    const onMailPromptChange = vi.fn();
    const harness = createHarness({
      isMailDraftEnabled: () => enabled,
      onMailPromptChange,
    });
    harness.onMailPromptChange = onMailPromptChange;
    startReadyBridge(harness);
    return harness;
  };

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
    const text = 'Заполни бланк «Отпуск»: ФИО: Анна';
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
      ['Заполни заявление на отпуск: ФИО: Мария Орлова', 'отпуск'],
      ['Заполните, пожалуйста, «Заявление на отпуск»\nОтдел: Склад', 'отпуск'],
      ['Прошу заполнить "Авансовый отчёт": сумма 5800', 'авансовый отчёт'],
      ['Заполни корпоративную форму для удалённой работы, ФИО Иван Иванов', 'удалённая работа'],
      ['Заполни бланк на командировку в Казань с 12 мая', 'командировка'],
      ['Заполни служебную записку: тема — отпуск', 'служебная записка'],
      ['Заполни заявление на отгул\nКомментарий: отпуск', 'отгул'],
      ['Заполни бланк «Мария Орлова»\nЦель: отпуск', ''],
      ['Заполни форму: ФИО: Иванов Иван', ''],
      ['Заполни заявление на отпуск или отгул', ''],
    ])('only suggests a catalog term, never the supplied values: %s', (instruction, query) => {
      const { info, requests } = open(stockBody({ text: instruction }));
      expect(info).toMatchObject({ sessionId: MAIL_SESSION, text: instruction, query });
      expect(requests()).toEqual([]);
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
        onMailSourceRequest: vi.fn(), onMailPromptChange: vi.fn(), onMailRequestFailed: vi.fn(),
        ...overrides,
      };
      const harness = createHarness(options);
      startReadyBridge(harness);
      return { ...harness, ...options };
    };

    it('relays the original bytes once and offers only an immutable hint, independent of draft approval', () => {
      const harness = createSourceHarness({ onMailPromptChange: undefined });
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
      expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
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
      expect(harness.onMailPromptChange).not.toHaveBeenCalled();
      expect(harness.onMailRequestFailed).not.toHaveBeenCalled();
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
      expect(harness.onMailRequestFailed).not.toHaveBeenCalled();
    });

    it('keeps ordinary draft approval independent after a failed picker notification', () => {
      const onMailSourceRequest = vi.fn().mockImplementationOnce(() => { throw new Error('unavailable'); });
      const harness = createSourceHarness({ onMailSourceRequest });
      submit(harness, REQUEST_ID, sourceBody);
      submit(harness, SECOND_REQUEST_ID, stockBody({ id: 'msg_next' }));
      expect(onMailSourceRequest).toHaveBeenLastCalledWith(null);
      expect(apiRequests(harness.postToHost)).toHaveLength(1);
      const info = harness.onMailPromptChange.mock.calls[0][0];
      expect(harness.controller.decideMailPrompt(info, true)).toBe(true);
      expect(apiRequests(harness.postToHost).map((m) => [m.requestId, m.mailDraftOnce]))
        .toEqual([[REQUEST_ID, undefined], [SECOND_REQUEST_ID, true]]);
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

  it('starts a fresh, explicitly approved input after a stock question, not a continuation tool call', () => {
    const harness = createMailHarness();
    const flow = questionFlow(harness);
    flow.reply({ q0: 'petrov@example.org' });
    expect(harness.onMailPromptChange).not.toHaveBeenCalled();
    flow.finish();
    const info = harness.onMailPromptChange.mock.calls[0][0];
    expect(info.recipient).toBe('petrov@example.org');
    expect(info.text).toBe('Подготовь письмо на petrov@example.org:\nОтправь мою технику ему');
    const marked = () => apiRequests(harness.postToHost).filter((item) => item.mailDraftOnce);
    expect(marked()).toHaveLength(0);
    expect(harness.controller.decideMailPrompt(info, true)).toBe(true);
    expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
    expect(marked()).toHaveLength(1);
    expect(marked()[0].path).toBe(MAIL_PATH);
    const body = decodeB64Json(marked()[0].bodyBase64);
    expect(body.id).not.toBe(MAIL_INPUT);
    expect(body.text).toBe(info.text);
    flow.finish();
    expect(marked()).toHaveLength(1);
  });

  it.each([
    'Кому: petrov@example.org\nТема: Техника\n\nМонитор',
    'Кому: ivanov@example.org\nКопия: petrov@example.org\nТема: Техника\n\nМонитор',
    'Кому: ivanov@example.org\nТема: Техника\n\n',
    'Кому: ivanov@example.org\nТема: Техника\n\nМонитор\u202e',
  ])('does not offer sending an incomplete or mismatched preview: %s', (text) => {
    const onMailPromptChange = vi.fn();
    const harness = createHarness({ isMailDraftEnabled: () => true, isMailSendEnabled: () => true, onMailPromptChange });
    startReadyBridge(harness);
    const flow = questionFlow(harness);
    flow.reply({ q0: 'ivanov@example.org' });
    flow.preview(text);
    flow.finish();
    expect(onMailPromptChange).not.toHaveBeenCalled();
    expect(apiRequests(harness.postToHost).some((item) => item.mailDraftOnce)).toBe(false);
  });

  it.each([
    ['other form', { id: 'frm_other' }],
    ['other session', { sessionID: `ses_${'z'.repeat(26)}` }],
    ['unlisted mailbox', { answer: { q0: 'other@example.org' } }],
    ['multi-select', { answer: { q0: ['ivanov@example.org'] } }],
    ['extra field', { answer: { q0: 'ivanov@example.org', q1: 'x' } }],
    ['automation', {}, { metadata: { automation: {} } }],
    ['unrelated input', {}, { text: 'Найди почту Иванова' }],
    ['ambiguous addressed header', {}, { text: 'Напиши письмо на i@corp.local и p@corp.local' }],
    ['an email mentioned in the body', {}, { text: 'Отправь письмо ему: укажи ivanov@example.org для справки' }],
    ['interruption', {}, {}, 'session.execution.interrupted'],
    ['dismissal', {}, {}, 'form.cancelled'],
  ])('does not offer a draft for %s', (_, extra, body, terminal) => {
    const harness = createMailHarness();
    const flow = questionFlow(harness, body);
    if (terminal === 'form.cancelled') flow.finish(terminal);
    flow.reply({ q0: 'ivanov@example.org' }, extra);
    if (terminal !== 'form.cancelled') flow.finish(terminal);
    flow.finish();
    expect(harness.onMailPromptChange).not.toHaveBeenCalled();
  });

  it('allows a channel question first and surfaces a failed follow-up only to the portal', () => {
    const onMailRequestFailed = vi.fn();
    const onMailPromptChange = vi.fn();
    const harness = createHarness({ isMailDraftEnabled: () => true, onMailPromptChange, onMailRequestFailed });
    startReadyBridge(harness);
    const flow = questionFlow(harness, {}, true);
    flow.reply({ q0: 'ivanov@example.org' });
    flow.finish();
    const info = onMailPromptChange.mock.calls[0][0];
    expect(harness.controller.decideMailPrompt(info, true)).toBe(true);
    harness.controller.handleHostMessage(hostResponseStart(info.requestId, { status: 403 }));
    expect(onMailRequestFailed).toHaveBeenCalledTimes(1);
    expect(onMailRequestFailed).toHaveBeenCalledWith(undefined, MAIL_SESSION);
    expect(framePosts(harness.frameWindow, 'opencode.responseStart').some((m) => m.requestId === info.requestId)).toBe(false);
  });

  it('does not bind a new input after a lost event stream or an expired question', () => {
    for (const reason of ['lost', 'expired']) {
      const harness = createMailHarness();
      const flow = questionFlow(harness);
      flow.reply({ q0: 'ivanov@example.org' });
      if (reason === 'lost') {
        harness.controller.handleHostMessage({ type: 'opencode.responseEnd', version: 1, requestId: requestId('ee') });
        const next = requestId('bb');
        submit(harness, next, null, {
          method: 'GET', path: '/api/event', url: 'https://hub-opencode.local/api/event', bodyBase64: null,
        });
        harness.controller.handleHostMessage(hostResponseStart(next, { headers: { 'content-type': 'text/event-stream' } }));
        harness.controller.handleHostMessage({
          type: 'opencode.responseData', version: 1, requestId: next,
          dataBase64: utf8b64(`data: {"type":"session.execution.succeeded","data":{"sessionID":"${MAIL_SESSION}"}}\n\n`),
        });
      } else {
        vi.advanceTimersByTime(181_000);
        flow.finish();
      }
      expect(harness.onMailPromptChange).not.toHaveBeenCalled();
      harness.controller.dispose();
    }
  });

  it.each([
    ['Встреча в 9:00', 'Встреча в 9:00.\n\nОтправку подтвердите, пожалуйста, в чате HUB.'],
    ['Встреча в 9:00', 'Встреча в 9:00. Прошу не опаздывать.'],
    ['Встреча в 9:00', 'Встреча в 9:00. Подтвердите, пожалуйста, что время вам подходит.'],
    ['Встреча в 9:00', 'Встреча сегодня в 9:00.'],
    ['Встреча в 9:00', 'Встреча 15.12.2026 в 9:00.'],
    ['Встреча в 9:00', 'Встреча 15 декабря в 9:00.'],
    ['Встреча завтра в 9:00', 'Встреча в 9:00.'],
    ['Встреча в 9:00', 'Встреча в 9:00. Подтвердите отправку письма в HUB.'],
    ['Встреча в 9:00', 'Встреча в 19:00.'],
    ['Встреча в 9:00', 'Встреча в 9:00.\n\nС уважением, Иванова Анна'],
    ['Встреча в 9:00', 'Встреча в 9:00. Просьба подтвердить участие.'],
    ['Встреча в 9:00', 'Встреча в 9:00.\n\nС уважением,'],
    ['Встреча в 9:00', 'Встреча в 9:00.', 'Совещание завтра'],
  ])('does not enable send for unsolicited content: %s / %s / %s', (request, body, subject = 'Встреча') => {
    const onMailPromptChange = vi.fn();
    const onMailRequestFailed = vi.fn();
    const harness = createHarness({
      isMailDraftEnabled: () => true, isMailSendEnabled: () => true, onMailPromptChange, onMailRequestFailed,
    });
    startReadyBridge(harness);
    const flow = questionFlow(harness, { text: `Отправь письмо на ivanov@example.org: ${request}` }, false, false);
    flow.preview(`Кому: ivanov@example.org\nТема: ${subject}\n\n${body}`);
    flow.finish();
    expect(onMailPromptChange).not.toHaveBeenCalled();
    expect(onMailRequestFailed).toHaveBeenCalledTimes(1);
    expect(apiRequests(harness.postToHost).some((item) => item.mailDraftOnce)).toBe(false);
  });

  it.each([
    ['встреча завтра в 9:00, попроси не опаздывать и подтвердить участие', 'Встреча завтра в 09:00. Прошу не опаздывать. Подтвердите участие.'],
    ['встреча завтра в 9:00. Подпиши: С уважением, Анна', 'Встреча завтра в 09:00.\n\nС уважением, Анна'],
    ['встреча завтра в 9:00. Просьба подтвердить отправку груза.', 'Встреча завтра в 9:00. Просьба подтвердить отправку груза.'],
  ])('preserves explicitly requested details after a recipient choice: %s', (instruction, body) => {
    const onMailPromptChange = vi.fn();
    const harness = createHarness({ isMailDraftEnabled: () => true, isMailSendEnabled: () => true, onMailPromptChange });
    startReadyBridge(harness);
    const flow = questionFlow(harness, { text: `Отправь письмо ему: ${instruction}` });
    flow.reply({ q0: 'ivanov@example.org' });
    flow.preview(`Кому: ivanov@example.org\nТема: Встреча завтра\n\n${body}`);
    flow.finish();
    expect(onMailPromptChange.mock.calls[0][0].preview.body).toBe(body);
  });

  const contact = { name: 'Тест Пахотин', email: 'test@example.org', source: 'exchange_gal' };
  const namedFlow = (lookup, text = 'Отправь письмо Пахотину: встреча в 14:00') => {
    const onMailPromptChange = vi.fn();
    const harness = createHarness({
      isMailDraftEnabled: () => true, isMailSendEnabled: () => true, onMailPromptChange, searchMailContacts: lookup,
    });
    startReadyBridge(harness);
    const flow = questionFlow(harness, { text }, false, false);
    flow.preview('Кому: test@example.org\nТема: Встреча\n\nВстреча в 14:00');
    flow.finish();
    return { harness, onMailPromptChange };
  };

  it.each([['Орловой', 'орлова', 'Орлова Анна'], ['Козловскому', 'козловский', 'Козловский Иван']])(
    'checks the exact directory name for %s before offering a preview', async (word, surname, name) => {
      const lookup = vi.fn().mockResolvedValue([{ ...contact, name }]);
      const { onMailPromptChange } = namedFlow(lookup, `Отправь письмо ${word}: встреча в 14:00`);
      await vi.advanceTimersByTimeAsync(0);
      expect(lookup).toHaveBeenCalledWith(surname);
      expect(onMailPromptChange.mock.calls[0][0]).toMatchObject({ contactName: name, recipient: contact.email });
    },
  );

  it.each(['Отправь это Пахотину', 'Отправь письмо Пахотину: встреча в 14:00'])(
    'offers a single verified contact without a second question: %s', async (text) => {
      const lookup = vi.fn().mockResolvedValue([contact]);
      const { harness, onMailPromptChange } = namedFlow(lookup, text);
      await vi.advanceTimersByTimeAsync(0);
      expect(lookup).toHaveBeenCalledWith('пахотин');
      const info = onMailPromptChange.mock.calls[0][0];
      expect(info).toMatchObject({ contactName: contact.name, recipient: contact.email, preview: { body: 'Встреча в 14:00' } });
      expect(harness.controller.decideMailPrompt(info, true)).toBe(true);
      expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
      expect(apiRequests(harness.postToHost).some((item) => item.mailDraftOnce)).toBe(false);
    },
  );

  it.each([
    'Привет, отправь письмо пахотину что он молодец',
  ])('tracks a naturally phrased send request: %s', async (text) => {
    const lookup = vi.fn().mockResolvedValue([contact]);
    const { harness, onMailPromptChange } = namedFlow(lookup, text);
    await vi.advanceTimersByTimeAsync(0);
    expect(lookup).toHaveBeenCalledWith('пахотин');
    const info = onMailPromptChange.mock.calls[0][0];
    expect(info).toMatchObject({ contactName: contact.name, recipient: contact.email });
    expect(harness.controller.decideMailPrompt(info, true)).toBe(true);
  });

  it('tracks a bare follow-up send command through the recipient question', () => {
    const onMailPromptChange = vi.fn();
    const harness = createHarness({
      isMailDraftEnabled: () => true, isMailSendEnabled: () => true, onMailPromptChange,
    });
    startReadyBridge(harness);
    const flow = questionFlow(harness, { text: 'Да отправляй' });
    flow.reply({ q0: 'ivanov@example.org' });
    flow.preview('Кому: ivanov@example.org\nТема: Техника\n\nСписок прилагается.');
    flow.finish();
    const info = onMailPromptChange.mock.calls[0][0];
    expect(info.recipient).toBe('ivanov@example.org');
    expect(harness.controller.decideMailPrompt(info, true)).toBe(true);
  });

  it.each([
    'Да не отправляй ничего',
    'Привет, подготовь черновик Пахотину',
    'Скажи привет и отправь письмо Пахотину',
  ])('does not track a widened negative or non-command phrasing: %s', async (text) => {
    const lookup = vi.fn().mockResolvedValue([contact]);
    const { onMailPromptChange } = namedFlow(lookup, text);
    await vi.advanceTimersByTimeAsync(0);
    expect(lookup).not.toHaveBeenCalled();
    expect(onMailPromptChange).not.toHaveBeenCalled();
  });

  it('surfaces a notice when the model attempts the preview format but breaks it', async () => {
    const onMailRequestFailed = vi.fn();
    const onMailPromptChange = vi.fn();
    const harness = createHarness({
      isMailDraftEnabled: () => true, isMailSendEnabled: () => true,
      onMailPromptChange, onMailRequestFailed,
      searchMailContacts: vi.fn().mockResolvedValue([contact]),
    });
    startReadyBridge(harness);
    const flow = questionFlow(harness, { text: 'Привет, отправь письмо пахотину что он молодец' }, false, false);
    flow.preview('Кому: test@example.org Тема: Привет\n\nТы молодец');
    flow.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(onMailPromptChange).not.toHaveBeenCalled();
    expect(onMailRequestFailed).toHaveBeenCalledWith('preview-invalid', MAIL_SESSION);
  });

  it.each([
    [[]], [[contact, { ...contact, email: 'other@example.org' }]],
    [[{ ...contact, email: 'other@example.org' }]], [[{ ...contact, name: 'Тест Пахотина' }]],
    [[{ ...contact, source: 'unknown' }]],
  ])('rejects an unverified or ambiguous named recipient: %j', async (rows) => {
    const { onMailPromptChange } = namedFlow(async () => rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(onMailPromptChange).not.toHaveBeenCalled();
  });

  it.each(['Отправь письмо ему: Пахотину', 'Отправь это Пахотину и Петрову', 'Подготовь черновик Пахотину'])(
    'does not silently resolve a surname for %s', async (text) => {
      const lookup = vi.fn().mockResolvedValue([contact]);
      const { onMailPromptChange } = namedFlow(lookup, text);
      await vi.advanceTimersByTimeAsync(0);
      expect(lookup).not.toHaveBeenCalled();
      expect(onMailPromptChange).not.toHaveBeenCalled();
    },
  );

  it('ignores late directory results after the next task', async () => {
    let resolve;
    const pending = new Promise((done) => { resolve = done; });
    const { harness, onMailPromptChange } = namedFlow(() => pending);
    await vi.advanceTimersByTimeAsync(0);
    submit(harness, requestId('12'), stockBody({ id: 'msg_next', text: 'Не надо' }));
    resolve([contact]);
    await vi.advanceTimersByTimeAsync(0);
    expect(onMailPromptChange).not.toHaveBeenCalled();
  });

  it('withdraws a finished preview when its OpenCode event stream closes before confirmation', () => {
    const onMailPromptChange = vi.fn();
    const harness = createHarness({ isMailDraftEnabled: () => true, isMailSendEnabled: () => true, onMailPromptChange });
    startReadyBridge(harness);
    const flow = questionFlow(harness);
    flow.reply({ q0: 'ivanov@example.org' });
    flow.preview('Кому: ivanov@example.org\nТема: Техника\n\nМонитор');
    flow.finish();
    const info = onMailPromptChange.mock.calls[0][0];
    expect(info.preview.body).toBe('Монитор');
    harness.controller.handleHostMessage({ type: 'opencode.responseEnd', version: 1, requestId: requestId('ee') });
    expect(onMailPromptChange).toHaveBeenLastCalledWith(null);
    expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
  });

  it('drops a question proposal when the employee changes the task before approving', () => {
    const harness = createMailHarness();
    const flow = questionFlow(harness);
    flow.reply({ q0: 'ivanov@example.org' });
    flow.finish();
    const info = harness.onMailPromptChange.mock.calls[0][0];
    submit(harness, requestId('12'), stockBody({ id: 'msg_next', text: 'Не надо' }));
    expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
    expect(apiRequests(harness.postToHost).some((m) => m.mailDraftOnce)).toBe(false);
  });

  it('holds an eligible stock mail prompt with mirrored metadata instead of relaying it', () => {
    const harness = createMailHarness();
    const id = requestId('hold');

    submit(harness, id, stockBody({ metadata: { displayText: MAIL_TEXT } }));

    expect(apiRequests(harness.postToHost)).toHaveLength(0);
    expect(harness.onMailPromptChange).toHaveBeenCalledTimes(1);
    const info = harness.onMailPromptChange.mock.calls[0][0];
    expect(Object.isFrozen(info)).toBe(true);
    expect(info.requestId).toBe(id);
    expect(info.recipient).toBe('ivanov@example.org');
    expect(info.text).toBe(MAIL_TEXT);
    expect(info.sessionId).toBe(MAIL_SESSION);
    expect(info).not.toHaveProperty('inputId');
  });

  it('rejects frame envelopes carrying mailDraftOnce or other unexpected fields', () => {
    expect(validateOpencodeFrameMessage({ ...requestMessage(), mailDraftOnce: true }, TOKEN)).toBeNull();
    expect(validateOpencodeFrameMessage({ ...requestMessage(), mailRecipient: 'a@b.ru' }, TOKEN)).toBeNull();
  });

  it('approval forwards exactly once with a canonical re-encoded body and no key leaks', () => {
    const harness = createMailHarness();
    const id = requestId('approve');
    const body = stockBody();
    // Whitespace-heavy source proves the forwarded bytes are the re-encoded snapshot, never the source.
    const spaced = JSON.stringify(body).replace('{', '{ ');
    harness.controller.handleFrameMessage({
      source: harness.frameWindow,
      data: mailRequest(id, null, { bodyBase64: utf8b64(spaced) }),
    });
    const info = harness.onMailPromptChange.mock.calls[0][0];

    expect(harness.controller.decideMailPrompt(info, true)).toBe(true);

    const sent = apiRequests(harness.postToHost);
    expect(sent).toHaveLength(1);
    expect(sent[0].mailDraftOnce).toBe(true);
    expect(Object.keys(sent[0]).sort()).toEqual([
      'bodyBase64', 'headers', 'instanceId', 'mailDraftOnce', 'method', 'path', 'requestId', 'type', 'version',
    ]);
    expect(sent[0]).not.toHaveProperty('grant');
    expect(sent[0]).not.toHaveProperty('handle');
    expect(sent[0]).not.toHaveProperty('assistantGrant');
    expect(decodeB64Json(sent[0].bodyBase64)).toEqual(body);
    expect(sent[0].bodyBase64).toBe(mailBodySource(body));
    expect(sent[0].bodyBase64).not.toBe(utf8b64(spaced));
    expect(harness.onMailPromptChange).toHaveBeenLastCalledWith(null);

    // A second decision for the same info is inert: authority is single-use.
    expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
    expect(apiRequests(harness.postToHost)).toHaveLength(1);
  });

  it('passes an exact automatic retry of an approved input unmarked without minting new authority', () => {
    const harness = createMailHarness();
    submit(harness, requestId('retry1'), stockBody());
    const info = harness.onMailPromptChange.mock.calls[0][0];
    harness.controller.decideMailPrompt(info, true);
    expect(apiRequests(harness.postToHost)).toHaveLength(1);

    submit(harness, requestId('retry2'), stockBody());

    const sent = apiRequests(harness.postToHost);
    expect(sent).toHaveLength(2);
    expect(sent[1].mailDraftOnce).toBeUndefined();
    expect(sent[1].bodyBase64).toBe(mailBodySource(stockBody()));
    // No re-prompt: the retry must not surface the panel again.
    expect(harness.onMailPromptChange.mock.calls.filter(([value]) => value !== null)).toHaveLength(1);
  });

  it('forwards ineligible stock-like prompts as ordinary unmarked traffic', () => {
    const cases = {
      'body-only text': stockBody({ text: 'Переведи это письмо на ivanov@example.org внутри тела без заголовка' }),
      'ambiguous two addresses': stockBody({ text: 'Подготовь письмо на ivanov@example.org petrov@example.org' }),
      'queue delivery': stockBody({ delivery: 'queue' }),
      'resume false': stockBody({ resume: false }),
      'automation metadata': stockBody({ metadata: { automation: { rule: 1 } } }),
      'attachments': stockBody({ metadata: { attachments: [{ id: 'att_1' }] } }),
      'mismatched displayText': stockBody({ metadata: { displayText: 'Другое отображение' } }),
      'files present': stockBody({ files: [{ path: 'a.txt' }] }),
      'control characters': stockBody({ text: 'Подготовь письмо на ivanov@example.org:\r\nВозврат каретки' }),
      'bidi override': stockBody({ text: 'Подготовь письмо на ivanov@example.org:\n\u202eОбратный порядок' }),
    };

    Object.entries(cases).forEach(([label, body], index) => {
      const harness = createMailHarness();
      submit(harness, requestId(`in${index}`), body);

      const sent = apiRequests(harness.postToHost);
      expect(sent, label).toHaveLength(1);
      expect(sent[0].mailDraftOnce, label).toBeUndefined();
      expect(sent[0].bodyBase64, label).toBe(mailBodySource(body));
      expect(harness.onMailPromptChange, label).not.toHaveBeenCalled();
      harness.controller.dispose();
    });
  });

  it('never consumes even a perfect candidate while the feature is disabled', () => {
    const harness = createMailHarness(false);

    submit(harness, requestId('disabled'), stockBody());

    const sent = apiRequests(harness.postToHost);
    expect(sent).toHaveLength(1);
    expect(sent[0].mailDraftOnce).toBeUndefined();
    expect(harness.onMailPromptChange).not.toHaveBeenCalled();
  });

  it('denial replies with a synthetic 403 and suppresses the automatic retry of the same input', () => {
    const harness = createMailHarness();
    const id = requestId('deny');
    submit(harness, id, stockBody());
    const info = harness.onMailPromptChange.mock.calls[0][0];

    expect(harness.controller.decideMailPrompt(info, false)).toBe(false);

    expect(apiRequests(harness.postToHost)).toHaveLength(0);
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart').filter((m) => m.requestId === id);
    expect(starts).toHaveLength(1);
    expect(starts[0].status).toBe(403);
    expect(harness.onMailPromptChange).toHaveBeenLastCalledWith(null);

    // The stock composer retries the same input id automatically: it must not re-prompt or relay.
    const retryId = requestId('denyr');
    submit(harness, retryId, stockBody());
    expect(apiRequests(harness.postToHost)).toHaveLength(0);
    const retryStarts = framePosts(harness.frameWindow, 'opencode.responseStart').filter((m) => m.requestId === retryId);
    expect(retryStarts).toHaveLength(1);
    expect(retryStarts[0].status).toBe(403);
    expect(harness.onMailPromptChange.mock.calls.filter(([value]) => value !== null)).toHaveLength(1);
  });

  it('aborting a held request never reaches the native side and spends the input id', () => {
    const harness = createMailHarness();
    const id = requestId('abort');
    submit(harness, id, stockBody());

    harness.controller.handleFrameMessage({
      source: harness.frameWindow,
      data: { version: 1, type: 'opencode.abort', token: TOKEN, requestId: id },
    });

    expect(apiRequests(harness.postToHost)).toHaveLength(0);
    expect(hostMessages(harness.postToHost, 'opencode.cancel')).toHaveLength(0);
    expect(harness.onMailPromptChange).toHaveBeenLastCalledWith(null);

    submit(harness, requestId('abortr'), stockBody());
    expect(apiRequests(harness.postToHost)).toHaveLength(0);
  });

  it('expires a held prompt before the stock response timeout so a late click cannot mint authority', () => {
    const harness = createMailHarness();
    const id = requestId('expiry');
    submit(harness, id, stockBody());
    const info = harness.onMailPromptChange.mock.calls[0][0];

    vi.advanceTimersByTime(45_000);

    expect(harness.onMailPromptChange).toHaveBeenLastCalledWith(null);
    expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
    expect(apiRequests(harness.postToHost)).toHaveLength(0);
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart').filter((m) => m.requestId === id);
    expect(starts[0].status).toBe(403);
  });

  it('clears the held submission on a same-session interrupt but not a foreign one', () => {
    const harness = createMailHarness();
    submit(harness, requestId('int1'), stockBody());
    const foreignPath = `/api/session/ses_${'z'.repeat(26)}/interrupt`;
    harness.controller.handleFrameMessage({
      source: harness.frameWindow,
      data: requestMessage({ requestId: requestId('intf'), path: foreignPath, url: `https://hub-opencode.local${foreignPath}`, bodyBase64: null }),
    });
    expect(harness.onMailPromptChange).not.toHaveBeenLastCalledWith(null);

    const interruptPath = `${MAIL_PATH.replace('/prompt', '')}/interrupt`;
    harness.controller.handleFrameMessage({
      source: harness.frameWindow,
      data: requestMessage({ requestId: requestId('ints'), path: interruptPath, url: `https://hub-opencode.local${interruptPath}`, bodyBase64: null }),
    });

    expect(harness.onMailPromptChange).toHaveBeenLastCalledWith(null);
    // The interrupt itself is ordinary traffic that does relay.
    expect(apiRequests(harness.postToHost).some((m) => m.path === interruptPath)).toBe(true);
    expect(apiRequests(harness.postToHost).some((m) => m.mailDraftOnce)).toBe(false);
  });

  it('dispose drops the held prompt and blocks any late approval', () => {
    const harness = createMailHarness();
    submit(harness, requestId('dispose'), stockBody());
    const info = harness.onMailPromptChange.mock.calls[0][0];

    harness.controller.dispose();

    expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
    expect(apiRequests(harness.postToHost)).toHaveLength(0);
  });

  it('ignores non-reference and stale decision objects', () => {
    const harness = createMailHarness();
    submit(harness, requestId('stale'), stockBody());
    const info = harness.onMailPromptChange.mock.calls[0][0];

    expect(harness.controller.decideMailPrompt({ ...info }, true)).toBe(false);
    expect(harness.controller.decideMailPrompt(null, true)).toBe(false);
    expect(apiRequests(harness.postToHost)).toHaveLength(0);

    harness.controller.dispose();
    expect(apiRequests(harness.postToHost)).toHaveLength(0);
  });

  it('a second candidate while one is held is refused with 409 without disturbing the first', () => {
    const harness = createMailHarness();
    submit(harness, requestId('busy1'), stockBody());
    const busyId = requestId('busy2');
    submit(harness, busyId, stockBody({ id: `msg_${'y'.repeat(26)}` }));

    expect(apiRequests(harness.postToHost)).toHaveLength(0);
    const starts = framePosts(harness.frameWindow, 'opencode.responseStart').filter((m) => m.requestId === busyId);
    expect(starts).toHaveLength(1);
    expect(starts[0].status).toBe(409);

    // The first prompt still decides normally.
    const info = harness.onMailPromptChange.mock.calls[0][0];
    expect(harness.controller.decideMailPrompt(info, true)).toBe(true);
    expect(apiRequests(harness.postToHost)).toHaveLength(1);
  });

  it('a browser-throttled timer cannot extend the approval window', () => {
    const harness = createMailHarness();
    submit(harness, requestId('throttle'), stockBody());
    const info = harness.onMailPromptChange.mock.calls[0][0];

    // The frozen tab never ran the expiry callback, but the wall clock is past the deadline:
    // the decision-time re-check, not the timer, is the real authority boundary.
    vi.setSystemTime(Date.now() + 45_001);

    expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
    expect(apiRequests(harness.postToHost)).toHaveLength(0);
  });

  it('a failed grant refresh drops the held prompt and blocks the stale click', async () => {
    const onMailPromptChange = vi.fn();
    const harness = createHarness({
      getAssistantGrant: vi.fn()
        .mockReturnValueOnce(defaultAssistantGrant(10_000))
        .mockRejectedValueOnce(new Error('not available')),
      isMailDraftEnabled: () => true,
      onMailPromptChange,
    });
    harness.onMailPromptChange = onMailPromptChange;
    startReadyBridge(harness);
    submit(harness, requestId('refresh'), stockBody());
    expect(onMailPromptChange).toHaveBeenCalledTimes(1);
    const info = onMailPromptChange.mock.calls[0][0];

    // The grant expires in 10s, so rotation fires at 80%: its failure is terminal for the
    // bridge and must consume the held approval instead of leaving it clickable.
    await vi.advanceTimersByTimeAsync(8_001);

    expect(onMailPromptChange).toHaveBeenLastCalledWith(null);
    expect(apiRequests(harness.postToHost)).toHaveLength(0);
    expect(harness.controller.decideMailPrompt(info, true)).toBe(false);
    expect(apiRequests(harness.postToHost)).toHaveLength(0);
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


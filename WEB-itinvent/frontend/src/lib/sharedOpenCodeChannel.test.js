import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSharedOpenCodeChannel } from './sharedOpenCodeChannel';

vi.mock('../api/http', () => ({ API_V1_BASE: '/api/v1' }));

const sockets = vi.hoisted(() => ({ list: [] }));

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = String(url);
    this.readyState = FakeWebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.sent = [];
    this.closeCalls = 0;
    sockets.list.push(this);
  }

  send(data) {
    this.sent.push(String(data));
  }

  close() {
    this.closeCalls += 1;
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: '' });
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  receive(payload) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }

  fail(code, reason = '') {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

const INSTANCE = 'a'.repeat(32);

const openMessage = () => ({
  version: 1,
  type: 'opencode.open',
  requestId: 'openreq1',
  instanceId: INSTANCE,
  user: { hubUserId: 7 },
  assistantGrant: { grant: 'hubag1.x.y', expiresAt: 'x', profile: {} },
});

const followup = (overrides = {}) => ({
  version: 1,
  type: 'opencode.apiRequest',
  requestId: 'req1',
  instanceId: INSTANCE,
  method: 'GET',
  path: '/api/session',
  ...overrides,
});

function makeChannel({ onMessage = vi.fn(), onDisconnect = vi.fn(), isCurrent = () => true } = {}) {
  return {
    channel: createSharedOpenCodeChannel({ instanceId: INSTANCE, onMessage, onDisconnect, isCurrent }),
    onMessage,
    onDisconnect,
  };
}

describe('sharedOpenCodeChannel', () => {
  beforeEach(() => {
    sockets.list.length = 0;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    localStorage.setItem('user', JSON.stringify({ id: 7 }));
  });

  it('permits a large base64 envelope only for an exact prompt and limits buffered writes', () => {
    const { channel } = makeChannel();
    expect(channel.postMessage(openMessage())).toBe(true);
    const socket = sockets.list[0];
    socket.open();
    const text = 'Я'.repeat(65536);
    const bodyBase64 = Buffer.from(JSON.stringify({ text, metadata: { displayText: text } })).toString('base64');
    const path = '/api/session/ses_' + 'b'.repeat(26) + '/prompt';
    expect(channel.postMessage(followup({ method: 'POST', path: path + '?skip=1', bodyBase64 }))).toBe(false);
    expect(channel.postMessage(followup({ method: 'GET', path, bodyBase64 }))).toBe(false);
    expect(channel.postMessage(followup({ method: 'POST', path, bodyBase64 }))).toBe(true);
    expect(JSON.parse(socket.sent.at(-1)).bodyBase64).toBe(bodyBase64);
    socket.bufferedAmount = 3 * 1024 * 1024;
    expect(channel.postMessage(followup({ requestId: 'req2', method: 'POST', path, bodyBase64 }))).toBe(false);
    channel.dispose();
  });

  it('creates the socket lazily on opencode.open only, same-origin, no credentials in the URL', () => {
    const { channel } = makeChannel();
    expect(sockets.list.length).toBe(0);
    // Followups before any open never create a socket and never queue.
    expect(channel.postMessage(followup())).toBe(false);
    expect(sockets.list.length).toBe(0);

    expect(channel.postMessage(openMessage())).toBe(true);
    expect(sockets.list.length).toBe(1);
    const url = new URL(sockets.list[0].url);
    expect(url.host).toBe(window.location.host);
    expect(url.pathname).toBe('/api/v1/assistant/shared/ws');
    expect(url.username).toBe('');
    expect(url.password).toBe('');
    expect(url.search).toBe('');
    expect(url.hash).toBe('');
    expect(url.protocol).toBe(window.location.protocol === 'https:' ? 'wss:' : 'ws:');
    channel.dispose();
  });

  it('sends the stored open exactly once when the socket opens', () => {
    const { channel } = makeChannel();
    channel.postMessage(openMessage());
    const socket = sockets.list[0];
    expect(socket.sent.length).toBe(0);
    socket.open();
    expect(socket.sent.length).toBe(1);
    expect(JSON.parse(socket.sent[0]).type).toBe('opencode.open');
    // Reopening must never replay it.
    socket.open();
    expect(socket.sent.length).toBe(1);
    channel.dispose();
  });

  it('drops followups while connecting and closes on cancel/revoke during connect', () => {
    const { channel } = makeChannel();
    channel.postMessage(openMessage());
    const socket = sockets.list[0];
    expect(channel.postMessage(followup())).toBe(false);
    expect(socket.sent.length).toBe(0);
    // A revoke while connecting ends the lifecycle instead of queueing.
    channel.postMessage({ version: 1, type: 'opencode.revoke', requestId: 'rv1', instanceId: INSTANCE });
    expect(socket.closeCalls).toBe(1);
    channel.dispose();
  });

  it('rejects foreign instance ids and non-open first frames', () => {
    const { channel } = makeChannel();
    expect(channel.postMessage(followup({ instanceId: 'b'.repeat(32) }))).toBe(false);
    channel.postMessage(openMessage());
    const socket = sockets.list[0];
    socket.open();
    expect(channel.postMessage(followup({ instanceId: 'b'.repeat(32) }))).toBe(false);
    expect(channel.postMessage(followup())).toBe(true);
    expect(socket.sent.length).toBe(2);
    channel.dispose();
  });

  it('forwards only known host response types to onMessage', () => {
    const onMessage = vi.fn();
    const { channel } = makeChannel({ onMessage });
    channel.postMessage(openMessage());
    const socket = sockets.list[0];
    socket.open();
    socket.receive({ version: 1, type: 'opencode.openResult', requestId: 'openreq1', status: 'bound' });
    expect(onMessage).toHaveBeenCalledTimes(1);
    // Install/package and unknown host verbs never reach the consumer on this transport.
    socket.receive({ version: 1, type: 'opencode.packageProgress', requestId: 'x' });
    socket.receive({ version: 1, type: 'opencode.packageStatus', requestId: 'x' });
    socket.receive({ version: 1, type: 'opencode.readSaved', requestId: 'x' });
    socket.receive('not json at all');
    socket.receive({ version: 1, type: 'something.else' });
    expect(onMessage).toHaveBeenCalledTimes(1);
    channel.dispose();
  });

  it('maps 1013 close reasons to capacity/busy and everything else to disconnected, exactly once', () => {
    const onDisconnect = vi.fn();
    const { channel } = makeChannel({ onDisconnect });
    channel.postMessage(openMessage());
    const socket = sockets.list[0];
    socket.fail(1013, 'capacity');
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenCalledWith('shared-capacity');
    channel.dispose();

    sockets.list.length = 0;
    const second = makeChannel();
    second.channel.postMessage(openMessage());
    sockets.list[0].fail(1013, 'history-in-use');
    expect(second.onDisconnect).toHaveBeenCalledWith('shared-busy');
    second.channel.dispose();

    sockets.list.length = 0;
    const third = makeChannel();
    third.channel.postMessage(openMessage());
    sockets.list[0].fail(1006, '');
    expect(third.onDisconnect).toHaveBeenCalledWith('shared-disconnected');
    third.channel.dispose();
  });

  it('dispose during connecting closes the socket and suppresses later callbacks', () => {
    const onMessage = vi.fn();
    const onDisconnect = vi.fn();
    const { channel } = makeChannel({ onMessage, onDisconnect });
    channel.postMessage(openMessage());
    const socket = sockets.list[0];
    channel.dispose();
    expect(socket.closeCalls).toBe(1);
    // Late frames and state changes are inert after dispose.
    socket.open();
    expect(socket.sent.length).toBe(0);
    expect(channel.postMessage(followup())).toBe(false);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('account eviction disposes the channel immediately', () => {
    const onDisconnect = vi.fn();
    let current = true;
    const { channel } = makeChannel({ onDisconnect, isCurrent: () => current });
    channel.postMessage(openMessage());
    const socket = sockets.list[0];
    current = false;
    window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
    expect(socket.closeCalls).toBe(1);
    expect(onDisconnect).toHaveBeenCalledWith('shared-disconnected');
    expect(channel.postMessage(followup())).toBe(false);
  });

  it('never enqueues: a closed transport rejects every later message', () => {
    const { channel } = makeChannel();
    channel.postMessage(openMessage());
    const socket = sockets.list[0];
    socket.open();
    socket.fail(1006, '');
    expect(channel.postMessage(followup())).toBe(false);
    expect(socket.sent.length).toBe(1);
    channel.dispose();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authHarness = vi.hoisted(() => ({
  refresh: vi.fn(),
}));

vi.mock('../api/http', () => ({
  API_V1_BASE: '/api/v1',
}));

vi.mock('../api/auth', () => ({
  authAPI: authHarness,
}));

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.sent = [];
    MockWebSocket.instances.push(this);
  }

  send(payload) {
    this.sent.push(payload);
  }

  close(code = 1000, reason = '') {
    // Same rule as browsers: a client may only close with 1000 or 3000-4999.
    if (code !== 1000 && !(code >= 3000 && code <= 4999)) throw new DOMException('invalid close code', 'InvalidAccessError');
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  emitMessage(envelope) {
    this.onmessage?.({ data: JSON.stringify(envelope) });
  }

  emitClose(event = {}) {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: '', ...event });
  }
}

const loadHubRealtimeSocket = async () => import('./hubRealtimeSocket');

describe('HubRealtimeSocketClient', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    MockWebSocket.instances = [];
    authHarness.refresh.mockReset();
    authHarness.refresh.mockResolvedValue({});
    globalThis.window.WebSocket = MockWebSocket;
    globalThis.WebSocket = MockWebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('connects once for retained consumers and forwards notification invalidations', async () => {
    const {
      HubRealtimeSocketClient,
      HUB_REALTIME_CONNECTED_EVENT,
      HUB_REALTIME_MAIL_EVENT,
      HUB_REALTIME_NOTIFICATION_EVENT,
      HUB_REALTIME_STABLE_EVENT,
      HUB_REALTIME_TASK_EVENT,
    } = await loadHubRealtimeSocket();
    const connected = vi.fn();
    const stable = vi.fn();
    const notified = vi.fn();
    const taskChanged = vi.fn();
    const mailChanged = vi.fn();
    globalThis.window.addEventListener(HUB_REALTIME_CONNECTED_EVENT, connected);
    globalThis.window.addEventListener(HUB_REALTIME_STABLE_EVENT, stable);
    globalThis.window.addEventListener(HUB_REALTIME_NOTIFICATION_EVENT, notified);
    globalThis.window.addEventListener(HUB_REALTIME_TASK_EVENT, taskChanged);
    globalThis.window.addEventListener(HUB_REALTIME_MAIL_EVENT, mailChanged);
    const client = new HubRealtimeSocketClient();

    const releaseFirst = client.retain();
    const releaseSecond = client.retain();
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toContain('/api/v1/chat/hub-realtime/ws');

    const socket = MockWebSocket.instances[0];
    socket.emitOpen();
    socket.emitMessage({ type: 'hub.realtime.connected', payload: { protocol: 1 } });
    socket.emitMessage({
      type: 'hub.notification.created',
      payload: { protocol: 1, event_id: 'notification-1' },
    });
    socket.emitMessage({
      type: 'tasks.task.updated',
      payload: { protocol: 1, event_id: 'task-1', task_id: 'task-id-1' },
    });
    socket.emitMessage({
      type: 'tasks.task.updated',
      payload: { protocol: 1, event_id: 'task-1', task_id: 'task-id-1' },
    });
    socket.emitMessage({
      type: 'mail.message.received',
      payload: { protocol: 1, event_id: 'mail-1', message_id: 'message-1' },
    });

    expect(connected).toHaveBeenCalledTimes(1);
    expect(client.isStableConnection()).toBe(false);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(stable).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stable).toHaveBeenCalledTimes(1);
    expect(client.isStableConnection()).toBe(true);
    expect(notified).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.objectContaining({ type: 'hub.notification.created' }),
    }));
    expect(taskChanged).toHaveBeenCalledTimes(1);
    expect(mailChanged).toHaveBeenCalledTimes(1);

    releaseFirst();
    expect(socket.readyState).toBe(MockWebSocket.OPEN);
    releaseSecond();
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    globalThis.window.removeEventListener(HUB_REALTIME_CONNECTED_EVENT, connected);
    globalThis.window.removeEventListener(HUB_REALTIME_STABLE_EVENT, stable);
    globalThis.window.removeEventListener(HUB_REALTIME_NOTIFICATION_EVENT, notified);
    globalThis.window.removeEventListener(HUB_REALTIME_TASK_EVENT, taskChanged);
    globalThis.window.removeEventListener(HUB_REALTIME_MAIL_EVENT, mailChanged);
  });

  it('reconnects with bounded exponential backoff and initial restart spread', async () => {
    const { HubRealtimeSocketClient } = await loadHubRealtimeSocket();
    const client = new HubRealtimeSocketClient();
    const release = client.retain();

    MockWebSocket.instances[0].emitClose({ code: 1011 });
    await vi.advanceTimersByTimeAsync(3_499);
    expect(MockWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(2);
    release();
  });

  it('reconnects after a 1008 slow-consumer close but not after 4403 forbidden', async () => {
    const { HubRealtimeSocketClient } = await loadHubRealtimeSocket();
    const client = new HubRealtimeSocketClient();
    const release = client.retain();

    MockWebSocket.instances[0].emitOpen();
    MockWebSocket.instances[0].emitClose({ code: 1008 });
    await vi.advanceTimersByTimeAsync(3_499);
    expect(MockWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(2);

    MockWebSocket.instances[1].emitOpen();
    MockWebSocket.instances[1].emitClose({ code: 4403 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances).toHaveLength(2);
    release();
  });

  it('reconnects on a long delay after a 4000 eviction close', async () => {
    const { HubRealtimeSocketClient } = await loadHubRealtimeSocket();
    const client = new HubRealtimeSocketClient();
    const release = client.retain();

    MockWebSocket.instances[0].emitClose({ code: 4000, reason: 'connection limit exceeded' });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(MockWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(authHarness.refresh).not.toHaveBeenCalled();
    release();
  });

  it('refreshes authorization once after a 4401 close', async () => {
    const { HubRealtimeSocketClient } = await loadHubRealtimeSocket();
    const client = new HubRealtimeSocketClient();
    const release = client.retain();

    MockWebSocket.instances[0].emitClose({ code: 4401 });
    await Promise.resolve();
    expect(authHarness.refresh).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));

    MockWebSocket.instances[1].emitClose({ code: 4401 });
    await Promise.resolve();
    expect(authHarness.refresh).toHaveBeenCalledTimes(1);
    release();
  });

  it.each(['connecting', 'closing', 'no-close-callback'])('M115 rejoins task presence after a stalled %s', async (mode) => {
    const { HubRealtimeSocketClient } = await loadHubRealtimeSocket();
    const client = new HubRealtimeSocketClient();
    const release = client.watchTaskPresence('room');
    const old = MockWebSocket.instances[0];
    if (mode !== 'connecting') {
      old.emitOpen();
      old.emitMessage({ type: 'hub.realtime.connected', payload: { connection_id: 'old' } });
      if (mode === 'closing') old.readyState = MockWebSocket.CLOSING;
      else old.close = () => { old.readyState = MockWebSocket.CLOSING; };
    }

    await vi.advanceTimersByTimeAsync((mode === 'connecting' ? 10_000 : mode === 'closing' ? 25_000 : 100_000) + 3500);

    expect(MockWebSocket.instances).toHaveLength(2);
    const next = MockWebSocket.instances[1];
    next.emitOpen();
    next.emitMessage({ type: 'hub.realtime.connected', payload: { connection_id: 'next' } });
    old.emitClose({ code: 1005 });
    expect(client.status).toBe('connected');
    expect(next.sent.map((raw) => JSON.parse(raw))
      .filter((entry) => entry.type === 'tasks.presence.join')
      .map((entry) => entry.payload.task_id)).toEqual(['room']);
    release();
  });

  it('closes a dead connection after three missed heartbeat replies', async () => {
    const { HubRealtimeSocketClient } = await loadHubRealtimeSocket();
    const client = new HubRealtimeSocketClient();
    const release = client.retain();
    const socket = MockWebSocket.instances[0];
    socket.emitOpen();

    await vi.advanceTimersByTimeAsync(100_000);

    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    const pings = socket.sent.map((raw) => JSON.parse(raw))
      .filter((message) => message.type === 'hub.realtime.ping');
    expect(pings.length).toBeGreaterThanOrEqual(3);
    expect(pings.every((message) => message.payload && typeof message.payload === 'object')).toBe(true);
    const requestIds = pings.map((message) => message.request_id);
    expect(requestIds.every((id) => typeof id === 'string' && id.trim().length > 0)).toBe(true);
    expect(new Set(requestIds).size).toBe(requestIds.length);
    release();
  });

  it('rejoins task presence and answers peer sync requests', async () => {
    const {
      HubRealtimeSocketClient,
      HUB_REALTIME_TASK_PRESENCE_EVENT,
    } = await loadHubRealtimeSocket();
    const presenceChanged = vi.fn();
    globalThis.window.addEventListener(HUB_REALTIME_TASK_PRESENCE_EVENT, presenceChanged);
    const client = new HubRealtimeSocketClient();
    const release = client.watchTaskPresence('task-7');
    const socket = MockWebSocket.instances[0];
    socket.emitOpen();
    socket.emitMessage({
      type: 'hub.realtime.connected',
      payload: { protocol: 1, connection_id: 'self-connection' },
    });

    expect(socket.sent.map((item) => JSON.parse(item))).toContainEqual({
      type: 'tasks.presence.join',
      payload: { task_id: 'task-7' },
    });

    socket.emitMessage({
      type: 'tasks.presence.sync.requested',
      payload: { task_id: 'task-7', target_connection_id: 'peer-connection' },
    });
    expect(socket.sent.map((item) => JSON.parse(item))).toContainEqual({
      type: 'tasks.presence.sync',
      payload: { task_id: 'task-7', target_connection_id: 'peer-connection' },
    });

    socket.emitMessage({
      type: 'tasks.presence.present',
      payload: {
        task_id: 'task-7',
        connection_id: 'peer-connection',
        target_connection_id: 'self-connection',
        collaborator: { id: 9, full_name: 'Иван Иванов' },
      },
    });
    expect(presenceChanged).toHaveBeenCalledTimes(1);

    release();
    expect(socket.sent.map((item) => JSON.parse(item))).toContainEqual({
      type: 'tasks.presence.leave',
      payload: { task_id: 'task-7' },
    });
    globalThis.window.removeEventListener(HUB_REALTIME_TASK_PRESENCE_EVENT, presenceChanged);
  });
});

/* global WebSocket, URL, window */
import { API_V1_BASE } from '../api/http';
import { BROWSER_ACCOUNT_EVENT } from './browserAccountSession';
import { isPromptPost } from './opencodeHistory';

// One browser websocket line is one bounded protocol envelope. The budgets mirror the
// server relay: nothing larger can ever be legitimate, and a stuck peer must not grow
// the browser-side send buffer without bound.
const MAX_OUTBOUND_LINE_BYTES = 96 * 1024;
const MAX_PROMPT_LINE_BYTES = 3 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const MAX_INBOUND_MESSAGE_CHARS = 1024 * 1024;

// Host result types a shared server runtime can legitimately produce: no package or
// install lifecycle (server runtimes are pre-provisioned), no readSaved/permissions
// desktop host verbs — those never exist on this transport.
const SHARED_HOST_TYPES = new Set([
  'opencode.openResult',
  'opencode.error',
  'opencode.responseStart',
  'opencode.responseData',
  'opencode.responseEnd',
  'opencode.revokeResult',
  'opencode.cancelResult',
  'opencode.webPermission',
  'opencode.webPermissionSnapshot',
]);

const textEncoder = new TextEncoder();

const isLoopbackHostname = (hostname) => hostname === 'localhost'
  || hostname.endsWith('.localhost')
  || hostname === '::1'
  || hostname === '[::1]'
  || /^127(?:\.\d{1,3}){3}$/.test(hostname);

/**
 * WebSocket transport for the server-multiplexed shared OpenCode runtime.
 * The socket is created lazily when the first opencode.open is posted — opening the
 * page never starts a server session for a frame that may never boot.
 *
 * @param {object} options
 * @param {string} options.instanceId native instance id; only envelopes for it go out
 * @param {(data: object) => void} options.onMessage validated host message callback
 * @param {(reason: string) => void} options.onDisconnect fires exactly once per loss
 * @param {() => boolean} options.isCurrent host identity predicate (account eviction)
 * @param {() => void} [options.onTransportLoss] remote close eligible for a fresh authenticated channel
 * @returns {{postMessage: (message: object) => boolean, dispose: () => void}}
 */
export function createSharedOpenCodeChannel({ instanceId, onMessage, onDisconnect, isCurrent, onTransportLoss }) {
  let socket = null;
  let disposed = false;
  let disconnectFired = false;
  let initialOpen = null;
  let openSent = false;

  const fireDisconnect = (reason) => {
    if (disconnectFired) return;
    disconnectFired = true;
    try {
      onDisconnect?.(reason);
    } catch {
      // The consumer's terminal handling must never break the transport teardown.
    }
  };

  const closeSocket = () => {
    const current = socket;
    socket = null;
    if (!current) return;
    current.onopen = null;
    current.onmessage = null;
    current.onerror = null;
    current.onclose = null;
    try {
      current.close();
    } catch {
      // Closing a CONNECTING socket can throw in some engines; the transport is dead either way.
    }
  };

  const buildSocketUrl = () => {
    if (typeof window === 'undefined' || !window.location) return null;
    let url;
    try {
      url = new URL(`${API_V1_BASE}/assistant/shared/ws`, window.location.origin);
    } catch {
      return null;
    }
    // Same origin only, no credentials, no query or fragment: the grant never travels
    // in a URL and a foreign server must never receive this login's cookies.
    if (url.origin !== window.location.origin) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (window.location.protocol === 'https:') {
      url.protocol = 'wss:';
    } else if (window.location.protocol === 'http:') {
      // Plaintext websockets are tolerated exclusively on loopback development hosts.
      if (!isLoopbackHostname(window.location.hostname)) return null;
      url.protocol = 'ws:';
    } else {
      return null;
    }
    return url;
  };

  const classifyClose = (event) => {
    if (event && event.code === 1013) {
      return typeof event.reason === 'string' && event.reason.includes('capacity')
        ? 'shared-capacity'
        : 'shared-busy';
    }
    return 'shared-disconnected';
  };

  const handleSocketMessage = (event) => {
    if (disposed) return;
    if (typeof isCurrent === 'function' && !isCurrent()) {
      closeSocket();
      fireDisconnect('shared-disconnected');
      return;
    }
    const raw = typeof event.data === 'string' ? event.data : '';
    if (!raw || raw.length > MAX_INBOUND_MESSAGE_CHARS) return;
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return;
    if (!SHARED_HOST_TYPES.has(data.type)) return;
    try {
      onMessage?.(data);
    } catch {
      // A consumer exception must not corrupt the transport for the peer window.
    }
  };

  const handleSocketClose = (event) => {
    const retryable = [1000, 1001, 1006, 1011, 1012].includes(event?.code)
      || (event?.code === 1013 && event.reason === 'history-in-use');
    closeSocket();
    if (disposed || disconnectFired) return;
    if (retryable && onTransportLoss && (!isCurrent || isCurrent())) {
      disconnectFired = true;
      onTransportLoss();
      return;
    }
    fireDisconnect(classifyClose(event));
  };

  const ensureSocket = () => {
    if (socket) return socket;
    const url = buildSocketUrl();
    if (!url) {
      fireDisconnect('shared-disconnected');
      return null;
    }
    try {
      socket = new WebSocket(url.toString());
    } catch {
      socket = null;
      fireDisconnect('shared-disconnected');
      return null;
    }
    socket.onopen = () => {
      if (disposed || !socket || openSent || !initialOpen) return;
      if (typeof isCurrent === 'function' && !isCurrent()) {
        // The account was evicted between the post and the handshake: the open never
        // goes out and the channel dies instead of binding a foreign session.
        closeSocket();
        fireDisconnect('shared-disconnected');
        return;
      }
      openSent = true;
      try {
        socket.send(JSON.stringify(initialOpen));
      } catch {
        closeSocket();
        fireDisconnect('shared-disconnected');
      }
      initialOpen = null;
    };
    socket.onmessage = handleSocketMessage;
    socket.onerror = () => {
      // The close event follows an error in every supported engine; nothing to do here.
    };
    socket.onclose = handleSocketClose;
    return socket;
  };

  const handleAccountEvent = () => {
    if (disposed) return;
    if (typeof isCurrent === 'function' && !isCurrent()) {
      // Account eviction: the channel dies immediately, late callbacks are ignored.
      closeSocket();
      fireDisconnect('shared-disconnected');
    }
  };

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('storage', handleAccountEvent);
    window.addEventListener(BROWSER_ACCOUNT_EVENT, handleAccountEvent);
  }

  const postMessage = (message) => {
    if (disposed) return false;
    if (typeof isCurrent === 'function' && !isCurrent()) {
      handleAccountEvent();
      return false;
    }
    if (typeof message !== 'object' || message === null) return false;
    // Only envelopes for this channel's own native instance ever leave the browser.
    if (message.instanceId !== instanceId) return false;

    if (message.type === 'opencode.open') {
      // A dead transport never reopens: the consumer rebinds with fresh credentials
      // through a new channel instead of replaying anything on a broken one.
      if (socket || openSent || disconnectFired) return false;
      let openLine;
      try {
        openLine = JSON.stringify(message);
      } catch {
        return false;
      }
      if (textEncoder.encode(openLine).length > MAX_OUTBOUND_LINE_BYTES) return false;
      initialOpen = message;
      return Boolean(ensureSocket());
    }

    if (!socket || disconnectFired) return false;

    if (socket.readyState === WebSocket.CONNECTING) {
      // A cancel or revoke while the socket is still connecting ends the lifecycle:
      // close immediately, never queue anything behind the initial open.
      if (message.type === 'opencode.cancel' || message.type === 'opencode.revoke') {
        closeSocket();
        fireDisconnect('shared-disconnected');
      }
      return false;
    }

    if (socket.readyState !== WebSocket.OPEN) return false;

    let line;
    try {
      line = JSON.stringify(message);
    } catch {
      return false;
    }
    const prompt = message.type === 'opencode.apiRequest' && isPromptPost(message);
    const bytes = textEncoder.encode(line).length;
    if (bytes > (prompt ? MAX_PROMPT_LINE_BYTES : MAX_OUTBOUND_LINE_BYTES)) return false;
    if (socket.bufferedAmount + bytes > (prompt ? MAX_PROMPT_LINE_BYTES : MAX_BUFFERED_BYTES)) return false;
    try {
      socket.send(line);
      return true;
    } catch {
      return false;
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('storage', handleAccountEvent);
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, handleAccountEvent);
    }
    initialOpen = null;
    closeSocket();
  };

  return { postMessage, dispose };
}

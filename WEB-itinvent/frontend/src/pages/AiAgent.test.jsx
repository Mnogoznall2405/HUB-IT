import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import AssistantOutlet from '../components/layout/AssistantOutlet';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AiAgent from './AiAgent';
import { readAssistantStartupDraft, resetAssistantStartupDraft } from '../lib/assistantStartupDraft';
import { initializeDesktopBridge } from '../lib/desktopBridge';

const authState = vi.hoisted(() => ({
  user: { id: 7, username: 'admin' },
  loading: false,
}));

const trustedClick = (element) => {
  act(() => {
    Simulate.click(element, { nativeEvent: { isTrusted: true } });
  });
};

const lifecycleRequestIdMatcher = (kind) => expect.stringMatching(new RegExp(`^${kind}_[0-9a-f]{32}$`));

const assistantGrant = Object.freeze({
  grant: 'hubag1.testclaims.testsignature',
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  profile: Object.freeze({
    version: 1,
    provider_id: 'hub',
    default_model: 'auto',
    models: [{ id: 'auto', name: 'HUB Assistant', tool_call: true, attachment: false, context_window: null, max_output_tokens: 8000 }],
    limits: { max_request_bytes: 160000, grant_ttl_seconds: 3600 },
  }),
  employee: Object.freeze({
    username: 'admin',
    display_name: 'Администратор Системы',
    position: 'Системный администратор',
    department: 'ИТ-отдел',
  }),
});

const bindingState = vi.hoisted(() => ({
  sessionGeneration: 4,
  sharedOpenCode: false,
  openCodeHistory: false,
  serverWork: false,
}));

const notices = vi.hoisted(() => ({ notifySuccess: vi.fn(), notifyInfo: vi.fn(), notifyWarning: vi.fn() }));
vi.mock('../contexts/NotificationContext', async (original) => ({ ...await original(), useNotification: () => notices }));

const socketState = vi.hoisted(() => ({ instances: [] }));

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
    socketState.instances.push(this);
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
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  fail(code, reason = '') {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

const assistantApi = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  listAiBots: vi.fn(),
  openAiBotConversation: vi.fn(),
  hasPermission: vi.fn(() => true),
}));

vi.mock('../api/chatDirectory', () => ({ chatDirectoryAPI: assistantApi }));
vi.mock('../lib/chatFeature', () => ({ CHAT_FEATURE_ENABLED: true }));
const chatPageContentProps = vi.hoisted(() => ({ last: null }));

vi.mock('./chat/ChatPageContent', () => ({
  ChatPageContent: (props) => {
    chatPageContentProps.last = props;
    return props.embeddedAssistant ? <div role="log">{props.embeddedConversationId}</div> : null;
  },
}));
vi.mock('../api/http', () => ({
  default: assistantApi,
  API_V1_BASE: '/api/v1',
  apiClient: assistantApi,
}));

const flushAssistantGrant = async () => {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  });
};

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: authState.user,
    loading: authState.loading,
    hasPermission: assistantApi.hasPermission,
  }),
}));

function renderPage(entry = '/ai-agent?mode=local', pageProps = {}) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <AiAgent {...pageProps} />
    </MemoryRouter>,
  );
}

function themedPage(mode, entry = '/ai-agent?mode=local') {
  return (
    <MemoryRouter initialEntries={[entry]}>
      <ThemeProvider theme={createTheme({ palette: { mode } })}>
        <AiAgent />
      </ThemeProvider>
    </MemoryRouter>
  );
}

async function renderSettledPage(entry = '/ai-agent?mode=local', pageProps = {}) {
  const view = renderPage(entry, pageProps);
  await flushAssistantGrant();
  return view;
}

function frameUrl(frame) {
  return new URL(frame.getAttribute('src'), 'https://hub.test');
}

const sessionA = 'ses_0123456789abcdefghijklmnop';
const sessionB = 'ses_1123456789abcdefghijklmnop';
const activeSession = (token, sessionId) => ({ version: 1, type: 'opencode.activeSession', token, sessionId });

// The stock GUI reports its painted composer; the host hands over the (empty) startup draft and
// fades its startup surface out. Returns the handoff the frame received.
async function revealStockGui(frame, token, { text = '', suggestions } = {}) {
  const sent = vi.spyOn(frame.contentWindow, 'postMessage');
  try {
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { version: 1, type: 'opencode.startup', token, phase: 'shell' },
      }));
    });
    const handoff = sent.mock.calls.map(([message]) => message).find((message) => message.type === 'opencode.startupHandoff');
    expect(handoff).toMatchObject({ token, text });
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { version: 1, type: 'opencode.startupHandoffApplied', token, handoffId: handoff.handoffId },
      }));
    });
    await act(() => new Promise((resolve) => { setTimeout(resolve, 400); }));
    if (suggestions) {
      suggestions.push(...sent.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.suggestions'));
    }
    return handoff;
  } finally {
    sent.mockRestore();
  }
}

// The desktop bridge is a module-level singleton that subscribes exactly once to the
// first transport it finds. Replacing the webview object per test would strand that
// subscription on a dead object and silently void every later hostReady/capabilities
// emit, so all tests share one transport object and only the postMessage spy is fresh.
const webviewHost = (() => {
  const listeners = new Set();
  const webview = {
    postMessage: vi.fn(),
    addEventListener: vi.fn((type, listener) => {
      if (type === 'message') listeners.add(listener);
    }),
    removeEventListener: vi.fn((type, listener) => {
      listeners.delete(listener);
    }),
  };
  return { listeners, webview };
})();

function installWebViewHost() {
  const postMessage = vi.fn();
  webviewHost.webview.postMessage = postMessage;
  Object.defineProperty(window, 'chrome', {
    configurable: true,
    value: { webview: webviewHost.webview },
  });
  return { postMessage, listeners: webviewHost.listeners };
}

describe('HUB Assistant host', () => {
  beforeEach(() => {
    authState.user = { id: 7, username: 'admin' };
    authState.loading = false;
    bindingState.sessionGeneration = 4;
    bindingState.sharedOpenCode = false;
    bindingState.openCodeHistory = false;
    bindingState.serverWork = false;
    socketState.instances.length = 0;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    assistantApi.get.mockReset();
    assistantApi.get.mockImplementation(() => Promise.resolve({
      data: {
        hubUserId: Number(authState.user?.id),
        hubUsername: authState.user?.username,
        sessionGeneration: bindingState.sessionGeneration,
        bindingId: `u${Number(authState.user?.id)}:g${bindingState.sessionGeneration}`,
        ...(bindingState.sharedOpenCode ? { sharedOpenCode: true } : {}),
        ...(bindingState.openCodeHistory ? { openCodeHistory: true } : {}),
        ...(bindingState.serverWork ? { serverWork: true } : {}),
      },
    }));
    assistantApi.post.mockReset();
    assistantApi.hasPermission.mockReset().mockReturnValue(true);
    assistantApi.listAiBots.mockReset();
    assistantApi.openAiBotConversation.mockReset();
    assistantApi.post.mockResolvedValue({ data: assistantGrant });
    delete window.chrome;
    resetAssistantStartupDraft();
  });

  it('embeds the GUI in a sandboxed iframe with a fresh 128-bit bridge token', async () => {
    installWebViewHost();
    await renderSettledPage();

    const frame = screen.getByTitle('HUB Assistant');
    const url = frameUrl(frame);
    expect(url.pathname).toBe('/opencode-gui/');
    // The iframe always uses the real brokered bridge; the pre-V3 hubTransport switch is gone
    // from the wire entirely rather than being pinned to a constant.
    expect(url.searchParams.has('hubTransport')).toBe(false);
    expect(url.searchParams.get('hubBridgeToken')).toMatch(/^[0-9a-f]{32}$/);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  });

  it('uses the canonical isolated GUI origin inside the WebView2 host', async () => {
    installWebViewHost();
    await renderSettledPage();

    const frame = screen.getByTitle('HUB Assistant');
    const url = frameUrl(frame);
    expect(url.origin).toBe('https://hub-opencode.local');
    expect(url.pathname).toBe('/opencode-gui/');
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin');
    expect(url.searchParams.get('hubBridgeToken')).toMatch(/^[0-9a-f]{32}$/);
    expect(url.searchParams.get('hubUserKey')).toBe('u7');
    expect(url.searchParams.has('sessionGeneration')).toBe(false);
  });

  it('passes the light portal theme without exposing the GUI to portal storage', async () => {
    localStorage.removeItem('opencode-color-scheme');
    installWebViewHost();
    const canonical = render(themedPage('light'));
    await flushAssistantGrant();

    const canonicalUrl = frameUrl(screen.getByTitle('HUB Assistant'));
    expect(canonicalUrl.origin).toBe('https://hub-opencode.local');
    expect(canonicalUrl.searchParams.get('color-scheme')).toBe('light');
    // The canonical frame is cross-origin: portal storage never reaches it, so nothing is written.
    expect(localStorage.getItem('opencode-color-scheme')).toBeNull();
    canonical.unmount();
    localStorage.removeItem('opencode-color-scheme');
  });

  it('passes the dark portal theme as the GUI boot color scheme', async () => {
    installWebViewHost();
    const view = render(themedPage('dark'));
    await flushAssistantGrant();

    const url = frameUrl(screen.getByTitle('HUB Assistant'));
    expect(url.origin).toBe('https://hub-opencode.local');
    expect(url.searchParams.get('color-scheme')).toBe('dark');
    view.unmount();

  });

  it('keeps the color scheme when a connection retry reloads the frame', async () => {
    const host = installWebViewHost();
    render(themedPage('dark'));
    await flushAssistantGrant();

    const firstToken = frameUrl(screen.getByTitle('HUB Assistant')).searchParams.get('hubBridgeToken');
    const open = host.postMessage.mock.calls.map(([message]) => message).find((message) => message.type === 'opencode.open');
    act(() => host.listeners.forEach((handler) => handler({
      data: { version: 1, type: 'opencode.error', requestId: open.requestId, code: 'relay-start-failed', message: 'start failed' },
    })));
    fireEvent.click(screen.getByRole('button', { name: 'Повторить подключение' }));
    await flushAssistantGrant();

    const url = frameUrl(screen.getByTitle('HUB Assistant'));
    expect(url.searchParams.get('hubBridgeToken')).not.toBe(firstToken);
    expect(url.searchParams.get('color-scheme')).toBe('dark');
  });

  it('reloads the frame with a fresh token and the new scheme when the portal theme toggles', async () => {
    const host = installWebViewHost();
    const view = render(themedPage('light'));
    await flushAssistantGrant();

    const firstFrame = screen.getByTitle('HUB Assistant');
    const firstUrl = frameUrl(firstFrame);
    const firstToken = firstUrl.searchParams.get('hubBridgeToken');
    expect(firstUrl.searchParams.get('color-scheme')).toBe('light');

    view.rerender(themedPage('dark'));
    await flushAssistantGrant();

    const secondFrame = screen.getByTitle('HUB Assistant');
    const secondUrl = frameUrl(secondFrame);
    expect(secondFrame).not.toBe(firstFrame);
    expect(secondUrl.searchParams.get('color-scheme')).toBe('dark');
    expect(secondUrl.searchParams.get('hubBridgeToken')).toMatch(/^[0-9a-f]{32}$/);
    expect(secondUrl.searchParams.get('hubBridgeToken')).not.toBe(firstToken);
    expect(secondUrl.searchParams.get('hubUserKey')).toBe('u7');
    // The reload keeps the exact single-revoke lifecycle of a manual retry.
    const revokes = host.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'opencode.revoke');
    expect(revokes).toEqual([
      expect.objectContaining({ type: 'opencode.revoke', instanceId: firstToken }),
    ]);
  });

  it.each(['/ai-agent', '/ai-agent?mode=shared', '/ai-agent?replyConversation=1&replyMessage=2'])(
    'does not query the former chat or mint a grant without sandbox access at %s', async entry => {
      assistantApi.hasPermission.mockImplementation(permission => permission !== 'chat.ai.sandbox');
      await renderSettledPage(entry);
      expect(screen.getByText('OpenCode недоступен')).toBeVisible();
      expect(assistantApi.listAiBots).not.toHaveBeenCalled();
      expect(assistantApi.openAiBotConversation).not.toHaveBeenCalled();
      expect(assistantApi.get).not.toHaveBeenCalled();
      expect(assistantApi.post).not.toHaveBeenCalled();
    },
  );

  it('ignores the removed hubTransport=mock query parameter completely', async () => {
    installWebViewHost();
    await renderSettledPage('/ai-agent?hubTransport=mock&mode=local');

    const frame = screen.getByTitle('HUB Assistant');
    const url = frameUrl(frame);
    expect(url.searchParams.has('hubTransport')).toBe(false);
    expect(url.searchParams.get('hubBridgeToken')).toMatch(/^[0-9a-f]{32}$/);
    expect(screen.queryByText('MOCK')).not.toBeInTheDocument();
    expect(screen.queryByText(/mock backend/i)).not.toBeInTheDocument();
  });

  it('passes only server-issued generation evidence to the native WebView2 host', async () => {
    authState.user = { id: 7, username: 'admin', sessionGeneration: 0 };
    bindingState.sessionGeneration = 281474976710655;
    const host = installWebViewHost();
    await renderSettledPage();

    const frame = screen.getByTitle('HUB Assistant');
    const token = frameUrl(frame).searchParams.get('hubBridgeToken');
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: {
          version: 1,
          type: 'opencode.hello',
          token,
          transport: 'bridge',
        },
      }));
    });
    await flushAssistantGrant();

    expect(assistantApi.post).toHaveBeenCalledWith(
      '/assistant/grant',
      { binding_id: 'u7:g281474976710655' },
      { signal: expect.any(AbortSignal) },
    );
    expect(host.postMessage).toHaveBeenCalledWith({
      version: 1,
      type: 'opencode.open',
      requestId: lifecycleRequestIdMatcher('open'),
      instanceId: token,
      user: {
        hubUserId: 7,
        hubUsername: 'admin',
        sessionGeneration: 281474976710655,
      },
      assistantGrant,
    });
    expect(host.postMessage.mock.calls[0][0]).not.toHaveProperty('token');
    expect(frame.contentWindow).toBeTruthy();
  });

  it('does not render persistent checkpoint chrome around the embedded GUI', async () => {
    installWebViewHost();
    await renderSettledPage();
    const frame = screen.getByTitle('HUB Assistant');
    await revealStockGui(frame, frameUrl(frame).searchParams.get('hubBridgeToken'));

    expect(screen.queryByRole('button', { name: /Обновить/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'HUB Assistant' })).not.toBeInTheDocument();
  });

  it('shows verified Desktop drafts beside OpenCode without accepting decisions from the frame', async () => {
    const host = installWebViewHost();
    localStorage.setItem('user', JSON.stringify(authState.user));
    assistantApi.post.mockResolvedValueOnce({ data: { ...assistantGrant, inline_actions: true } });
    const view = await renderSettledPage();
    const frame = screen.getByTitle('HUB Assistant');
    const token = frameUrl(frame).searchParams.get('hubBridgeToken');
    const fromFrame = (data) => act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data })));
    fromFrame({ version: 1, type: 'opencode.hello', token, transport: 'bridge' });
    await flushAssistantGrant();
    const [open] = host.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.open');
    const link = { id: 'a', conversation_id: 'corp', message_id: 'm', action_type: 'itinvent.consumable.consume' };
    const card = { ...link, status: 'pending', expires_at: '2099-01-01T00:00:00Z', preview: { title: 'Картридж TN-54', qty: 1 } };
    let pending = false;
    const get = assistantApi.get.getMockImplementation();
    assistantApi.get.mockImplementation((url, options) => {
      if (url === '/chat/ai/actions/desktop') {
        expect(options.params.binding_id).toBe('u7:g4');
        // A session-scoped request is answered with the backend scope attestation header,
        // exactly as production does; the API layer refuses unscoped replies otherwise.
        const headers = options.params.opencode_session_id !== undefined ? { 'x-hub-action-scope': 'opencode' } : {};
        return { data: { items: pending ? [link] : [] }, headers };
      }
      if (url === '/chat/conversations/corp/messages/hydrate') {
        return { data: { items: [{ message_id: 'm', action_card: card }] } };
      }
      return get(url, options);
    });
    act(() => host.listeners.forEach((handler) => handler({ data: {
      version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null,
    } })));
    await revealStockGui(frame, token);
    // Inline actions are scoped to a validated active session only: the frame must
    // report one before any draft surface can render (spec'd unscoped-fallback ban).
    fromFrame(activeSession(token, `ses_${'a'.repeat(26)}`));
    pending = true;
    window.dispatchEvent(new CustomEvent('chat-ws-snapshot'));
    window.dispatchEvent(new CustomEvent('chat-ws-message-created', { detail: { payload: { action_card: { id: 'fake' } } } }));
    const button = await screen.findByRole('button', { name: 'Списать 1 шт.' }, { timeout: 10000 });
    expect(screen.getByText('Картридж TN-54')).toBeVisible();
    assistantApi.post.mockClear();
    fromFrame({ version: 1, type: 'opencode.confirm', token, actionId: 'a' });
    fireEvent.click(button);
    expect(assistantApi.post).not.toHaveBeenCalled();
    assistantApi.post.mockImplementationOnce(() => {
      pending = false;
      return { data: { ...card, status: 'confirmed', result: { qty_new: 3 } } };
    });
    trustedClick(button);
    await flushAssistantGrant();
    expect(assistantApi.post).toHaveBeenCalledTimes(1);
    expect(assistantApi.post).toHaveBeenCalledWith('/chat/ai/actions/a/confirm', {});
    expect(screen.queryByRole('button', { name: 'Списать 1 шт.' })).not.toBeInTheDocument();
    expect(screen.getByText(/Выполнено/)).toBeVisible();
    expect(frame).toBeInTheDocument();
    view.unmount();
    localStorage.removeItem('user');
  }, 15000);

  it('scopes verified Desktop drafts to the reported tab and refuses an unscoped response', async () => {
    const host = installWebViewHost();
    localStorage.setItem('user', JSON.stringify(authState.user));
    assistantApi.post.mockResolvedValueOnce({ data: { ...assistantGrant, inline_actions: true } });
    const view = await renderSettledPage();
    try {
      const frame = screen.getByTitle('HUB Assistant');
      const token = frameUrl(frame).searchParams.get('hubBridgeToken');
      const fromFrame = (data) => act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data })));
      fromFrame(activeSession(token, null));
      fromFrame({ version: 1, type: 'opencode.hello', token, transport: 'bridge' });
      await flushAssistantGrant();
      const [open] = host.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.open');
      const link = { id: 'a', conversation_id: 'corp', message_id: 'm', action_type: 'itinvent.consumable.consume' };
      const card = { ...link, status: 'pending', expires_at: '2099-01-01T00:00:00Z', preview: { title: 'Картридж TN-54', qty: 1 } };
      const scopes = [];
      const get = assistantApi.get.getMockImplementation();
      assistantApi.get.mockImplementation((url, options) => {
        if (url === '/chat/ai/actions/desktop') {
          const scope = options.params.opencode_session_id;
          scopes.push(scope);
          // A legacy backend still returns all drafts, even when asked for session B.
          const headers = scope === sessionA ? { 'x-hub-action-scope': 'opencode' } : {};
          return { data: { items: [link] }, headers };
        }
        if (url === '/chat/conversations/corp/messages/hydrate') {
          return { data: { items: [{ message_id: 'm', action_card: card }] } };
        }
        return get(url, options);
      });
      act(() => host.listeners.forEach((handler) => handler({ data: {
        version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null,
      } })));
      await revealStockGui(frame, token);
      expect(scopes).toEqual([]);
      fromFrame(activeSession(token, sessionA));
      expect(await screen.findByText('Картридж TN-54', {}, { timeout: 10000 })).toBeVisible();
      expect(scopes).toEqual([sessionA]);
      fromFrame(activeSession(token, null));
      expect(screen.queryByText('Картридж TN-54')).not.toBeInTheDocument();
      expect(scopes).toEqual([sessionA]);
      fromFrame(activeSession(token, sessionB));
      expect(await screen.findByText('Не удалось обновить карточки.')).toBeVisible();
      expect(screen.queryByText('Картридж TN-54')).not.toBeInTheDocument();
      expect(scopes).toEqual([sessionA, sessionB]);
      fromFrame(activeSession(token, sessionA));
      expect(await screen.findByText('Картридж TN-54')).toBeVisible();
      expect(scopes).toEqual([sessionA, sessionB, sessionA]);
    } finally {
      view.unmount();
      localStorage.removeItem('user');
    }
  }, 15000);

  it('takes web targets only from the current native instance and never replies to synthetic clicks', async () => {
    const host = installWebViewHost();
    const view = await renderSettledPage();
    const frame = screen.getByTitle('HUB Assistant');
    const instanceId = frameUrl(frame).searchParams.get('hubBridgeToken');
    const native = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    const fromFrame = (data) => act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data })));
    fromFrame({ version: 1, type: 'opencode.hello', token: instanceId, transport: 'bridge' });
    await flushAssistantGrant();
    const [open] = host.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.open');
    native({ version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null });
    await revealStockGui(frame, instanceId);

    const first = {
      version: 1, type: 'opencode.webPermission', instanceId,
      sessionId: 'ses_0123456789abcdefghijklmnop', permissionRequestId: 'per_0123456789abcdefghijklmnop',
      action: 'websearch', target: 'official .NET documentation',
    };
    const second = {
      ...first, permissionRequestId: 'per_1123456789abcdefghijklmnop',
      action: 'webfetch', target: 'https://docs.example.test/reference',
    };
    fromFrame(first);
    fromFrame({ ...first, token: instanceId, type: 'opencode.permissionReply', decision: 'once' });
    native({ ...first, instanceId: '0'.repeat(32) });
    expect(screen.queryByRole('region', { name: 'Подтверждение веб-запроса' })).not.toBeInTheDocument();
    native(first);
    native(second);
    expect(screen.getByText(first.target)).toHaveFocus();
    expect(screen.queryByText(second.target)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Разрешить один раз' }));
    fireEvent.click(screen.getByRole('button', { name: 'Отклонить' }));
    expect(host.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'opencode.permissionReply' }));
    native({ ...first, action: null, target: null });
    expect(screen.getByText(second.target)).toHaveFocus();
    native({
      version: 1, type: 'opencode.webPermissionSnapshot', instanceId,
      sessionId: 'ses_1123456789abcdefghijklmnop', pending: [],
    });
    expect(screen.getByText(second.target)).toBeInTheDocument();
    native({
      version: 1, type: 'opencode.webPermissionSnapshot', instanceId, sessionId: second.sessionId, pending: [],
    });
    expect(screen.queryByText(second.target)).not.toBeInTheDocument();
    expect(frame).toHaveFocus();
    authState.user = { id: 8, username: 'another-employee' };
    view.rerender(<MemoryRouter initialEntries={['/ai-agent?mode=local']}><AiAgent /></MemoryRouter>);
    native(second);
    expect(screen.queryByText(second.target)).not.toBeInTheDocument();
    await flushAssistantGrant();
  });

  it('isolates web targets while switching tabs without replacing a pending native reply', async () => {
    const host = installWebViewHost();
    const view = await renderSettledPage();
    const frame = screen.getByTitle('HUB Assistant');
    const instanceId = frameUrl(frame).searchParams.get('hubBridgeToken');
    const native = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    const fromFrame = (data, source = frame.contentWindow) => act(() => window.dispatchEvent(new MessageEvent('message', { source, data })));
    const show = (id) => fromFrame(activeSession(instanceId, id));
    show(null);
    fromFrame({ version: 1, type: 'opencode.hello', token: instanceId, transport: 'bridge' });
    await flushAssistantGrant();
    const [open] = host.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.open');
    native({ version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null });
    await revealStockGui(frame, instanceId);
    const first = {
      version: 1, type: 'opencode.webPermission', instanceId, sessionId: sessionA,
      permissionRequestId: 'per_0123456789abcdefghijklmnop', action: 'websearch', target: 'first public query',
    };
    const second = {
      ...first, sessionId: sessionB, permissionRequestId: 'per_1123456789abcdefghijklmnop', target: 'second public query',
    };
    const replies = () => host.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.permissionReply');
    const allow = () => screen.getByRole('button', { name: 'Разрешить один раз' });
    native(first);
    native(second);
    expect(screen.queryByRole('region', { name: 'Подтверждение веб-запроса' })).not.toBeInTheDocument();
    show(sessionA);
    expect(screen.getByText(first.target)).toHaveFocus();
    expect(screen.queryByText(second.target)).not.toBeInTheDocument();
    expect(screen.queryByText(/Ожидают подтверждения/)).not.toBeInTheDocument();
    fromFrame(activeSession('0'.repeat(32), sessionB));
    fromFrame({ ...activeSession(instanceId, sessionB), extra: true });
    show('ses_invalid');
    fromFrame(activeSession(instanceId, sessionB), window);
    expect(screen.getByText(first.target)).toHaveFocus();
    fireEvent.click(allow());
    show(sessionB);
    expect(screen.getByText(second.target)).toHaveFocus();
    expect(screen.queryByText(first.target)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Отклонить' }));
    show(sessionA);
    expect(screen.getByText(first.target)).toHaveFocus();
    expect(replies()).toHaveLength(0);

    vi.useFakeTimers();
    try {
      trustedClick(allow());
      show(sessionB);
      expect(allow()).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Отклонить' })).toBeDisabled();
      expect(screen.queryByText(/Отправляем решение/)).not.toBeInTheDocument();
      expect(replies()).toEqual([expect.objectContaining({ sessionId: sessionA, permissionRequestId: first.permissionRequestId })]);
      act(() => vi.advanceTimersByTime(20000));
      expect(allow()).toBeEnabled();
      expect(screen.queryByText(/Не удалось отправить решение/)).not.toBeInTheDocument();
      show(sessionA);
      expect(screen.getByRole('status')).toHaveTextContent('Не удалось отправить решение');
      trustedClick(allow());
      expect(replies()).toHaveLength(2);
      native({ version: 1, type: 'opencode.responseStart', requestId: replies()[1].requestId, status: 204, statusText: 'No Content', headers: {} });
      show(sessionB);
      expect(screen.getByText(second.target)).toBeInTheDocument();
      expect(screen.queryByText(/Веб-запрос разрешён/)).not.toBeInTheDocument();
      trustedClick(allow());
      show(sessionA);
      native({ version: 1, type: 'opencode.responseStart', requestId: replies()[2].requestId, status: 204, statusText: 'No Content', headers: {} });
      expect(screen.queryByText(/Веб-запрос разрешён/)).not.toBeInTheDocument();
      show(sessionB);
      expect(screen.getByRole('status')).toHaveTextContent('Веб-запрос разрешён');
    } finally {
      vi.useRealTimers();
    }
    native(second);
    expect(screen.getByText(second.target)).toBeInTheDocument();
    authState.user = { id: 8, username: 'another-employee' };
    view.rerender(<MemoryRouter initialEntries={['/ai-agent?mode=local']}><AiAgent /></MemoryRouter>);
    await flushAssistantGrant();
    native(second);
    expect(screen.queryByText(second.target)).not.toBeInTheDocument();
  });

  it('rotates the frame token after a same-document iframe reload', async () => {
    installWebViewHost();
    await renderSettledPage();

    const firstFrame = screen.getByTitle('HUB Assistant');
    const firstToken = frameUrl(firstFrame).searchParams.get('hubBridgeToken');
    fireEvent.load(firstFrame);
    expect(frameUrl(screen.getByTitle('HUB Assistant')).searchParams.get('hubBridgeToken')).toBe(firstToken);

    fireEvent.load(firstFrame);
    const secondToken = frameUrl(screen.getByTitle('HUB Assistant')).searchParams.get('hubBridgeToken');
    expect(secondToken).toMatch(/^[0-9a-f]{32}$/);
    expect(secondToken).not.toBe(firstToken);
    await flushAssistantGrant();
  });

  it('revokes the old native instance exactly once on reload before the replacement instance opens', async () => {
    const host = installWebViewHost();
    await renderSettledPage();

    const firstFrame = screen.getByTitle('HUB Assistant');
    const firstToken = frameUrl(firstFrame).searchParams.get('hubBridgeToken');
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: firstFrame.contentWindow,
        data: { version: 1, type: 'opencode.hello', token: firstToken, transport: 'bridge' },
      }));
    });
    await flushAssistantGrant();

    fireEvent.load(firstFrame);
    fireEvent.load(firstFrame);

    const revokes = host.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'opencode.revoke');
    expect(revokes).toEqual([
      {
        version: 1,
        type: 'opencode.revoke',
        requestId: lifecycleRequestIdMatcher('revoke'),
        instanceId: firstToken,
      },
    ]);

    const secondFrame = screen.getByTitle('HUB Assistant');
    const secondToken = frameUrl(secondFrame).searchParams.get('hubBridgeToken');
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: secondFrame.contentWindow,
        data: { version: 1, type: 'opencode.hello', token: secondToken, transport: 'bridge' },
      }));
    });
    await flushAssistantGrant();

    const opens = host.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'opencode.open');
    expect(opens).toHaveLength(2);
    expect(opens[0].instanceId).toBe(firstToken);
    expect(opens[1].instanceId).toBe(secondToken);
    expect(opens[0].requestId).not.toBe(opens[0].instanceId);
    expect(opens[1].requestId).not.toBe(opens[1].instanceId);
    expect(opens[0].requestId).not.toBe(opens[1].requestId);
  });

  it('revokes the old native instance exactly once when the server session generation changes', async () => {
    authState.user = { id: 7, username: 'admin' };
    bindingState.sessionGeneration = 1;
    const host = installWebViewHost();
    await renderSettledPage();

    const firstFrame = screen.getByTitle('HUB Assistant');
    const firstUrl = frameUrl(firstFrame);
    const firstToken = firstUrl.searchParams.get('hubBridgeToken');
    expect(firstUrl.searchParams.get('hubUserKey')).toBe('u7');
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: firstFrame.contentWindow,
        data: { version: 1, type: 'opencode.hello', token: firstToken, transport: 'bridge' },
      }));
    });
    await flushAssistantGrant();

    bindingState.sessionGeneration = 2;
    act(() => {
      window.dispatchEvent(new Event('auth-changed'));
    });
    await flushAssistantGrant();

    const revokes = host.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'opencode.revoke');
    expect(revokes).toEqual([
      expect.objectContaining({
        type: 'opencode.revoke',
        requestId: lifecycleRequestIdMatcher('revoke'),
        instanceId: firstToken,
      }),
    ]);
    const secondUrl = frameUrl(screen.getByTitle('HUB Assistant'));
    expect(secondUrl.searchParams.get('hubBridgeToken')).not.toBe(firstToken);
    expect(secondUrl.searchParams.get('hubUserKey')).toBe('u7');
    expect(secondUrl.searchParams.has('sessionGeneration')).toBe(false);
  });

  it('preserves the current frame on focus for the same session, but replaces it for a new session', async () => {
    installWebViewHost();
    await renderSettledPage();
    const frame = screen.getByTitle('HUB Assistant');

    act(() => window.dispatchEvent(new Event('focus')));
    await flushAssistantGrant();
    expect(screen.getByTitle('HUB Assistant')).toBe(frame);

    bindingState.sessionGeneration = 5;
    act(() => window.dispatchEvent(new Event('focus')));
    await flushAssistantGrant();
    expect(screen.getByTitle('HUB Assistant')).not.toBe(frame);
  });

  it('does not open the old frame with a grant if the session changes between attestation and issuance', async () => {
    const host = installWebViewHost();
    let rejectGrant;
    assistantApi.post.mockImplementationOnce(() => new Promise((resolve, reject) => { rejectGrant = reject; }));
    await renderSettledPage();
    const frame = screen.getByTitle('HUB Assistant');
    const instanceId = frameUrl(frame).searchParams.get('hubBridgeToken');
    // The grant issuance for the attested generation is still in flight when the server-side
    // session rotates; the stale-generation request is what the 409 rejection answers.
    bindingState.sessionGeneration = 5;

    act(() => {
      rejectGrant({ response: { status: 409 } });
    });
    await flushAssistantGrant();

    const staleOpens = host.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'opencode.open' && message.instanceId === instanceId);
    expect(staleOpens).toHaveLength(0);
    expect(frameUrl(screen.getByTitle('HUB Assistant')).searchParams.get('hubBridgeToken')).not.toBe(instanceId);
  });

  it('does not attribute a settled approval notice to the next queued request', async () => {
    const host = installWebViewHost();
    await renderSettledPage();
    const frame = screen.getByTitle('HUB Assistant');
    const instanceId = frameUrl(frame).searchParams.get('hubBridgeToken');
    const native = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { version: 1, type: 'opencode.hello', token: instanceId, transport: 'bridge' },
      }));
    });
    await flushAssistantGrant();
    const [open] = host.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.open');
    native({ version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null });
    await revealStockGui(frame, instanceId);
    const first = {
      version: 1, type: 'opencode.webPermission', instanceId,
      sessionId: 'ses_0123456789abcdefghijklmnop', permissionRequestId: 'per_0123456789abcdefghijklmnop',
      action: 'websearch', target: 'first public query',
    };
    const second = { ...first, permissionRequestId: 'per_1123456789abcdefghijklmnop', target: 'second public query' };
    native(first);
    native(second);
    expect(screen.getByRole('status')).toHaveTextContent('Требуется подтверждение веб-запроса');

    trustedClick(screen.getByRole('button', { name: 'Разрешить один раз' }));
    expect(screen.getByRole('status')).toHaveTextContent('Отправляем решение');
    expect(screen.getByRole('progressbar', { name: 'Отправляем решение' })).toBeInTheDocument();
    const reply = host.postMessage.mock.calls.map(([message]) => message).find((message) => message.type === 'opencode.permissionReply');
    native({ version: 1, type: 'opencode.responseStart', requestId: reply.requestId, status: 204, statusText: 'No Content', headers: {} });

    expect(screen.getByText(second.target)).toBeInTheDocument();
    expect(screen.queryByText(/Веб-запрос разрешён/)).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Требуется подтверждение веб-запроса');
  });

  it('marks an unacknowledged permission decision as retryable after the timeout', async () => {
    const host = installWebViewHost();
    await renderSettledPage();
    const frame = screen.getByTitle('HUB Assistant');
    const instanceId = frameUrl(frame).searchParams.get('hubBridgeToken');
    const native = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { version: 1, type: 'opencode.hello', token: instanceId, transport: 'bridge' },
      }));
    });
    await flushAssistantGrant();
    const [open] = host.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.open');
    native({ version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null });
    await revealStockGui(frame, instanceId);
    native({
      version: 1, type: 'opencode.webPermission', instanceId,
      sessionId: 'ses_0123456789abcdefghijklmnop', permissionRequestId: 'per_0123456789abcdefghijklmnop',
      action: 'websearch', target: 'public query',
    });

    vi.useFakeTimers();
    try {
      trustedClick(screen.getByRole('button', { name: 'Разрешить один раз' }));
      expect(screen.getByRole('button', { name: 'Разрешить один раз' })).toBeDisabled();
      act(() => vi.advanceTimersByTime(20000));
      expect(screen.getByRole('status')).toHaveTextContent('Не удалось отправить решение');
      expect(screen.getByRole('button', { name: 'Разрешить один раз' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recreates the assistant after automatic recovery from a transient binding failure', async () => {
    installWebViewHost();
    vi.useFakeTimers();
    try {
      assistantApi.get.mockRejectedValueOnce(Object.assign(new Error('network down'), { response: undefined }));
      renderPage();
      await act(async () => {
        for (let index = 0; index < 6; index += 1) await Promise.resolve();
      });
      expect(screen.getByText('Соединение с сервером прервано')).toBeInTheDocument();
      expect(screen.queryByTitle('HUB Assistant')).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        for (let index = 0; index < 6; index += 1) await Promise.resolve();
      });
      expect(screen.getByTitle('HUB Assistant')).toBeInTheDocument();
      expect(screen.queryByText('Соединение с сервером прервано')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not mount when the server omits an authoritative generation', async () => {
    installWebViewHost();
    bindingState.sessionGeneration = null;
    await renderSettledPage();

    expect(screen.queryByTitle('HUB Assistant')).not.toBeInTheDocument();
    expect(screen.getByText('HUB Assistant недоступен')).toBeInTheDocument();
  });

  it('does not embed the runtime when the authenticated user identity is unavailable', () => {
    authState.user = null;
    renderPage();

    expect(screen.queryByTitle('HUB Assistant')).not.toBeInTheDocument();
    expect(screen.getByText('HUB Assistant недоступен')).toBeInTheDocument();
    expect(screen.getByText(/Войдите в HUB/i)).toBeInTheDocument();
  });

  it('does not embed the runtime when the user has no numeric native binding id', async () => {
    authState.user = { id: 'not-a-number', username: 'admin' };
    await renderSettledPage();

    expect(screen.queryByTitle('HUB Assistant')).not.toBeInTheDocument();
    expect(screen.getByText('HUB Assistant недоступен')).toBeInTheDocument();
    expect(screen.getByText(/Войдите повторно/i)).toBeInTheDocument();
  });
  describe('startup surface', () => {
    const startFrame = async (host) => {
      const frame = screen.getByTitle('HUB Assistant');
      const token = frameUrl(frame).searchParams.get('hubBridgeToken');
      const fromFrame = (data) => act(() => {
        window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { version: 1, token, ...data } }));
      });
      const native = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
      const open = host.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.open').at(-1);
      return { frame, token, fromFrame, native, open };
    };
    const framePosts = (spy, type) => spy.mock.calls.map(([message]) => message).filter((message) => message.type === type);
    const progress = (open, overrides = {}) => ({
      version: 1, type: 'opencode.packageProgress', requestId: open.requestId,
      stage: 'download', receivedBytes: 64 * 1024 ** 2, totalBytes: 256 * 1024 ** 2, ...overrides,
    });
    const packageResult = (open, code = 'agent-package-ready') => ({
      version: 1, type: 'opencode.error', requestId: open.requestId, code, message: 'Desktop only',
    });
    const packageStatus = (open, overrides = {}) => ({
      version: 1, type: 'opencode.packageStatus', requestId: open.requestId,
      agentInstalled: false, ocrInstalled: false, agentBytes: 128 * 1024 ** 2, ocrBytes: 256 * 1024 ** 2, ...overrides,
    });
    const opens = (host) => framePosts(host.postMessage, 'opencode.open');

    it('installs the assistant first, then OCR from the open chat without another install', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const { open, native } = await startFrame(host);
      native(packageStatus(open));
      native(packageResult(open, 'agent-package-required'));
      trustedClick(screen.getByRole('button', { name: /Скачать ассистента/ }));
      await flushAssistantGrant();
      const agent = opens(host)[1];
      native(packageStatus(agent));
      native(packageResult(agent));
      await flushAssistantGrant();
      const chat = await startFrame(host);
      native(packageStatus(chat.open, { agentInstalled: true }));
      native({ version: 1, type: 'opencode.openResult', requestId: chat.open.requestId, status: 'bound', workingDirectory: null });
      await revealStockGui(chat.frame, chat.token);
      trustedClick(screen.getByRole('button', { name: /Скачать OCR/ }));
      await flushAssistantGrant();
      const [ocr] = framePosts(host.postMessage, 'opencode.installOcr');
      expect(ocr).toMatchObject({ instanceId: chat.token, grant: expect.any(String) });
      native(progress(ocr, { component: 'ocr' }));
      expect(screen.getByRole('progressbar', { name: 'Загрузка OCR' })).toHaveAttribute('aria-valuenow', '25');
      native(packageResult(ocr));
      expect(screen.getByTitle('HUB Assistant')).toBe(chat.frame);
      expect(screen.getByText(/OCR установлен/)).toBeVisible();
      expect(screen.queryByRole('button', { name: /Скачать OCR/ })).toBeNull();
      expect(opens(host).map((message) => message.installPackage)).toEqual([undefined, 'agent', undefined]);
    });

    it('waits for trusted choices, installs OCR first and then the assistant, preserving the editable draft', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const { open, native, fromFrame } = await startFrame(host);
      expect(open).not.toHaveProperty('installPackage');
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'текст до установки' } });
      native(packageStatus(open));
      fromFrame({ type: 'opencode.startup', phase: 'shell' });
      native(packageResult(open, 'agent-package-required'));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByTestId('assistant-startup')).toHaveTextContent(/OCR.*скан.*необязателен/);
      const agent = screen.getByRole('button', { name: /Скачать ассистента.*128 МБ/ });
      const ocr = screen.getByRole('button', { name: /Скачать OCR.*256 МБ/ });
      fireEvent.click(agent);
      fireEvent.click(ocr);
      fromFrame({ type: 'opencode.hello', transport: 'bridge', installPackage: 'ocr' });
      await flushAssistantGrant();
      expect(assistantApi.post).toHaveBeenCalledOnce();
      assistantApi.post.mockResolvedValueOnce({ data: { ...assistantGrant, grant: 'hubag1.nextclaims.nextsignature' } });
      trustedClick(ocr);
      await flushAssistantGrant();
      const installOcr = opens(host)[1];
      expect(installOcr).toMatchObject({ installPackage: 'ocr', assistantGrant: { grant: 'hubag1.nextclaims.nextsignature' } });
      expect(installOcr.requestId).not.toBe(open.requestId);
      native(packageStatus(installOcr));
      native(progress(installOcr, { component: 'ocr' }));
      expect(screen.getByRole('progressbar', { name: 'Загрузка OCR' })).toHaveAttribute('aria-valuenow', '25');
      expect(screen.getByRole('textbox')).toHaveValue('текст до установки');
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'новый текст' } });
      native(packageResult(installOcr));
      await flushAssistantGrant();
      const check = opens(host)[2];
      expect(check).not.toHaveProperty('installPackage');
      native(packageStatus(check, { ocrInstalled: true }));
      native(packageResult(check, 'agent-package-required'));
      expect(screen.queryByRole('button', { name: /Скачать OCR/ })).toBeNull();
      trustedClick(screen.getByRole('button', { name: /Скачать ассистента/ }));
      await flushAssistantGrant();
      const installAgent = opens(host)[3];
      native(packageStatus(installAgent, { ocrInstalled: true }));
      native(packageResult(installAgent));
      await flushAssistantGrant();
      expect(opens(host).map((message) => message.installPackage)).toEqual([undefined, 'ocr', undefined, 'agent', undefined]);
      const ready = await startFrame(host);
      native(packageStatus(ready.open, { agentInstalled: true, ocrInstalled: true }));
      native({ version: 1, type: 'opencode.openResult', requestId: ready.open.requestId, status: 'bound', workingDirectory: null });
      await revealStockGui(ready.frame, ready.token, { text: 'новый текст' });
      expect(screen.queryByRole('button', { name: /Скачать OCR/ })).toBeNull();
    });

    it('installs the assistant and opens chat without offering unavailable OCR', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const { open, native } = await startFrame(host);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'черновик' } });
      native(packageStatus(open, { ocrBytes: 0 }));
      native(packageResult(open, 'agent-package-required'));
      expect(screen.getByTestId('assistant-startup')).toHaveTextContent('OCR недоступен');
      expect(screen.queryByRole('button', { name: /Скачать OCR/ })).toBeNull();

      trustedClick(screen.getByRole('button', { name: /Скачать ассистента/ }));
      await flushAssistantGrant();
      const install = opens(host)[1];
      expect(install.installPackage).toBe('agent');
      native(packageStatus(install, { ocrBytes: 0 }));
      native(packageResult(install));
      await flushAssistantGrant();

      const ready = await startFrame(host);
      native(packageStatus(ready.open, { agentInstalled: true, ocrBytes: 0 }));
      native({ version: 1, type: 'opencode.openResult', requestId: ready.open.requestId, status: 'bound', workingDirectory: null });
      await revealStockGui(ready.frame, ready.token, { text: 'черновик' });
      expect(ready.frame).not.toHaveAttribute('inert');
      expect(screen.queryByTestId('assistant-startup')).toBeNull();
      expect(screen.queryByText('Для сканов')).toBeNull();
      expect(screen.queryByRole('button', { name: /Скачать OCR/ })).toBeNull();
    });

    it('keeps the active composer across OCR failure, cancellation, late completion and unsupported hosts', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const { native, frame, token, open } = await startFrame(host);
      native(packageStatus(open, { agentInstalled: true }));
      native({ version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null });
      await revealStockGui(frame, token);
      expect(screen.queryByTestId('assistant-startup')).toBeNull();
      const ocr = screen.getByRole('button', { name: /Скачать OCR.*256 МБ/ });
      act(() => ocr.focus());
      expect(ocr).toHaveFocus();
      fireEvent.click(ocr);
      await flushAssistantGrant();
      expect(opens(host)).toHaveLength(1);
      trustedClick(ocr);
      await flushAssistantGrant();
      const installs = () => framePosts(host.postMessage, 'opencode.installOcr');
      expect(installs()).toHaveLength(1);
      const [install] = installs();
      native(packageResult(install, 'agent-package-failed'));
      native(packageResult(install));
      expect(screen.getByRole('alert')).toHaveTextContent('Не удалось установить OCR');
      trustedClick(screen.getByRole('button', { name: /Скачать OCR/ }));
      await flushAssistantGrant();
      const retry = installs()[1];
      expect(retry.requestId).not.toBe(install.requestId);
      native(progress(install, { component: 'ocr' }));
      expect(screen.queryByRole('progressbar')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Отменить загрузку OCR' }));
      expect(framePosts(host.postMessage, 'opencode.cancel').at(-1)).toMatchObject({ targetRequestId: retry.requestId });
      native(packageResult(retry));
      trustedClick(screen.getByRole('button', { name: /Скачать OCR/ }));
      await flushAssistantGrant();
      native(packageResult(installs()[2], 'bridge-message-invalid'));
      expect(screen.getByText(/обновите HUB Desktop/)).toBeVisible();
      expect(screen.getByTitle('HUB Assistant')).toBe(frame);
      expect(opens(host)).toHaveLength(1);
      expect(framePosts(host.postMessage, 'opencode.revoke')).toHaveLength(0);
    });

    it('spends the agent choice even when installation is cancelled and the host reports success late', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const { native, open } = await startFrame(host);
      native(packageStatus(open));
      native(packageResult(open, 'agent-package-required'));
      trustedClick(screen.getByRole('button', { name: /Скачать ассистента/ }));
      await flushAssistantGrant();
      const install = opens(host)[1];
      native(packageStatus(install));
      native(progress(install, { component: 'agent', totalBytes: 128 * 1024 ** 2 }));
      expect(screen.getByRole('progressbar', { name: 'Загрузка ассистента' })).toHaveAttribute('aria-valuenow', '50');
      fireEvent.click(screen.getByRole('button', { name: 'Остановить запуск' }));
      fireEvent.click(screen.getByRole('button', { name: 'Запустить снова' }));
      await flushAssistantGrant();
      native(packageResult(install));
      await flushAssistantGrant();
      expect(opens(host).map((message) => message.installPackage)).toEqual([undefined, 'agent', undefined]);
      expect(screen.queryByRole('progressbar')).toBeNull();
    });

    it('shows native package progress in place and hands the draft only to a freshly authorized replacement', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const first = await startFrame(host);
      const surface = screen.getByTestId('assistant-startup');
      const draft = within(surface).getByRole('textbox');
      first.fromFrame(progress(first.open));
      first.fromFrame(packageResult(first.open));
      expect(within(surface).queryByRole('progressbar')).toBeNull();
      expect(screen.getByTitle('HUB Assistant')).toBe(first.frame);

      const sent = vi.spyOn(first.frame.contentWindow, 'postMessage');
      first.native(progress(first.open, { stage: 'waiting', receivedBytes: 0 }));
      expect(surface).toHaveTextContent(/Ожидаем/);
      first.native(progress(first.open));
      expect(within(surface).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
      expect(surface).toHaveTextContent(/ассистент.*OCR.*один раз/i);
      expect(surface).toHaveTextContent('64 МБ из 256 МБ');
      fireEvent.change(draft, { target: { value: 'распознать документ' } });
      first.fromFrame({ type: 'opencode.startup', phase: 'shell' });
      expect(first.frame).toHaveAttribute('inert');
      expect(draft).not.toHaveAttribute('readonly');
      first.native(progress(first.open, { stage: 'extract', receivedBytes: 256 * 1024 ** 2 }));
      expect(surface).toHaveTextContent(/Распаковываем/);
      const nextGrant = { ...assistantGrant, grant: 'hubag1.nextclaims.nextsignature' };
      assistantApi.post.mockResolvedValueOnce({ data: nextGrant });
      first.native(packageResult(first.open));
      await flushAssistantGrant();
      expect(sent).not.toHaveBeenCalled();
      sent.mockRestore();

      const second = await startFrame(host);
      expect(second.token).not.toBe(first.token);
      expect(second.open.requestId).not.toBe(first.open.requestId);
      expect(second.open.assistantGrant.grant).toBe(nextGrant.grant);
      expect(assistantApi.post).toHaveBeenLastCalledWith('/assistant/grant', { binding_id: 'u7:g4' }, expect.anything());
      expect(screen.getByTestId('assistant-startup')).toBe(surface);
      expect(within(surface).queryByRole('progressbar')).toBeNull();
      expect(screen.getByRole('textbox')).toHaveValue('распознать документ');
      second.native(packageResult(first.open));
      second.native({ version: 1, type: 'opencode.openResult', requestId: second.open.requestId, status: 'bound', workingDirectory: null });
      await revealStockGui(second.frame, second.token, { text: 'распознать документ' });
      expect(assistantApi.post).toHaveBeenCalledTimes(2);
    });

    it('stops after one automatic package restart and still allows a normal manual retry', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const first = await startFrame(host);
      first.native(progress(first.open));
      first.native(packageResult(first.open));
      await flushAssistantGrant();
      const second = await startFrame(host);
      second.native(progress(second.open));
      second.native(packageResult(second.open));
      await flushAssistantGrant();
      expect(assistantApi.post).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('alert')).toHaveTextContent(/Не удалось загрузить или установить/);
      expect(screen.queryByRole('progressbar')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Повторить подключение' }));
      await flushAssistantGrant();
      const third = await startFrame(host);
      expect(third.open.requestId).not.toBe(second.open.requestId);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('recovers a draft acknowledged by an early shell even if package setup fails before progress', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const first = await startFrame(host);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'отчёт' } });
      await revealStockGui(first.frame, first.token, { text: 'отчёт' });
      first.native(packageResult(first.open, 'agent-package-failed'));
      first.native(packageResult(first.open));
      await flushAssistantGrant();
      expect(assistantApi.post).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('alert')).toHaveTextContent(/Проверьте подключение/);
      expect(screen.getByRole('textbox')).toHaveValue('отчёт');
      fireEvent.click(screen.getByRole('button', { name: 'Повторить подключение' }));
      await flushAssistantGrant();
      expect(assistantApi.post).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('textbox')).toHaveValue('отчёт');
    });

    it('ignores package events for a previous session generation and a cancelled attempt', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const first = await startFrame(host);
      first.native(progress(first.open));
      bindingState.sessionGeneration = 5;
      act(() => window.dispatchEvent(new Event('focus')));
      await flushAssistantGrant();
      const second = await startFrame(host);
      expect(second.open.user.sessionGeneration).toBe(5);
      second.native(progress(first.open));
      second.native(packageResult(first.open));
      await flushAssistantGrant();
      expect(screen.queryByRole('progressbar')).toBeNull();
      second.native(progress(second.open));
      expect(screen.getByRole('progressbar')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Остановить запуск' }));
      second.native(packageResult(second.open));
      await flushAssistantGrant();
      expect(screen.queryByRole('progressbar')).toBeNull();
      expect(screen.getByText('Запуск остановлен')).toBeInTheDocument();
      expect(assistantApi.post).toHaveBeenCalledTimes(2);
    });

    it('uncovers an older GUI promptly only after both load and broker readiness, keeping the draft', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const { frame, fromFrame, native, open } = await startFrame(host);
      fireEvent.change(screen.getByLabelText('Сообщение для HUB Assistant'), { target: { value: 'Не отправлять автоматически' } });
      fireEvent.load(frame);
      fromFrame({ type: 'opencode.hello', transport: 'bridge' });
      vi.useFakeTimers();
      try {
        act(() => vi.advanceTimersByTime(1000));
        expect(frame).toHaveAttribute('inert');
        native({ version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null });
        act(() => vi.advanceTimersByTime(500));
        act(() => vi.advanceTimersByTime(400));
        expect(frame).not.toHaveAttribute('inert');
        expect(screen.queryByTestId('assistant-startup')).toBeNull();
        expect(readAssistantStartupDraft(7)).toBe('Не отправлять автоматически');
        expect(screen.queryByTestId('assistant-startup-orphan')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('lets the user type while the assistant starts and hands the draft to the stock composer exactly once', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const surface = screen.getByTestId('assistant-startup');
      const { frame, token, fromFrame, native, open } = await startFrame(host);
      const draft = within(surface).getByLabelText('Сообщение для HUB Assistant');

      // Real lifecycle facts only: the grant was issued and the isolated runtime is being started.
      expect(frame).toHaveAttribute('inert');
      expect(draft).toHaveFocus();
      expect(within(surface).getByText('Запускаем защищённую среду')).toBeInTheDocument();
      expect(within(surface).getByText('Загружаем интерфейс')).toBeInTheDocument();
      expect(within(surface).queryByText(/%/)).not.toBeInTheDocument();

      fireEvent.change(draft, { target: { value: 'Сводка по заявкам' } });
      expect(fireEvent.keyDown(draft, { key: 'Enter' })).toBe(false);
      native({ version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null });
      expect(within(surface).getByText('Защищённая среда готова')).toBeInTheDocument();

      const sent = vi.spyOn(frame.contentWindow, 'postMessage');
      fromFrame({ type: 'opencode.startup', phase: 'booting' });
      expect(framePosts(sent, 'opencode.startupHandoff')).toHaveLength(0);
      fromFrame({ type: 'opencode.startup', phase: 'shell' });
      fromFrame({ type: 'opencode.startup', phase: 'shell' });
      const handoffs = framePosts(sent, 'opencode.startupHandoff');
      expect(handoffs).toEqual([{
        version: 1, type: 'opencode.startupHandoff', token, handoffId: expect.stringMatching(/^hnd_[0-9a-f]{32}$/),
        text: 'Сводка по заявкам', focus: true,
      }]);
      expect(draft).toHaveAttribute('readonly');
      expect(frame).not.toHaveAttribute('inert');

      fromFrame({ type: 'opencode.startupHandoffApplied', handoffId: `hnd_${'0'.repeat(32)}` });
      expect(readAssistantStartupDraft(7)).toBe('Сводка по заявкам');
      fromFrame({ type: 'opencode.startupHandoffApplied', handoffId: handoffs[0].handoffId });
      expect(readAssistantStartupDraft(7)).toBe('');
      await act(() => new Promise((resolve) => { setTimeout(resolve, 400); }));
      expect(screen.queryByTestId('assistant-startup')).not.toBeInTheDocument();
      expect(framePosts(sent, 'opencode.startupHandoff')).toHaveLength(1);
      expect(screen.queryByTestId('assistant-startup-orphan')).not.toBeInTheDocument();
      sent.mockRestore();
    });

    it('reveals the GUI but keeps an unacknowledged draft for retry without a copy banner', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const { frame, fromFrame, native, open } = await startFrame(host);
      fireEvent.change(screen.getByLabelText('Сообщение для HUB Assistant'), { target: { value: 'черновик' } });
      native({ version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null });

      vi.useFakeTimers();
      try {
        fromFrame({ type: 'opencode.startup', phase: 'shell' });
        act(() => vi.advanceTimersByTime(3000));
        act(() => vi.advanceTimersByTime(400));
      } finally {
        vi.useRealTimers();
      }
      expect(screen.queryByTestId('assistant-startup')).not.toBeInTheDocument();
      expect(frame).not.toHaveAttribute('inert');
      expect(screen.queryByTestId('assistant-startup-orphan')).toBeNull();
      expect(readAssistantStartupDraft(7)).toBe('черновик');
    });

    it('keeps the draft through a runtime failure and hands it to the retried instance', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const first = await startFrame(host);
      fireEvent.change(screen.getByLabelText('Сообщение для HUB Assistant'), { target: { value: 'не потерять' } });
      first.native({ version: 1, type: 'opencode.error', requestId: first.open.requestId, code: 'relay-start-failed', message: 'start failed' });

      const surface = screen.getByTestId('assistant-startup');
      expect(within(surface).getByRole('alert')).toHaveTextContent('Не удалось запустить встроенный runtime агента');
      expect(within(surface).getByText('Защищённая среда недоступна')).toBeInTheDocument();
      // The failure is shown once, on the startup surface, not duplicated as top chrome.
      expect(screen.getAllByRole('button', { name: 'Повторить подключение' })).toHaveLength(1);
      fireEvent.click(within(surface).getByRole('button', { name: 'Повторить подключение' }));
      await flushAssistantGrant();

      const second = await startFrame(host);
      expect(second.token).not.toBe(first.token);
      expect(screen.getByLabelText('Сообщение для HUB Assistant')).toHaveValue('не потерять');
      second.native({ version: 1, type: 'opencode.openResult', requestId: second.open.requestId, status: 'bound', workingDirectory: null });
      const handoff = await revealStockGui(second.frame, second.token, { text: 'не потерять' });
      expect(handoff.text).toBe('не потерять');
    });

    it('stops the runtime on cancel and starts a fresh instance on request', async () => {
      const host = installWebViewHost();
      await renderSettledPage();
      const first = await startFrame(host);
      fireEvent.change(screen.getByLabelText('Сообщение для HUB Assistant'), { target: { value: 'позже' } });
      fireEvent.click(screen.getByRole('button', { name: 'Остановить запуск' }));

      expect(host.postMessage).toHaveBeenCalledWith({
        version: 1, type: 'opencode.revoke', requestId: lifecycleRequestIdMatcher('revoke'), instanceId: first.token,
      });
      expect(screen.queryByTitle('HUB Assistant')).not.toBeInTheDocument();
      expect(screen.getByText('Запуск остановлен')).toBeInTheDocument();
      expect(screen.getByLabelText('Сообщение для HUB Assistant')).toHaveValue('позже');

      fireEvent.click(screen.getByRole('button', { name: 'Запустить снова' }));
      await flushAssistantGrant();
      const second = await startFrame(host);
      expect(second.token).not.toBe(first.token);
      expect(second.open).toMatchObject({ type: 'opencode.open', instanceId: second.token });
    });

    it('keeps the draft when the user leaves and returns, but never shows it to another account', async () => {
      installWebViewHost();
      const view = await renderSettledPage();
      fireEvent.change(screen.getByLabelText('Сообщение для HUB Assistant'), { target: { value: 'мой текст' } });
      view.unmount();

      const again = await renderSettledPage();
      expect(screen.getByLabelText('Сообщение для HUB Assistant')).toHaveValue('мой текст');
      again.unmount();

      authState.user = { id: 8, username: 'another-employee' };
      await renderSettledPage();
      expect(screen.getByLabelText('Сообщение для HUB Assistant')).toHaveValue('');
    });
  });

  it('pre-sharing secondary keeps the main-window hint when shared OpenCode is unavailable', async () => {
    const host = installWebViewHost();
    const emit = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    try {
      const init = initializeDesktopBridge();
      emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: false } });
      await init;
      const capabilities = (items) => emit({ type: 'desktop.capabilities', version: 1, capabilities: items });
      capabilities(['workspace-window', 'workspace-chrome', 'workspace-chrome-status']);
      localStorage.setItem('user', JSON.stringify(authState.user));
      assistantApi.listAiBots.mockResolvedValue({ items: [{ id: 'one', slug: 'corp-assistant' }] });
      assistantApi.openAiBotConversation.mockResolvedValue({ kind: 'ai', id: 'same-thread' });

      const view = await renderSettledPage('/ai-agent?mode=local');
      expect(screen.getByRole('heading', { name: /доступны в главном окне/ })).toBeVisible();
      expect(assistantApi.listAiBots).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Открыть общий OpenCode' }));
      await waitFor(() => expect(assistantApi.get).toHaveBeenCalledWith('/assistant/session-binding', expect.anything()));
      expect(await screen.findByRole('heading', { name: /доступны в главном окне/ })).toBeVisible();
      expect(assistantApi.post).not.toHaveBeenCalled();
      view.unmount();

      const restricted = await renderSettledPage('/ai-agent');
      expect(screen.queryByTitle('HUB Assistant')).toBeNull();
      expect(assistantApi.openAiBotConversation).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Открыть общий OpenCode' })).toBeNull();
      restricted.unmount();
    } finally {
      act(() => host.listeners.forEach((handler) => handler({
        data: { type: 'desktop.capabilities', version: 1, capabilities: [] },
      })));
      localStorage.removeItem('user');
    }
  });

  it('desktop primary with the history hint runs native OpenCode on the shared transcript, never a socket', async () => {
    installWebViewHost();
    bindingState.openCodeHistory = true;
    // Even with the relay hint present, a capable primary desktop window is a
    // native transcript participant: the shared socket is for other devices.
    bindingState.sharedOpenCode = true;
    await renderSettledPage('/ai-agent');

    const frame = await screen.findByTitle('HUB Assistant');
    const url = frameUrl(frame);
    expect(url.origin).toBe('https://hub-opencode.local');
    expect(url.searchParams.has('hubShared')).toBe(false);
    expect(socketState.instances).toHaveLength(0);
    expect(screen.getByText('На этом ПК · Общая история')).toBeVisible();
    expect(assistantApi.post).toHaveBeenCalledWith('/assistant/grant', expect.anything(), expect.anything());
  });

  it('modern shared-capability secondary with both hints still uses native OpenCode without a socket', async () => {
    const host = installWebViewHost();
    const emit = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    try {
      const init = initializeDesktopBridge();
      emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: false } });
      await init;
      emit({
        type: 'desktop.capabilities',
        version: 1,
        capabilities: ['workspace-window', 'workspace-chrome', 'workspace-chrome-status', 'shared-local-assistant'],
      });
      bindingState.openCodeHistory = true;
      bindingState.sharedOpenCode = true;
      await renderSettledPage('/ai-agent');

      const frame = await screen.findByTitle('HUB Assistant');
      expect(frameUrl(frame).origin).toBe('https://hub-opencode.local');
      expect(socketState.instances).toHaveLength(0);
      expect(screen.getByText('На этом ПК · Общая история')).toBeVisible();
    } finally {
      act(() => host.listeners.forEach((handler) => handler({
        data: { type: 'desktop.capabilities', version: 1, capabilities: [] },
      })));
    }
  });

  it('mobile embedded stays unconditionally on the shared runtime even with a native stub and the hint', async () => {
    installWebViewHost();
    bindingState.openCodeHistory = true;
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    try {
      await renderSettledPage('/ai-agent', { mobileEmbedded: true });

      const frame = await screen.findByTitle('HUB Assistant');
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
      const url = new URL(frame.getAttribute('src'), window.location.origin);
      expect(url.origin).toBe(window.location.origin);
      expect(url.pathname).toBe('/opencode-gui/');
      expect(url.searchParams.get('hubShared')).toBe('1');
      expect(screen.queryByText('На этом ПК · Общая история')).toBeNull();
    } finally {
      localStorage.removeItem('user');
    }
  });

  it('legacy binding without the history hint keeps the previous shared/native routing unchanged', async () => {
    installWebViewHost();
    // No openCodeHistory in the binding reply: an older server must never see new behavior.
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    try {
      await renderSettledPage('/ai-agent');

      const frame = await screen.findByTitle('HUB Assistant');
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
      const url = new URL(frame.getAttribute('src'), window.location.origin);
      expect(url.origin).toBe(window.location.origin);
      expect(url.pathname).toBe('/opencode-gui/');
      expect(url.searchParams.get('hubShared')).toBe('1');
      expect(screen.queryByText('На этом ПК · Общая история')).toBeNull();
    } finally {
      localStorage.removeItem('user');
    }
  });

  it('uses the server on a primary desktop with the server work hint, retaining explicit local mode', async () => {
    installWebViewHost();
    bindingState.openCodeHistory = true;
    bindingState.sharedOpenCode = true;
    bindingState.serverWork = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    try {
      const view = await renderSettledPage('/ai-agent');
      expect(frameUrl(await screen.findByTitle('HUB Assistant')).searchParams.get('hubShared')).toBe('1');
      expect(screen.queryByText('На этом ПК · Общая история')).toBeNull();
      view.unmount();
      await renderSettledPage('/ai-agent?mode=local');
      expect(frameUrl(await screen.findByTitle('HUB Assistant')).origin).toBe('https://hub-opencode.local');
      expect(assistantApi.get.mock.calls.some(([path]) => path === '/assistant/work')).toBe(false);
    } finally { localStorage.removeItem('user'); }
  });

  it('explicit local mode stays private even when the server advertises the shared transcript', async () => {
    installWebViewHost();
    bindingState.openCodeHistory = true;
    bindingState.sharedOpenCode = true;
    await renderSettledPage('/ai-agent?mode=local');

    const frame = await screen.findByTitle('HUB Assistant');
    expect(frameUrl(frame).origin).toBe('https://hub-opencode.local');
    expect(screen.queryByText('На этом ПК · Общая история')).toBeNull();
    expect(socketState.instances).toHaveLength(0);
  });

  it('modern shared-capability secondary: one server thread by default, explicit local deep link with a way back', async () => {
    const host = installWebViewHost();
    const emit = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    try {
      const init = initializeDesktopBridge();
      emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: false } });
      await init;
      emit({
        type: 'desktop.capabilities',
        version: 1,
        capabilities: ['workspace-window', 'workspace-chrome', 'workspace-chrome-status', 'shared-local-assistant'],
      });
      localStorage.setItem('user', JSON.stringify(authState.user));
      assistantApi.listAiBots.mockResolvedValue({ items: [{ id: 'one', slug: 'corp-assistant' }] });
      assistantApi.openAiBotConversation.mockResolvedValue({ kind: 'ai', id: 'same-thread' });

      // Default navigation without a shared-runtime hint: the capable secondary window
      // opens native OpenCode itself — one binding probe, then the grant for the frame.
      const modern = await renderSettledPage('/ai-agent');
      expect(await screen.findByTitle('HUB Assistant')).toBeTruthy();
      expect(screen.queryByRole('log')).toBeNull();
      expect(assistantApi.get).toHaveBeenCalledWith('/assistant/session-binding', expect.anything());
      expect(assistantApi.post).toHaveBeenCalledWith('/assistant/grant', expect.anything(), expect.anything());
      modern.unmount();

      // A saved shared link must use the same verified OpenCode route.
      assistantApi.get.mockClear();
      const saved = await renderSettledPage('/ai-agent?mode=shared');
      expect(await screen.findByTitle('HUB Assistant')).toBeTruthy();
      expect(assistantApi.get).toHaveBeenCalledWith('/assistant/session-binding', expect.anything());
      expect(assistantApi.openAiBotConversation).not.toHaveBeenCalled();
      saved.unmount();

      // The explicit compatibility deep link still starts local tooling in the modern
      // secondary window, with a single back button to the same server thread.
      assistantApi.get.mockClear();
      assistantApi.post.mockClear();
      chatPageContentProps.last = null;
      await renderSettledPage('/ai-agent?mode=local');
      expect(await screen.findByTitle('HUB Assistant')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Вернуться к переписке' }));
      // Back is the default route, never a chooser: without a shared-runtime hint the
      // capable secondary's default IS native OpenCode, so the frame returns.
      expect(await screen.findByTitle('HUB Assistant')).toBeTruthy();
      expect(screen.queryByRole('log')).toBeNull();
    } finally {
      act(() => host.listeners.forEach((handler) => handler({
        data: { type: 'desktop.capabilities', version: 1, capabilities: [] },
      })));
      localStorage.removeItem('user');
    }
  });

  it('does not revive the old shared thread when chat.write is unavailable', async () => {
    const host = installWebViewHost();
    const emit = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    try {
      const init = initializeDesktopBridge();
      emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: false } });
      await init;
      emit({
        type: 'desktop.capabilities',
        version: 1,
        capabilities: ['workspace-window', 'workspace-chrome', 'workspace-chrome-status', 'shared-local-assistant'],
      });
      localStorage.setItem('user', JSON.stringify(authState.user));
      assistantApi.hasPermission.mockImplementation((permission) => permission !== 'chat.write');
      assistantApi.listAiBots.mockResolvedValue({ items: [{ id: 'one', slug: 'corp-assistant' }] });
      assistantApi.openAiBotConversation.mockResolvedValue({ kind: 'ai', id: 'same-thread' });
      chatPageContentProps.last = null;

      await renderSettledPage('/ai-agent?mode=shared');
      expect(await screen.findByTitle('HUB Assistant')).toBeTruthy();
      expect(assistantApi.openAiBotConversation).not.toHaveBeenCalled();
      expect(screen.queryByRole('log')).toBeNull();
    } finally {
      act(() => host.listeners.forEach((handler) => handler({
        data: { type: 'desktop.capabilities', version: 1, capabilities: [] },
      })));
      localStorage.removeItem('user');
    }
  });
describe('HUB Assistant shared runtime transport', () => {
  // The exact envelope the server relay forwards: five fields, no instanceId —
  // correlation is by request id alone, exactly like the real helper does it.
  const openResultFor = (openLine) => {
    const open = JSON.parse(openLine);
    return {
      version: 1,
      type: 'opencode.openResult',
      requestId: open.requestId,
      status: 'bound',
      workingDirectory: null,
    };
  };

  it.each([true, false])('keeps mobile OpenCode out of the corporate thread when unavailable (sandbox %s)', async (sandbox) => {
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    assistantApi.hasPermission.mockImplementation(permission => permission !== 'chat.ai.sandbox' || sandbox);
    await renderSettledPage('/ai-agent?mode=opencode');
    expect(await screen.findByText('OpenCode недоступен')).toBeInTheDocument();
    expect(assistantApi.listAiBots).not.toHaveBeenCalled();
    expect(assistantApi.post).not.toHaveBeenCalled();
    localStorage.removeItem('user');
  });

  it.each(['/ai-agent', '/ai-agent?mode=opencode'])('web sandbox opens the shared frame without the bot thread at %s', async (entry) => {
    // Plain browser: no WebView2 host at all. The shared runtime hint must still win.
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    assistantApi.listAiBots.mockResolvedValue({ items: [{ id: 'one', slug: 'corp-assistant' }] });
    await renderSettledPage(entry);

    const frame = await screen.findByTitle('HUB Assistant');
    const url = new URL(frame.getAttribute('src'), window.location.origin);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe('/opencode-gui/');
    expect(url.searchParams.get('hubShared')).toBe('1');
    expect(url.searchParams.get('hubBridgeToken')).toMatch(/^[0-9a-f]{32}$/);
    expect(url.searchParams.get('hubUserKey')).toBe('u7');
    // Opaque exactly like the canonical desktop frame: scripts only, never same-origin.
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    // No grant, credential or binding secret rides in the frame URL.
    expect(frame.getAttribute('src')).not.toContain('hubag1');
    expect(frame.getAttribute('src')).not.toContain('grant');
    // The corporate thread is never opened and no native post happens on the shared surface.
    expect(assistantApi.listAiBots).not.toHaveBeenCalled();
    expect(screen.queryByRole('log')).toBeNull();
    // The binding probe ran exactly for the shared decision, and the grant issued normally.
    expect(assistantApi.get).toHaveBeenCalledWith('/assistant/session-binding', expect.anything());
    expect(assistantApi.post).toHaveBeenCalledWith('/assistant/grant', expect.anything(), expect.anything());
    localStorage.removeItem('user');
  });

  it('mobile embedded ignores a local-mode spoof and opens the real shared sandboxed GUI', async () => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    await renderSettledPage('/ai-agent?mode=local', { mobileEmbedded: true });

    const frame = await screen.findByTitle('HUB Assistant');
    const url = frameUrl(frame);
    expect(url.pathname).toBe('/opencode-gui/');
    expect(url.searchParams.get('hubShared')).toBe('1');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(assistantApi.listAiBots).not.toHaveBeenCalled();
    expect(screen.queryByRole('log')).toBeNull();
    localStorage.removeItem('user');
  });

  it('mobile embedded keeps the shared GUI active without the documents or local-history strip', async () => {
    const { frame } = await openSharedChat({ mobileEmbedded: true });
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(screen.queryByText('Документы диалога')).toBeNull();
    expect(screen.queryByText('История на этом компьютере')).toBeNull();
    localStorage.removeItem('user');
  });

  it.each(['/ai-agent?mode=opencode', '/ai-agent?mode=local'])('mobile embedded fails closed without a shared binding at %s', async (entry) => {
    bindingState.sharedOpenCode = false;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    await renderSettledPage(entry, { mobileEmbedded: true });

    expect(await screen.findByText('OpenCode недоступен')).toBeInTheDocument();
    expect(screen.queryByTitle('HUB Assistant')).toBeNull();
    expect(assistantApi.listAiBots).not.toHaveBeenCalled();
    localStorage.removeItem('user');
  });

  it('does not open a local Desktop history for an unavailable shared OpenCode link', async () => {
    const host = installWebViewHost();
    assistantApi.hasPermission.mockImplementation(permission => permission === 'chat.ai.sandbox');
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    try {
      await renderSettledPage('/ai-agent?mode=opencode');
      expect(await screen.findByText('OpenCode недоступен')).toBeInTheDocument();
      expect(host.postMessage.mock.calls.some(([message]) => message?.type?.startsWith('opencode.'))).toBe(false);
      expect(assistantApi.listAiBots).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem('user');
    }
  });

  it('modern desktop default shared posts nothing to the native host', async () => {
    const host = installWebViewHost();
    const emit = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    try {
      const init = initializeDesktopBridge();
      emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: false } });
      await init;
      emit({
        type: 'desktop.capabilities',
        version: 1,
        capabilities: ['workspace-window', 'workspace-chrome', 'workspace-chrome-status', 'shared-local-assistant'],
      });
      bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
      await renderSettledPage('/ai-agent');

      const frame = await screen.findByTitle('HUB Assistant');
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
      const url = new URL(frame.getAttribute('src'), window.location.origin);
      expect(url.origin).toBe(window.location.origin);
      expect(url.searchParams.get('hubShared')).toBe('1');
      // Even inside WebView2 the shared frame is server-transport only: the native
      // bridge never carries an open, never a permission probe, nothing at all.
      const nativeOpens = host.postMessage.mock.calls.filter(([message]) => message?.type?.startsWith('opencode.'));
      expect(nativeOpens).toEqual([]);
    } finally {
      act(() => host.listeners.forEach((handler) => handler({
        data: { type: 'desktop.capabilities', version: 1, capabilities: [] },
      })));
      localStorage.removeItem('user');
    }
  });

  it('only advertises permitted next steps after startup and excludes the assistant grant', async () => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    assistantApi.hasPermission.mockImplementation((p) => ['chat.ai.sandbox', 'chat.ai.use', 'tasks.read', 'mail.access'].includes(p));
    assistantApi.post.mockResolvedValueOnce({ data: {
      ...assistantGrant, shared_inline_actions: true, shared_mail_actions: true, shared_mail_thread_drafts: true,
    } });
    const view = await renderSettledPage('/ai-agent');
    try {
      const frame = await screen.findByTitle('HUB Assistant');
      const token = frameUrl(frame).searchParams.get('hubBridgeToken');
      act(() => window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow, data: { version: 1, token, type: 'opencode.hello', transport: 'bridge' },
      })));
      await flushAssistantGrant();
      const socket = socketState.instances[0];
      socket.open();
      act(() => socket.receive(openResultFor(socket.sent[0])));
      const suggestions = [];
      await revealStockGui(frame, token, { suggestions });
      expect(suggestions.at(-1)).toEqual({
        version: 1, token, type: 'opencode.suggestions', flags: ['active', 'tasks', 'mailRead', 'mail', 'thread'],
      });
    } finally {
      view.unmount();
      localStorage.removeItem('user');
    }
  });

  const openSharedChat = async (pageProps = {}) => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    const view = await renderSettledPage('/ai-agent', pageProps);
    const frame = await screen.findByTitle('HUB Assistant');
    const token = frameUrl(frame).searchParams.get('hubBridgeToken');
    const fromFrame = (data) => act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { version: 1, token, ...data } })));
    fromFrame({ type: 'opencode.hello', transport: 'bridge' });
    await flushAssistantGrant();
    const socket = socketState.instances[0];
    socket.open();
    act(() => socket.receive(openResultFor(socket.sent[0])));
    await revealStockGui(frame, token);
    fromFrame(activeSession(token, sessionA));
    return { view, frame, socket, fromFrame };
  };

  const work = (status, changes = {}) => ({ data: { work: {
    session_id: sessionA, input_id: 'msg_turn1', position: 1, status, steps: 3, files: 1,
    created_ms: 100, completed_ms: ['done', 'interrupted', 'stopped'].includes(status) ? 200 : null,
    can_stop: status === 'running', ...changes,
  } } });

  const watchWork = (read) => {
    bindingState.serverWork = true;
    const fallback = assistantApi.get.getMockImplementation();
    assistantApi.get.mockImplementation((path, options) => path === '/assistant/work'
      ? read(options) : fallback(path, options));
  };

  it('tracks work on the phone and stops the exact turn once without rolling back earlier actions', async () => {
    const read = vi.fn().mockResolvedValue(work('running'));
    watchWork(read);
    const { view } = await openSharedChat({ mobileEmbedded: true });
    try {
      const stop = await screen.findByRole('button', { name: 'Остановить' });
      expect(read).toHaveBeenCalledWith(expect.objectContaining({
        params: { session_id: sessionA }, headers: { 'X-Hub-Binding-Id': 'u7:g4' },
      }));
      expect(screen.getByText(/3 шага/)).toHaveTextContent('1 файл');
      let finish;
      assistantApi.post.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      fireEvent.click(stop);
      fireEvent.click(stop);
      expect(assistantApi.post.mock.calls.filter(([url]) => url === '/assistant/work/stop')).toHaveLength(1);
      expect(assistantApi.post).toHaveBeenLastCalledWith('/assistant/work/stop',
        { session_id: sessionA, input_id: 'msg_turn1' },
        expect.objectContaining({ headers: { 'X-Hub-Binding-Id': 'u7:g4' } }));
      await act(async () => finish(work('stopped')));
      expect(await screen.findByText(/Выполненные действия сохранены/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Остановить' })).toBeNull();
    } finally { view.unmount(); localStorage.removeItem('user'); }
  });

  it('drops stale work when the active conversation or account changes', async () => {
    let finish;
    watchWork(({ params }) => params.session_id === sessionA
      ? new Promise((resolve) => { finish = resolve; })
      : Promise.resolve(work('waiting', { session_id: sessionB, input_id: 'msg_other' })));
    const { view, frame, fromFrame } = await openSharedChat();
    try {
      fromFrame(activeSession(frameUrl(frame).searchParams.get('hubBridgeToken'), sessionB));
      expect(await screen.findByText('Нужно подтверждение')).toBeInTheDocument();
      await act(async () => finish(work('running')));
      expect(screen.queryByRole('button', { name: 'Остановить' })).toBeNull();
      localStorage.setItem('user', JSON.stringify({ id: 8 }));
      act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'user' })));
      expect(screen.queryByText('Нужно подтверждение')).toBeNull();
    } finally { view.unmount(); localStorage.removeItem('user'); }
  });

  it('refreshes a stop conflict and never issues a second stop on the new turn', async () => {
    const read = vi.fn().mockResolvedValue(work('running'));
    watchWork(read);
    const { view } = await openSharedChat();
    try {
      const stop = await screen.findByRole('button', { name: 'Остановить' });
      assistantApi.post.mockRejectedValueOnce({ response: { status: 409 } });
      read.mockResolvedValue(work('waiting', { position: 2, input_id: 'msg_newer' }));
      fireEvent.click(stop);
      expect(await screen.findByText('Нужно подтверждение')).toBeInTheDocument();
      expect(screen.getByText(/Состояние поручения изменилось/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Остановить' })).toBeNull();
      expect(assistantApi.post.mock.calls.filter(([url]) => url === '/assistant/work/stop')).toHaveLength(1);
    } finally { view.unmount(); localStorage.removeItem('user'); }
  });

  it('updates interrupted work after a restart even when the turn ID stays the same', async () => {
    const read = vi.fn().mockResolvedValue(work('interrupted'));
    watchWork(read);
    const { view } = await openSharedChat();
    try {
      expect(await screen.findByText('Работа прервана')).toBeInTheDocument();
      read.mockResolvedValue(work('running'));
      act(() => window.dispatchEvent(new Event('focus')));
      await screen.findByRole('button', { name: 'Остановить' });
      read.mockResolvedValue(work('interrupted'));
      act(() => window.dispatchEvent(new Event('focus')));
      expect(await screen.findByText('Работа прервана')).toBeInTheDocument();
      read.mockResolvedValue(work('done'));
      act(() => window.dispatchEvent(new Event('focus')));
      await waitFor(() => expect(screen.queryByText('Работа прервана')).toBeNull());
      expect(screen.queryByText('Ответ готов')).toBeNull();
      expect(screen.queryByText('Документы диалога')).toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: 'Файлы и история' }));
      expect(await screen.findByRole('menuitem', { name: 'Документы диалога' })).toBeVisible();
    } finally { view.unmount(); localStorage.removeItem('user'); }
  });

  it.each(['running', 'waiting', 'confirmed'])('notifies once on a live completion after leaving the assistant (%s)', async (mode) => {
    function Workspace() {
      const { pathname } = useLocation();
      return <><Link to="/tasks">Задачи</Link><Link to="/ai-agent">К ассистенту</Link>
        <AssistantOutlet owner="7" scope="shared">{pathname === '/ai-agent' ? <AiAgent /> : <div>Раздел задач</div>}</AssistantOutlet>
      </>;
    }
    notices.notifySuccess.mockClear();
    bindingState.sharedOpenCode = true;
    const read = vi.fn().mockResolvedValue(work('done'));
    watchWork(read);
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    const view = render(<MemoryRouter initialEntries={['/ai-agent']}><Workspace /></MemoryRouter>);
    try {
      const frame = await screen.findByTitle('HUB Assistant');
      const token = frameUrl(frame).searchParams.get('hubBridgeToken');
      const fromFrame = (data) => act(() => window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow, data: { version: 1, token, ...data },
      })));
      fromFrame({ type: 'opencode.hello', transport: 'bridge' });
      await flushAssistantGrant();
      const socket = socketState.instances[0];
      socket.open();
      act(() => socket.receive(openResultFor(socket.sent[0])));
      await revealStockGui(frame, token);
      fromFrame(activeSession(token, sessionA));
      await flushAssistantGrant();
      expect(notices.notifySuccess).not.toHaveBeenCalled();
      expect(screen.queryByText('Ответ готов')).toBeNull();
      const next = { position: 2, input_id: 'msg_next' };
      read.mockResolvedValue(mode === 'confirmed'
        ? work('running', { ...next, completed_ms: 200 })
        : work(mode, { ...next, can_stop: true }));
      act(() => window.dispatchEvent(new Event('focus')));
      await screen.findByRole('button', { name: 'Остановить' });
      fireEvent.click(screen.getByRole('link', { name: 'Задачи' }));
      expect(screen.getByText('Раздел задач')).toBeInTheDocument();
      // A server continuation can finish before the next monitor tick.
      const result = mode !== 'running' ? { position: 3, input_id: 'msg_hub' + 'a'.repeat(32) } : next;
      read.mockResolvedValue(work('done', result));
      act(() => window.dispatchEvent(new Event('focus')));
      await flushAssistantGrant();
      act(() => window.dispatchEvent(new Event('focus')));
      await flushAssistantGrant();
      expect(notices.notifySuccess).toHaveBeenCalledTimes(1);
      expect(notices.notifySuccess.mock.calls[0][0]).toContain('Ответ ассистента готов');
      read.mockResolvedValue(work('running', { position: 4, input_id: 'msg_latest' }));
      fireEvent.click(screen.getByRole('link', { name: 'К ассистенту' }));
      await screen.findByRole('button', { name: 'Остановить' });
      expect(notices.notifySuccess).toHaveBeenCalledTimes(1);
    } finally { view.unmount(); localStorage.removeItem('user'); }
  });

  const utf8b64local = (text) => btoa(unescape(encodeURIComponent(text)));

  const docflowTurnRows = (items) => {
    const nonce = 'ab12cd34';
    const payload = {
      ok: true,
      tool_id: 'docflow.tasks.search',
      mcp_trust: { nonce },
      data: { scope: 'inbox', items, returned_count: items.length, truncated: false },
    };
    const envelope = `<<UNTRUSTED_tool_result nonce=${nonce} source=hub_mcp>>\n${JSON.stringify(payload)}\n<<END_UNTRUSTED_tool_result nonce=${nonce}>>`;
    return [
      { type: 'idle', outcome: 'succeeded' },
      {
        type: 'assistant',
        id: 'msg_df1',
        content: [{
          type: 'tool', id: 'part-df1', executed: false, name: 'hub_docflow_tasks_search',
          state: { status: 'completed', content: [{ type: 'text', text: envelope }] },
        }],
      },
      { type: 'user', id: 'msg_udf1' },
    ];
  };

  const docflowItem = (ref, title) => ({
    ref, title, number: '00-1234', author: 'Иванов И.И.', due_at: '2025-01-20T10:00:00', completed: false,
  });

  const answerMessageReads = (socket, rows) => {
    const reads = socket.sent.map(JSON.parse).filter((message) => message.type === 'opencode.apiRequest'
      && message.method === 'GET' && /\/api\/session\/ses_[A-Za-z0-9]{26}\/message\?/.test(message.path || ''));
    for (const read of reads) {
      act(() => {
        socket.receive({ version: 1, type: 'opencode.responseStart', requestId: read.requestId, status: 200, statusText: 'OK', headers: {} });
        socket.receive({ version: 1, type: 'opencode.responseData', requestId: read.requestId, dataBase64: utf8b64local(JSON.stringify({ data: rows })) });
        socket.receive({ version: 1, type: 'opencode.responseEnd', requestId: read.requestId });
      });
    }
    return reads.length;
  };

  it('raises the contextual docflow panel only after a verified turn result, never as a toolbar button', async () => {
    const { view, socket, fromFrame } = await openSharedChat();
    try {
      const ref1 = '11111111-1111-4111-8111-111111111111';
      const ref2 = '22222222-2222-4222-8222-222222222222';
      const items = [docflowItem(ref1, 'Согласовать договор'), docflowItem(ref2, 'Согласовать договор')];

      // The restored-history read on mount: an ordinary non-DO turn yields no panel.
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 250); }); });
      answerMessageReads(socket, [{ type: 'idle', outcome: 'succeeded' }, { type: 'user', id: 'msg_plain' }]);
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 100); }); });
      expect(screen.queryByText('1С:Документооборот')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Задания ДО' })).toBeNull();

      // A settled view triggers exactly one coalesced host read, which the host answers
      // with a verified docflow search turn: the panel appears automatically.
      const viewPath = `/api/session/${sessionA}/view`;
      fromFrame({
        type: 'opencode.request', requestId: `req_${'f'.repeat(32)}`, method: 'POST',
        url: `https://hub-opencode.local${viewPath}`, path: viewPath,
        headers: { 'content-type': 'application/json' }, bodyBase64: btoa('{}'),
      });
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 250); }); });
      answerMessageReads(socket, docflowTurnRows(items));
      expect(await screen.findByText('1С:Документооборот', {}, { timeout: 5000 })).toBeVisible();
      expect((await screen.findAllByText('Согласовать договор')).length).toBe(2);
      expect(screen.queryByRole('button', { name: 'Задания ДО' })).toBeNull();

      // The next prompt invalidates the stale result synchronously.
      const promptPath = `/api/session/${sessionA}/prompt`;
      fromFrame({
        type: 'opencode.request', requestId: `req_${'7'.repeat(32)}`, method: 'POST',
        url: `https://hub-opencode.local${promptPath}`, path: promptPath,
        headers: { 'content-type': 'application/json' }, bodyBase64: btoa('{}'),
      });
      expect(screen.queryByText('1С:Документооборот')).toBeNull();
    } finally {
      view.unmount();
      localStorage.removeItem('user');
    }
  }, 15000);

  it('never raises the docflow panel without the docflow.read permission', async () => {
    assistantApi.hasPermission.mockImplementation((permission) => permission !== 'docflow.read');
    const { view, socket } = await openSharedChat();
    try {
      const ref1 = '11111111-1111-4111-8111-111111111111';
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 250); }); });
      answerMessageReads(socket, docflowTurnRows([docflowItem(ref1, 'Согласовать договор')]));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 200); }); });
      expect(screen.queryByText('1С:Документооборот')).toBeNull();
    } finally {
      view.unmount();
      localStorage.removeItem('user');
    }
  }, 15000);

  it.each([1000, 1006])('rebinds an idle chat after close %i without replaying the old prompt', async (code) => {
    const { view, frame, socket, fromFrame } = await openSharedChat();
    const posted = vi.spyOn(frame.contentWindow, 'postMessage');
    // Settle the panel's once-per-mount restored-history read before the failure,
    // so the reconnect remount read below is exact and deterministic.
    await vi.waitFor(() => {
      expect(socket.sent.map(JSON.parse).some((message) => message.type === 'opencode.apiRequest'
        && /\/message\?/.test(message.path || ''))).toBe(true);
    });
    vi.useFakeTimers();
    try {
      const streamId = `req_${'d'.repeat(32)}`;
      fromFrame({ type: 'opencode.request', requestId: streamId, method: 'GET', url: 'https://hub-opencode.local/api/event', path: '/api/event', headers: {}, bodyBase64: null });
      act(() => socket.receive({ version: 1, type: 'opencode.responseStart', requestId: streamId, status: 200, statusText: 'OK', headers: { 'content-type': 'text/event-stream' } }));
      const ends = () => posted.mock.calls.filter(([m]) => m.type === 'opencode.responseEnd' && m.requestId === streamId);
      const path = `/api/session/${sessionA}/prompt`;
      const requestId = `req_${'b'.repeat(32)}`;
      fromFrame({ type: 'opencode.request', requestId, method: 'POST', url: `https://hub-opencode.local${path}`, path, headers: { 'content-type': 'application/json' }, bodyBase64: btoa('{}') });
      expect(socket.sent.map(JSON.parse).some((m) => m.requestId === requestId)).toBe(true);
      assistantApi.get.mockClear();
      assistantApi.post.mockClear();
      act(() => socket.fail(code));
      expect(screen.getByText('Восстанавливаем соединение с ассистентом…')).toBeVisible();
      expect(posted.mock.calls.map(([m]) => m)).toContainEqual(expect.objectContaining({ type: 'opencode.responseEnd', requestId, error: expect.any(Object) }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      await flushAssistantGrant();
      expect(assistantApi.get).toHaveBeenCalledWith('/assistant/session-binding', expect.anything());
      expect(assistantApi.post).toHaveBeenCalledWith('/assistant/grant', { binding_id: 'u7:g4' }, expect.anything());
      const next = socketState.instances[1];
      next.open();
      expect(next.sent.map(JSON.parse).map((m) => m.type)).toEqual(['opencode.open']);
      expect(JSON.parse(next.sent[0]).requestId).not.toBe(JSON.parse(socket.sent[0]).requestId);
      expect(ends()).toHaveLength(0);
      act(() => next.receive(openResultFor(next.sent[0])));
      await flushAssistantGrant();
      expect(ends()).toHaveLength(1);
      expect(screen.getByTitle('HUB Assistant')).toBe(frame);
      expect(screen.queryByText('Восстанавливаем соединение с ассистентом…')).toBeNull();
      fromFrame({ type: 'opencode.request', requestId: `req_${'a'.repeat(32)}`, method: 'GET', url: 'https://hub-opencode.local/api/event', path: '/api/event', headers: {}, bodyBase64: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const rebound = next.sent.map(JSON.parse);
      expect(rebound).toHaveLength(3);
      expect(rebound).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'opencode.open' }),
        expect.objectContaining({ type: 'opencode.apiRequest', method: 'GET', path: '/api/event' }),
        expect.objectContaining({ type: 'opencode.apiRequest', method: 'GET', path: `/api/session/${sessionA}/message?limit=32&order=desc` }),
      ]));
      await act(async () => { await vi.advanceTimersByTimeAsync(65000); });
      expect(screen.getByTitle('HUB Assistant')).toBe(frame);
      expect(screen.queryByText('Повторить подключение')).toBeNull();
    } finally { vi.useRealTimers(); posted.mockRestore(); view.unmount(); localStorage.removeItem('user'); }
  });

  it('close 1008 stays terminal: no recovery, the frame leaves and no new channel opens', async () => {
    const { view, socket } = await openSharedChat();
    vi.useFakeTimers();
    try {
      act(() => socket.fail(1008));
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      await flushAssistantGrant();
      expect(socketState.instances.length).toBe(1);
      expect(screen.queryByTitle('HUB Assistant')).toBeNull();
    } finally { vi.useRealTimers(); view.unmount(); localStorage.removeItem('user'); }
  });

  it('account eviction during recovery never reopens and removes the frame', async () => {
    const { view, socket } = await openSharedChat();
    vi.useFakeTimers();
    try {
      act(() => socket.fail(1000));
      expect(screen.getByText('Восстанавливаем соединение с ассистентом…')).toBeVisible();
      act(() => {
        localStorage.removeItem('user');
        window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      await flushAssistantGrant();
      expect(socketState.instances.length).toBe(1);
      expect(screen.queryByTitle('HUB Assistant')).toBeNull();
    } finally { vi.useRealTimers(); view.unmount(); localStorage.removeItem('user'); }
  });

  it('a session generation change during recovery rejects the rebind terminally', async () => {
    const { view, socket } = await openSharedChat();
    vi.useFakeTimers();
    try {
      act(() => socket.fail(1000));
      bindingState.sessionGeneration = 5;
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      await flushAssistantGrant();
      expect(socketState.instances.length).toBe(1);
      expect(screen.queryByTitle('HUB Assistant')).toBeNull();
    } finally { vi.useRealTimers(); bindingState.sessionGeneration = 4; view.unmount(); localStorage.removeItem('user'); }
  });

  it('three failed pre-bind retries stay terminal without a fifth socket', async () => {
    const { view, socket } = await openSharedChat();
    vi.useFakeTimers();
    try {
      act(() => socket.fail(1006));
      // Each retry passes the binding probe, starts a fresh channel and dies pre-bind.
      for (const delay of [1000, 2500, 5000]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(delay + 100); });
        await flushAssistantGrant();
        const retry = socketState.instances[socketState.instances.length - 1];
        retry.open();
        act(() => retry.fail(1006));
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
      await flushAssistantGrant();
      expect(socketState.instances.length).toBe(4);
      expect(screen.queryByTitle('HUB Assistant')).toBeNull();
    } finally { vi.useRealTimers(); view.unmount(); localStorage.removeItem('user'); }
  });

  it('unmount before the retry timer never probes the binding or mints a grant', async () => {
    const { view, socket } = await openSharedChat();
    vi.useFakeTimers();
    try {
      act(() => socket.fail(1000));
      assistantApi.get.mockClear();
      assistantApi.post.mockClear();
      view.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(assistantApi.get).not.toHaveBeenCalled();
      expect(assistantApi.post).not.toHaveBeenCalled();
      expect(socketState.instances.length).toBe(1);
    } finally { vi.useRealTimers(); localStorage.removeItem('user'); }
  });

  it.each(['bind-timeout', 'client-timeout'])('cold %s before openResult rebinds only through a fresh frame instance', async (mode) => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    const view = await renderSettledPage('/ai-agent');
    await screen.findByTitle('HUB Assistant');
    await act(async () => {
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
    expect(socketState.instances.length).toBe(1);
    const socket = socketState.instances[0];
    socket.open();
    expect(socket.sent.map(JSON.parse).map((m) => m.type)).toEqual(['opencode.open']);
    const coldInstance = JSON.parse(socket.sent[0]).instanceId;
    // Fake timers before the first failure: every retry timer and every reloaded
    // controller handshake timer below is fake-controlled.
    vi.useFakeTimers();
    try {
      act(() => socket.fail(1011, 'bind-timeout'));
      assistantApi.get.mockClear();
      assistantApi.post.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      await flushAssistantGrant();
      expect(assistantApi.get).toHaveBeenCalledWith('/assistant/session-binding', expect.anything());
      expect(assistantApi.post).toHaveBeenCalledWith('/assistant/grant', { binding_id: 'u7:g4' }, expect.anything());
      await act(async () => {
        for (let index = 0; index < 8; index += 1) await Promise.resolve();
      });
      expect(socketState.instances.length).toBe(2);
      const second = socketState.instances[1];
      second.open();
      expect(second.sent.map(JSON.parse).map((m) => m.type)).toEqual(['opencode.open']);
      assistantApi.get.mockClear();
      // The second cold socket dies the way the mode dictates: the server-side bind
      // deadline close, or a fully silent channel the client itself abandons at 20s.
      if (mode === 'bind-timeout') {
        act(() => second.fail(1011, 'bind-timeout'));
      } else {
        await act(async () => { await vi.advanceTimersByTimeAsync(20001); });
        // The abandoned silent socket is disposed immediately, never reused.
        expect(second.closeCalls).toBe(1);
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
      await flushAssistantGrant();
      expect(assistantApi.get).toHaveBeenCalledWith('/assistant/session-binding', expect.anything());
      await act(async () => {
        for (let index = 0; index < 8; index += 1) await Promise.resolve();
      });
      // Never a fake resume of the unready frame: a brand-new binding, grant and frame
      // instance open instead, and the first — and only — write is the fresh opencode.open.
      expect(socketState.instances.length).toBe(3);
      const next = socketState.instances[2];
      next.open();
      expect(next.sent.map(JSON.parse).map((m) => m.type)).toEqual(['opencode.open']);
      expect(JSON.parse(next.sent[0]).instanceId).not.toBe(coldInstance);
      act(() => next.receive(openResultFor(next.sent[0])));
      await flushAssistantGrant();
      expect(screen.getByTitle('HUB Assistant')).toBeTruthy();
      expect(socketState.instances.length).toBe(3);
    } finally { vi.useRealTimers(); view.unmount(); localStorage.removeItem('user'); }
  });

  it('four consecutive cold closes exhaust the retry budget past the 20s handshake horizon', async () => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    const view = await renderSettledPage('/ai-agent');
    await screen.findByTitle('HUB Assistant');
    await act(async () => {
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
    expect(socketState.instances.length).toBe(1);
    vi.useFakeTimers();
    try {
      const flushReload = async () => {
        await flushAssistantGrant();
        await act(async () => {
          for (let index = 0; index < 8; index += 1) await Promise.resolve();
        });
      };
      const first = socketState.instances[0];
      first.open();
      act(() => first.fail(1011, 'bind-timeout'));
      // Retry one fires at +1000 and reloads into the second cold socket.
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      await flushReload();
      expect(socketState.instances.length).toBe(2);
      const second = socketState.instances[1];
      second.open();
      expect(second.sent.map(JSON.parse).map((m) => m.type)).toEqual(['opencode.open']);
      // Retry two fires at +2500 and reloads into the third cold socket.
      act(() => second.fail(1011, 'bind-timeout'));
      await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
      await flushReload();
      expect(socketState.instances.length).toBe(3);
      const third = socketState.instances[2];
      third.open();
      expect(third.sent.map(JSON.parse).map((m) => m.type)).toEqual(['opencode.open']);
      // The third cold socket stays silent through the server's 15s bind window and
      // closes at ~15.5s of this controller's own life; the agreed +5000 retry then
      // lands past that same controller's 20s handshake expiry, which must stay cancelled.
      await act(async () => { await vi.advanceTimersByTimeAsync(15500); });
      act(() => third.fail(1011, 'bind-timeout'));
      await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
      await flushReload();
      expect(socketState.instances.length).toBe(4);
      const fourth = socketState.instances[3];
      fourth.open();
      expect(fourth.sent.map(JSON.parse).map((m) => m.type)).toEqual(['opencode.open']);
      // Fourth consecutive cold close: the shared budget is exhausted — no reload,
      // no fifth socket and the frame leaves terminally.
      act(() => fourth.fail(1011, 'bind-timeout'));
      await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
      await flushAssistantGrant();
      expect(socketState.instances.length).toBe(4);
      expect(screen.queryByTitle('HUB Assistant')).toBeNull();
    } finally { vi.useRealTimers(); view.unmount(); localStorage.removeItem('user'); }
  });

  it('cold close 1008 never retries and never reopens the frame', async () => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    const view = await renderSettledPage('/ai-agent');
    await screen.findByTitle('HUB Assistant');
    await act(async () => {
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
    expect(socketState.instances.length).toBe(1);
    const socket = socketState.instances[0];
    socket.open();
    vi.useFakeTimers();
    try {
      act(() => socket.fail(1008));
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      await flushAssistantGrant();
      expect(socketState.instances.length).toBe(1);
      expect(screen.queryByTitle('HUB Assistant')).toBeNull();
    } finally { vi.useRealTimers(); view.unmount(); localStorage.removeItem('user'); }
  });

  it('a session generation change blocks the cold rebind terminally', async () => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    const view = await renderSettledPage('/ai-agent');
    await screen.findByTitle('HUB Assistant');
    await act(async () => {
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
    expect(socketState.instances.length).toBe(1);
    const socket = socketState.instances[0];
    socket.open();
    vi.useFakeTimers();
    try {
      act(() => socket.fail(1011, 'bind-timeout'));
      bindingState.sessionGeneration = 5;
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      await flushAssistantGrant();
      await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
      expect(socketState.instances.length).toBe(1);
      expect(screen.queryByTitle('HUB Assistant')).toBeNull();
    } finally { vi.useRealTimers(); bindingState.sessionGeneration = 4; view.unmount(); localStorage.removeItem('user'); }
  });

  it('shared capacity close is terminal with fixed copy and retry rebinds with a fresh token', async () => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    const view = await renderSettledPage('/ai-agent');
    await screen.findByTitle('HUB Assistant');

    // The lazy socket exists only after the grant resolved and the open was posted.
    await act(async () => {
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
    expect(socketState.instances.length).toBe(1);
    const socket = socketState.instances[0];
    expect(socket.url).toBe(`${(window.location.protocol === 'https:' ? 'wss' : 'ws')}://${window.location.host}/api/v1/assistant/shared/ws`);
    socket.open();
    expect(socket.sent.length).toBe(1);
    const open = JSON.parse(socket.sent[0]);
    expect(open.type).toBe('opencode.open');
    expect(open.assistantGrant.grant).toBe(assistantGrant.grant);
    act(() => socket.receive(openResultFor(socket.sent[0])));
    await flushAssistantGrant();

    const firstToken = open.instanceId;
    act(() => socket.fail(1013, 'capacity'));
    await flushAssistantGrant();
    expect(await screen.findByText('Сервер ассистента перегружен. Повторите подключение через несколько минут.')).toBeVisible();

    // Explicit retry rebinds through invalidation: fresh binding probe, fresh frame token.
    assistantApi.get.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить подключение' }));
    await flushAssistantGrant();
    expect(assistantApi.get).toHaveBeenCalledWith('/assistant/session-binding', expect.anything());
    await act(async () => {
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
    expect(socketState.instances.length).toBe(2);
    const rebinding = socketState.instances[1];
    rebinding.open();
    const reopen = JSON.parse(rebinding.sent[0]);
    expect(reopen.instanceId).not.toBe(firstToken);
    view.unmount();
    localStorage.removeItem('user');
  });

  it('account eviction closes the shared socket and hides the frame surface', async () => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    const view = await renderSettledPage('/ai-agent');
    await screen.findByTitle('HUB Assistant');
    await act(async () => {
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
    expect(socketState.instances.length).toBe(1);
    const socket = socketState.instances[0];
    socket.open();
    expect(socket.sent.length).toBe(1);
    // Bind with the real exact 5-field envelope before the eviction: the terminal
    // surface afterwards must be the post-ready one, not a handshake failure.
    act(() => socket.receive(openResultFor(socket.sent[0])));
    await flushAssistantGrant();
    expect(screen.getByTitle('HUB Assistant')).toBeTruthy();

    act(() => {
      localStorage.removeItem('user');
      window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
    });
    await flushAssistantGrant();
    expect(socket.closeCalls).toBeGreaterThan(0);
    // The channel is dead: nothing further can be posted through it after eviction.
    expect(socket.sent.filter((line) => JSON.parse(line).type === 'opencode.revoke').length)
      .toBeLessThanOrEqual(1);
    // Terminal shared loss removes the opaque document itself, not just an overlay.
    expect(screen.queryByTitle('HUB Assistant')).toBeNull();
    view.unmount();
  });

  it('web consent from the shared socket follows only the active tab and the grant flag', async () => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    assistantApi.post.mockResolvedValueOnce({ data: { ...assistantGrant, shared_web_permissions: true } });
    const view = await renderSettledPage('/ai-agent');
    try {
      const frame = await screen.findByTitle('HUB Assistant');
      const token = frameUrl(frame).searchParams.get('hubBridgeToken');
      const fromFrame = (data) => act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data })));
      await act(async () => {
        for (let index = 0; index < 8; index += 1) await Promise.resolve();
      });
      const socket = socketState.instances[0];
      socket.open();
      act(() => socket.receive(openResultFor(socket.sent[0])));
      await flushAssistantGrant();
      fromFrame(activeSession(token, sessionA));
      await flushAssistantGrant();

      const request = {
        version: 1, type: 'opencode.webPermission', instanceId: token,
        sessionId: sessionA, permissionRequestId: 'per_0123456789abcdefghijklmnop',
        action: 'websearch', target: 'official .NET documentation',
      };
      // A request correlated to another tab never surfaces in the active one.
      act(() => socket.receive({ ...request, sessionId: sessionB }));
      await flushAssistantGrant();
      expect(screen.queryByRole('region', { name: 'Подтверждение веб-запроса' })).not.toBeInTheDocument();
      // The active-tab request arrives strictly through the websocket, never the frame.
      fromFrame(request);
      await flushAssistantGrant();
      expect(screen.queryByRole('region', { name: 'Подтверждение веб-запроса' })).not.toBeInTheDocument();
      act(() => socket.receive(request));
      expect(await screen.findByText(request.target)).toBeInTheDocument();
      // The reply travels the live socket exactly once for a trusted click.
      trustedClick(screen.getByRole('button', { name: 'Разрешить один раз' }));
      const replies = socket.sent.filter((line) => JSON.parse(line).type === 'opencode.permissionReply');
      expect(replies.length).toBe(1);
      const reply = JSON.parse(replies[0]);
      expect(reply.sessionId).toBe(sessionA);
      expect(reply.instanceId).toBe(token);
      expect(reply.decision).toBe('once');
      act(() => socket.receive({
        version: 1, type: 'opencode.responseStart', instanceId: token,
        requestId: reply.requestId, status: 204,
      }));
      await flushAssistantGrant();
    } finally {
      view.unmount();
      localStorage.removeItem('user');
    }
  }, 15000);

  it('a grant without shared web permissions never surfaces consent even when events arrive', async () => {
    bindingState.sharedOpenCode = true;
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'admin' }));
    assistantApi.post.mockResolvedValueOnce({ data: { ...assistantGrant } });
    const view = await renderSettledPage('/ai-agent');
    try {
      const frame = await screen.findByTitle('HUB Assistant');
      const token = frameUrl(frame).searchParams.get('hubBridgeToken');
      const fromFrame = (data) => act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data })));
      await act(async () => {
        for (let index = 0; index < 8; index += 1) await Promise.resolve();
      });
      const socket = socketState.instances[0];
      socket.open();
      act(() => socket.receive(openResultFor(socket.sent[0])));
      await flushAssistantGrant();
      fromFrame(activeSession(token, sessionA));
      await flushAssistantGrant();
      act(() => socket.receive({
        version: 1, type: 'opencode.webPermission', instanceId: token,
        sessionId: sessionA, permissionRequestId: 'per_0123456789abcdefghijklmnop',
        action: 'websearch', target: 'official .NET documentation',
      }));
      await flushAssistantGrant();
      expect(screen.queryByRole('region', { name: 'Подтверждение веб-запроса' })).not.toBeInTheDocument();
      // No reply may leave through the socket either: nothing was ever pending here.
      expect(socket.sent.filter((line) => JSON.parse(line).type === 'opencode.permissionReply')).toEqual([]);
    } finally {
      view.unmount();
      localStorage.removeItem('user');
    }
  }, 15000);
});

});

describe('HUB Assistant mail requests', () => {
  // The frame/host seam is unit-tested here because a fake WebView2 host with synthetic SSE
  // streams cannot be exercised with an ordinary browser E2E drive.
  const MAIL_SESSION = `ses_${'m'.repeat(26)}`;
  const MAIL_PATH = `/api/session/${MAIL_SESSION}/prompt`;
  const MAIL_TEXT = 'Подготовь письмо на ivanov@example.org:\nСообщите Иванову о переносе сроков.';
  const utf8b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

  beforeEach(() => {
    authState.user = { id: 7, username: 'admin' };
    authState.loading = false;
    bindingState.sessionGeneration = 4;
    bindingState.sharedOpenCode = false;
    bindingState.openCodeHistory = false;
    socketState.instances.length = 0;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    assistantApi.get.mockReset();
    assistantApi.get.mockImplementation(() => Promise.resolve({
      data: {
        hubUserId: Number(authState.user?.id),
        hubUsername: authState.user?.username,
        sessionGeneration: bindingState.sessionGeneration,
        bindingId: `u${Number(authState.user?.id)}:g${bindingState.sessionGeneration}`,
        ...(bindingState.sharedOpenCode ? { sharedOpenCode: true } : {}),
        ...(bindingState.openCodeHistory ? { openCodeHistory: true } : {}),
      },
    }));
    assistantApi.post.mockReset();
    assistantApi.post.mockResolvedValue({ data: { ...assistantGrant, mail_draft_intent: true } });
    delete window.chrome;
    resetAssistantStartupDraft();
  });

  const setupReadySession = async () => {
    const host = installWebViewHost();
    await renderSettledPage();
    const frame = screen.getByTitle('HUB Assistant');
    const instanceId = frameUrl(frame).searchParams.get('hubBridgeToken');
    const fromFrame = (data) => act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data })));
    const native = (data) => act(() => host.listeners.forEach((handler) => handler({ data })));
    fromFrame({ version: 1, type: 'opencode.hello', token: instanceId, transport: 'bridge' });
    await flushAssistantGrant();
    const [open] = host.postMessage.mock.calls.map(([message]) => message).filter((message) => message.type === 'opencode.open');
    native({ version: 1, type: 'opencode.openResult', requestId: open.requestId, status: 'bound', workingDirectory: null });
    await revealStockGui(frame, instanceId);
    return { host, frame, instanceId, fromFrame, native };
  };

  const submitMailPrompt = (fromFrame, instanceId, requestId = `req_${'c'.repeat(32)}`, text = MAIL_TEXT) => {
    const body = { id: `msg_${'x'.repeat(26)}`, text };
    fromFrame({
      version: 1, type: 'opencode.request', token: instanceId,
      requestId, method: 'POST',
      url: `https://hub-opencode.local${MAIL_PATH}`, path: MAIL_PATH,
      headers: { 'content-type': 'application/json' },
      bodyBase64: utf8b64(JSON.stringify(body)),
    });
  };

  const apiRequests = (host) => host.postMessage.mock.calls
    .map(([message]) => message)
    .filter((message) => message.type === 'opencode.apiRequest');

  it.each([
    ['direct-address', MAIL_TEXT],
    ['named', 'Отправь письмо Иванову: встреча перенесена на 14:00'],
  ])('forwards the %s request once with no approval panel or sending, even for matching SSE text', async (label, text) => {
    assistantApi.post.mockResolvedValue({ data: { ...assistantGrant, mail_draft_intent: true, mail_send_preview: true } });
    localStorage.setItem('user', JSON.stringify({ id: 7 }));
    const { host, fromFrame, native, instanceId } = await setupReadySession();
    const stream = `req_${'e'.repeat(32)}`;
    fromFrame({
      version: 1, type: 'opencode.request', token: instanceId, requestId: stream, method: 'GET',
      path: '/api/event', url: 'https://hub-opencode.local/api/event', headers: {}, bodyBase64: null,
    });
    native({ version: 1, type: 'opencode.responseStart', requestId: stream, status: 200, statusText: 'OK', headers: { 'content-type': 'text/event-stream' } });
    submitMailPrompt(fromFrame, instanceId, undefined, text);

    // No approval panel and no held request: the submission crosses the bridge exactly once, unmarked.
    expect(screen.queryByRole('region', { name: 'Подготовить черновик письма?' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Отправить письмо?' })).toBeNull();
    const sent = apiRequests(host).filter((message) => message.method === 'POST');
    expect(sent, label).toHaveLength(1);
    expect(sent[0].path, label).toBe(MAIL_PATH);
    expect(sent[0].mailDraftOnce, label).toBeUndefined();

    // Even a perfectly matching preview-shaped model reply mints no approval and no sending.
    const event = (type, data) => `data: ${JSON.stringify({ type, data: { sessionID: MAIL_SESSION, ...data } })}\n\n`;
    const events = event('session.inbox.delivered', { inboxID: `msg_${'x'.repeat(26)}` })
      + event('session.text.ended', { text: 'Кому: ivanov@example.org\nТема: Перенос\n\nВстреча в 14:00.' })
      + event('session.execution.succeeded', {});
    native({ version: 1, type: 'opencode.responseData', requestId: stream, dataBase64: utf8b64(events) });
    expect(assistantApi.post.mock.calls.filter(([path]) => path === '/mail/messages/assistant-confirm'), label).toHaveLength(0);
    expect(apiRequests(host).filter((message) => message.method === 'POST'), label).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Подготовить черновик письма?' }), label).toBeNull();
    expect(screen.queryByRole('region', { name: 'Отправить письмо?' }), label).toBeNull();
    localStorage.removeItem('user');
  });
});

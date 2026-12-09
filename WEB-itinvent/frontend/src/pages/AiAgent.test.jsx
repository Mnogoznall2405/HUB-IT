import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AiAgent from './AiAgent';
import { readAssistantStartupDraft, resetAssistantStartupDraft } from '../lib/assistantStartupDraft';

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
}));

const assistantApi = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock('../api/http', () => ({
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
  }),
}));

function renderPage(entry = '/ai-agent') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <AiAgent />
    </MemoryRouter>,
  );
}

function themedPage(mode, entry = '/ai-agent') {
  return (
    <MemoryRouter initialEntries={[entry]}>
      <ThemeProvider theme={createTheme({ palette: { mode } })}>
        <AiAgent />
      </ThemeProvider>
    </MemoryRouter>
  );
}

async function renderSettledPage(entry = '/ai-agent') {
  const view = renderPage(entry);
  await flushAssistantGrant();
  return view;
}

function frameUrl(frame) {
  return new URL(frame.getAttribute('src'), 'https://hub.test');
}

// The stock GUI reports its painted composer; the host hands over the (empty) startup draft and
// fades its startup surface out. Returns the handoff the frame received.
async function revealStockGui(frame, token, { text = '' } = {}) {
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
    return handoff;
  } finally {
    sent.mockRestore();
  }
}

function installWebViewHost() {
  const postMessage = vi.fn();
  const listeners = new Set();
  Object.defineProperty(window, 'chrome', {
    configurable: true,
    value: {
      webview: {
        postMessage,
        addEventListener: vi.fn((type, listener) => {
          if (type === 'message') listeners.add(listener);
        }),
        removeEventListener: vi.fn((type, listener) => {
          listeners.delete(listener);
        }),
      },
    },
  });
  return { postMessage, listeners };
}

describe('HUB Assistant host', () => {
  beforeEach(() => {
    authState.user = { id: 7, username: 'admin' };
    authState.loading = false;
    bindingState.sessionGeneration = 4;
    assistantApi.get.mockReset();
    assistantApi.get.mockImplementation(() => Promise.resolve({
      data: {
        hubUserId: Number(authState.user?.id),
        hubUsername: authState.user?.username,
        sessionGeneration: bindingState.sessionGeneration,
        bindingId: `u${Number(authState.user?.id)}:g${bindingState.sessionGeneration}`,
      },
    }));
    assistantApi.post.mockReset();
    assistantApi.post.mockResolvedValue({ data: assistantGrant });
    delete window.chrome;
    resetAssistantStartupDraft();
  });

  it('embeds the GUI in a sandboxed iframe with a fresh 128-bit bridge token', async () => {
    await renderSettledPage();

    const frame = screen.getByTitle('HUB Assistant');
    const url = frameUrl(frame);
    expect(url.pathname).toBe('/opencode-gui/');
    // The iframe always uses the real brokered bridge; the pre-V3 hubTransport switch is gone
    // from the wire entirely rather than being pinned to a constant.
    expect(url.searchParams.has('hubTransport')).toBe(false);
    expect(url.searchParams.get('hubBridgeToken')).toMatch(/^[0-9a-f]{32}$/);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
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

  it('passes the light portal theme as the GUI boot color scheme in both embedding modes', async () => {
    localStorage.removeItem('opencode-color-scheme');
    const view = render(themedPage('light'));
    await flushAssistantGrant();

    const url = frameUrl(screen.getByTitle('HUB Assistant'));
    expect(url.origin).toBe('https://hub.test');
    expect(url.searchParams.get('color-scheme')).toBe('light');
    // Same-origin browser embedding shares portal storage with the frame, so the scheme is
    // written there as defense-in-depth for the query parameter.
    expect(localStorage.getItem('opencode-color-scheme')).toBe('light');
    view.unmount();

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

    delete window.chrome;
    const browser = render(themedPage('dark'));
    await flushAssistantGrant();
    expect(frameUrl(screen.getByTitle('HUB Assistant')).searchParams.get('color-scheme')).toBe('dark');
    expect(localStorage.getItem('opencode-color-scheme')).toBe('dark');
    browser.unmount();
    localStorage.removeItem('opencode-color-scheme');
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

  it('reports bridge unavailability in a plain browser without any mock fallback or mock copy', async () => {
    await renderSettledPage();

    expect(screen.getByText(/Откройте раздел «HUB Assistant» в приложении HUB Desktop/i)).toBeInTheDocument();
    expect(screen.getByText('Только в HUB Desktop')).toBeInTheDocument();
    expect(screen.queryByText('MOCK')).not.toBeInTheDocument();
    expect(screen.queryByText(/mock/i)).not.toBeInTheDocument();
  });

  it('ignores the removed hubTransport=mock query parameter completely', async () => {
    await renderSettledPage('/ai-agent?hubTransport=mock');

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
    await renderSettledPage();

    expect(screen.queryByRole('button', { name: /Обновить/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'HUB Assistant' })).not.toBeInTheDocument();
  });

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
    view.rerender(<MemoryRouter initialEntries={['/ai-agent']}><AiAgent /></MemoryRouter>);
    native(second);
    expect(screen.queryByText(second.target)).not.toBeInTheDocument();
    await flushAssistantGrant();
  });

  it('rotates the frame token after a same-document iframe reload', async () => {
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
    vi.useFakeTimers();
    try {
      assistantApi.get.mockRejectedValueOnce(Object.assign(new Error('network down'), { response: undefined }));
      renderPage();
      await act(async () => {
        for (let index = 0; index < 6; index += 1) await Promise.resolve();
      });
      expect(screen.getByText('Восстанавливаем сессию')).toBeInTheDocument();
      expect(screen.queryByTitle('HUB Assistant')).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        for (let index = 0; index < 6; index += 1) await Promise.resolve();
      });
      expect(screen.getByTitle('HUB Assistant')).toBeInTheDocument();
      expect(screen.queryByText('Восстанавливаем сессию')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not mount when the server omits an authoritative generation', async () => {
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

    it('reveals the GUI but keeps an unacknowledged draft available to copy', async () => {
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
      expect(screen.getByTestId('assistant-startup-orphan')).toHaveTextContent('не удалось перенести');
      expect(readAssistantStartupDraft(7)).toBe('черновик');
      fireEvent.click(screen.getByRole('button', { name: 'Скрыть' }));
      expect(readAssistantStartupDraft(7)).toBe('');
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
});

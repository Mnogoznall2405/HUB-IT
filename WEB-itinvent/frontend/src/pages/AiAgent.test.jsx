import { act, fireEvent, render, screen } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AiAgent from './AiAgent';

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

async function renderSettledPage(entry = '/ai-agent') {
  const view = renderPage(entry);
  await flushAssistantGrant();
  return view;
}

function frameUrl(frame) {
  return new URL(frame.getAttribute('src'), 'https://hub.test');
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
});

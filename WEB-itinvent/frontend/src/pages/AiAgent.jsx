import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Box, Button, LinearProgress, Paper, Stack, Typography } from '@mui/material';
import { useAuth } from '../contexts/AuthContext';
import { apiClient } from '../api/http';
import {
  createOpencodeFrameBridgeController,
  createOpencodeUserBinding,
  generateOpencodeFrameToken,
  isWebView2OpenCodeHostAvailable,
} from '../lib/opencodeFrameBridge';

const OPENCODE_GUI_URL = '/opencode-gui/';
const OPENCODE_GUI_CANONICAL_URL = 'https://hub-opencode.local/opencode-gui/';

const userIdentityKey = (user) => {
  const id = user?.id;
  if (id !== undefined && id !== null && String(id).trim()) return String(id);
  const username = user?.username;
  return username !== undefined && username !== null && String(username).trim() ? String(username) : '';
};

const createFrameSession = (instance) => {
  try {
    return { instance, token: generateOpencodeFrameToken() };
  } catch {
    return { instance, token: null };
  }
};

const postOpenCodeHostMessage = (message) => {
  try {
    const webview = window.chrome?.webview;
    if (typeof webview?.postMessage !== 'function') return false;
    webview.postMessage(message);
    return true;
  } catch {
    return false;
  }
};

function AiAgentShell({ presentation, children, permission, onRetry }) {
  return (
    <Box
      component="main"
      sx={{
        // MainLayout lays /ai-agent out as a fixed-height route below the header spacer; a 100dvh shell
        // overflowed the viewport by the header height and hid the composer's send button.
        flex: '1 1 auto',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        bgcolor: '#fafafa',
        color: '#f4f7fb',
        overflow: 'hidden',
      }}
    >
      {presentation ? (
        <Box
          role="status"
          sx={{
            flex: '0 0 auto',
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 1,
            px: 2,
            py: 0.75,
            bgcolor: '#421417',
            borderBottom: '1px solid rgba(255,255,255,0.12)',
          }}
        >
          <Typography component="span" sx={{ fontSize: 12, fontWeight: 700, flex: '0 0 auto' }}>
            {presentation.chip}
          </Typography>
          <Typography component="span" sx={{ fontSize: 12, color: 'rgba(244,247,251,0.78)' }}>
            {presentation.description}
          </Typography>
          {onRetry ? <Button color="inherit" onClick={onRetry}>Повторить подключение</Button> : null}
        </Box>
      ) : null}
      <Box sx={{ flex: 1, minHeight: 0, bgcolor: '#fafafa' }}>
        {children}
      </Box>
      {permission}
    </Box>
  );
}

function AiAgentMessage({ presentation, title, detail }) {
  return (
    <AiAgentShell presentation={presentation}>
      <Box
        sx={{
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          bgcolor: '#0b1017',
          color: '#f4f7fb',
          px: 3,
          textAlign: 'center',
        }}
      >
        <Box>
          <Typography sx={{ fontSize: 18, fontWeight: 700, mb: 1 }}>{title}</Typography>
          <Typography sx={{ color: 'rgba(244,247,251,0.68)', fontSize: 14 }}>{detail}</Typography>
        </Box>
      </Box>
    </AiAgentShell>
  );
}

// The only state surfaced as persistent chrome is a hard bridge failure. Connecting/ready states
// are transient and stay invisible so the embedded GUI owns the whole viewport.
const BRIDGE_FAILURE_DESCRIPTIONS = {
  'artifact-kit-mismatch': 'Комплект агента несовместим с этой сборкой HUB Desktop. Обновите установку целиком — частичное обновление не поддерживается.',
  'relay-unavailable': 'Встроенный runtime агента отсутствует или повреждён. Переустановите HUB Desktop или обратитесь к администратору.',
  'relay-start-failed': 'Не удалось запустить встроенный runtime агента. Перезапустите HUB Desktop или обратитесь к администратору.',
  'handshake-timeout': 'Runtime агента не ответил вовремя. Повторите подключение.',
  'assistant-grant-failed': 'Не удалось получить грант доступа ассистента. Обновите страницу или войдите заново.',
  'assistant-grant-invalid': 'Грант доступа ассистента отклонён. Обновите страницу или войдите заново.',
  'bind-rejected': 'Привязка агента отклонена. Перезапустите HUB Desktop и попробуйте снова.',
};
const RETRYABLE_BRIDGE_FAILURES = new Set(['handshake-timeout', 'assistant-grant-failed', 'relay-start-failed']);

const isWebPermissionId = (value) => typeof value === 'string' && /^per_[A-Za-z0-9]{26}$/.test(value);
const isPendingWebPermission = (item) => isWebPermissionId(item?.permissionRequestId)
  && ['websearch', 'webfetch'].includes(item.action)
  && typeof item.target === 'string' && item.target.length > 0 && item.target.length <= 2048;
const emptyPermissionState = () => ({ pending: [], reply: null, notice: '', overflow: false });

const bridgeErrorPresentation = (bridgeStatus, tokenAvailable, statusDetail, hostAvailable) => {
  if (bridgeStatus === 'unavailable' && hostAvailable && typeof statusDetail === 'string' && statusDetail !== 'webview-unavailable') {
    // The WebView2 host responded, so the user IS in HUB Desktop: this is a real relay/bridge
    // failure, not a wrong-client situation. Surface the diagnostic instead of the desktop-only banner.
    return {
      chip: 'HUB Assistant недоступен',
      description: BRIDGE_FAILURE_DESCRIPTIONS[statusDetail] || `Сбой моста агента (${statusDetail}). Перезапустите HUB Desktop или обратитесь к администратору.`,
    };
  }

  if (!tokenAvailable || bridgeStatus === 'unavailable') {
    return {
      chip: 'Только в HUB Desktop',
      description: 'Откройте раздел «HUB Assistant» в приложении HUB Desktop.',
    };
  }

  return null;
};

function AiAgentFrameSession({ userBinding, bindingId, onBindingInvalidated }) {
  const iframeRef = useRef(null);
  const approvalPanelRef = useRef(null);
  const approvalTargetRef = useRef(null);
  const approvalOwnedFocus = useRef(false);
  const approvalId = useId();
  const frameLoadCountsRef = useRef(new Map());
  const hostAvailable = useMemo(() => isWebView2OpenCodeHostAvailable(), []);
  const [frameSession, setFrameSession] = useState(() => createFrameSession(1));
  const [bridgeStatus, setBridgeStatus] = useState(hostAvailable ? 'connecting' : 'unavailable');
  const [bridgeStatusDetail, setBridgeStatusDetail] = useState(null);
  const [permissionState, setPermissionState] = useState(emptyPermissionState);
  const handleBridgeStatusChange = useCallback((value, detail) => {
    setBridgeStatus(value);
    setBridgeStatusDetail(typeof detail === 'string' ? detail : null);
  }, []);

  const reloadFrame = useCallback(() => {
    frameLoadCountsRef.current.clear();
    setBridgeStatus(hostAvailable ? 'connecting' : 'unavailable');
    setBridgeStatusDetail(null);
    setPermissionState(emptyPermissionState());
    setFrameSession((current) => createFrameSession(current.instance + 1));
  }, [hostAvailable]);

  useEffect(() => {
    if (!frameSession.token) return undefined;

    const grantRequest = new AbortController();
    const controller = createOpencodeFrameBridgeController({
      token: frameSession.token,
      userBinding,
      getFrameWindow: () => iframeRef.current?.contentWindow ?? null,
      postToHost: postOpenCodeHostMessage,
      onBridgeStatusChange: handleBridgeStatusChange,
      getAssistantGrant: async () => {
        try {
          const { data } = await apiClient.post('/assistant/grant', { binding_id: bindingId }, { signal: grantRequest.signal });
          return { grant: data.grant, expiresAt: data.expiresAt ?? data.expires_at, profile: data.profile };
        } catch (error) {
          if (!grantRequest.signal.aborted && [401, 403, 409].includes(error?.response?.status)) onBindingInvalidated();
          throw error;
        }
      },
    });

    const frameListener = (event) => controller.handleFrameMessage(event);
    window.addEventListener('message', frameListener);

    const webview = window.chrome?.webview;
    let removeHostListener;
    if (typeof webview?.addEventListener === 'function') {
      const hostListener = (event) => {
        const data = event?.data;
        if (data?.version === 1 && data.instanceId === frameSession.token
          && typeof data.sessionId === 'string' && /^ses_[A-Za-z0-9]{26}$/.test(data.sessionId)) {
          if (data.type === 'opencode.webPermissionSnapshot' && Array.isArray(data.pending)
            && data.pending.length <= 32 && data.pending.every(isPendingWebPermission)) {
            const incoming = new Map(data.pending.map((item) => [
              item.permissionRequestId, { ...item, sessionId: data.sessionId, instanceId: data.instanceId },
            ]));
            setPermissionState((current) => {
              const pending = current.pending.flatMap((item) => {
                if (item.sessionId !== data.sessionId) return [item];
                const updated = incoming.get(item.permissionRequestId);
                return updated ? [updated] : [];
              });
              const present = new Set(pending.map((item) => item.permissionRequestId));
              pending.push(...[...incoming.values()].filter((item) => !present.has(item.permissionRequestId)));
              return {
                ...current,
                pending: pending.slice(0, 32),
                overflow: data.overflow === true || pending.length > 32,
                notice: pending.length ? '' : current.notice,
              };
            });
          } else if (data.type === 'opencode.webPermission') {
            const validId = isWebPermissionId(data.permissionRequestId);
            const isPending = isPendingWebPermission(data);
            setPermissionState((current) => {
              if (isPending) {
                if (current.pending.some((item) => item.permissionRequestId === data.permissionRequestId)) return current;
                if (current.pending.length >= 32) return { ...current, overflow: true };
                return { ...current, pending: [...current.pending, data], notice: '' };
              }
              if (!validId) return current;
              const pending = current.pending.filter((item) => item.sessionId !== data.sessionId
                || item.permissionRequestId !== data.permissionRequestId);
              return pending.length === current.pending.length ? current : { ...current, pending };
            });
          }
        }
        if (data?.version === 1 && (data.type === 'opencode.responseStart' || data.type === 'opencode.error')) {
          setPermissionState((current) => {
            if (!current.reply || current.reply.requestId !== data.requestId) return current;
            if (data.status !== 204 && data.status !== 404)
              return { ...current, reply: { ...current.reply, failed: true } };
            const remaining = current.pending.filter((item) => item.permissionRequestId !== current.reply.permissionRequestId);
            return {
              pending: remaining,
              reply: null,
              notice: remaining.length ? ''
                : data.status === 404 ? 'Веб-запрос больше не ожидает решения.'
                  : current.reply.decision === 'once' ? 'Веб-запрос разрешён. Результат появится в диалоге.' : '',
            };
          });
        }
        controller.handleHostMessage(data);
      };
      webview.addEventListener('message', hostListener);
      removeHostListener = () => webview.removeEventListener('message', hostListener);
    }

    // Eager open: the grant fetch and native broker bind are overlapped with the multi-second
    // iframe boot instead of waiting for its hello. Listeners are already wired, so no host
    // result can be missed, and latched states reach the frame when its hello eventually arrives.
    controller.start();

    return () => {
      grantRequest.abort();
      window.removeEventListener('message', frameListener);
      removeHostListener?.();
      // Dispose synchronously so a same-user reload/account switch cannot bind the replacement
      // iframe before the old native broker revocation has been posted. Controller internals make
      // this revoke idempotent, including React StrictMode cleanup/setup pairs.
      controller.dispose();
    };
  }, [frameSession.token, userBinding, bindingId, onBindingInvalidated, handleBridgeStatusChange]);

  const handleFrameLoad = useCallback(() => {
    const counts = frameLoadCountsRef.current;
    const count = (counts.get(frameSession.instance) ?? 0) + 1;
    counts.set(frameSession.instance, count);
    for (const key of Array.from(counts.keys())) {
      if (key !== frameSession.instance) counts.delete(key);
    }

    // A same-document iframe reload would otherwise keep using the old authority. Replace it with
    // a newly generated token; the old controller cleanup revokes the previous one exactly once.
    if (count > 1) reloadFrame();
  }, [frameSession.instance, reloadFrame]);

  const frameSrc = useMemo(() => {
    if (!frameSession.token) return null;
    const params = new URLSearchParams();
    params.set('hubBridgeToken', frameSession.token);
    // In the WebView2 host the GUI runs on its canonical isolated origin so stock client
    // persistence works without exposing portal storage; the portal path is the browser fallback.
    const base = hostAvailable ? OPENCODE_GUI_CANONICAL_URL : OPENCODE_GUI_URL;
    if (hostAvailable && Number.isSafeInteger(userBinding?.hubUserId) && userBinding.hubUserId > 0) {
      // Client persistence is scoped only by the stable HUB user id. Session generation intentionally
      // stays out of this key so drafts/tabs survive a normal re-login of the same user.
      params.set('hubUserKey', `u${userBinding.hubUserId}`);
    }
    return `${base}?${params.toString()}`;
  }, [frameSession.token, hostAvailable, userBinding]);

  const effectiveBridgeStatus = hostAvailable ? bridgeStatus : 'unavailable';
  const presentation = bridgeErrorPresentation(effectiveBridgeStatus, Boolean(frameSession.token), bridgeStatusDetail, hostAvailable);
  const pending = effectiveBridgeStatus === 'ready' ? permissionState.pending[0] : null;
  const pendingId = pending?.permissionRequestId;
  useEffect(() => {
    const active = document.activeElement;
    if (pendingId && (active === document.body || active === iframeRef.current || approvalPanelRef.current?.contains(active))) {
      approvalOwnedFocus.current = true;
      approvalTargetRef.current?.focus();
    } else if (!pendingId && approvalOwnedFocus.current) {
      approvalOwnedFocus.current = false;
      if (active === document.body) iframeRef.current?.focus();
    }
  }, [pendingId]);
  const response = permissionState.reply?.permissionRequestId === pending?.permissionRequestId ? permissionState.reply : null;
  const replyRequestId = response?.requestId;
  const replyFailed = response?.failed === true;
  useEffect(() => {
    if (!replyRequestId || replyFailed) return undefined;
    const timeout = window.setTimeout(() => {
      setPermissionState((current) => (
        current.reply?.requestId === replyRequestId && !current.reply.failed
          ? { ...current, reply: { ...current.reply, failed: true } }
          : current
      ));
    }, 20000);
    return () => window.clearTimeout(timeout);
  }, [replyRequestId, replyFailed]);

  const decide = (event, decision) => {
    // The button is in the trusted top-level HUB document, not in the OpenCode frame.
    if (!event.nativeEvent.isTrusted || !pending || pending.instanceId !== frameSession.token
      || (response && !response.failed)) return;
    const requestId = `permission_${generateOpencodeFrameToken()}`;
    const { instanceId, sessionId, permissionRequestId, action, target } = pending;
    const sent = postOpenCodeHostMessage({
      version: 1, type: 'opencode.permissionReply', requestId, instanceId,
      sessionId, permissionRequestId, action, target, decision,
    });
    setPermissionState((current) => ({
      ...current, reply: { requestId, permissionRequestId, decision, failed: !sent }, notice: '',
    }));
  };

  const permission = pending ? (
    <Paper ref={approvalPanelRef} component="section" aria-label="Подтверждение веб-запроса" elevation={0}
      sx={{ flexShrink: 0, minWidth: 0, borderTop: 1, borderColor: 'divider', px: 2, py: 1.5 }}>
      <Typography id={approvalId} variant="subtitle2">
        {pending.action === 'websearch' ? 'Поисковый запрос для Exa' : 'Адрес веб-страницы'}
      </Typography>
      <Box ref={approvalTargetRef} aria-labelledby={approvalId} component="pre" dir="ltr" tabIndex={0} sx={{
        m: 0, mt: 0.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '20vh', overflow: 'auto',
      }}>{pending.target}</Box>
      <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" justifyContent="flex-end" sx={{ mt: 1 }}>
        <Button disabled={Boolean(response && !response.failed)} onClick={(event) => decide(event, 'reject')}>Отклонить</Button>
        <Button variant="contained" disabled={Boolean(response && !response.failed)} onClick={(event) => decide(event, 'once')}>
          Разрешить один раз
        </Button>
      </Stack>
      {response && !response.failed ? (
        <LinearProgress aria-label="Отправляем решение" sx={{ mt: 1 }} />
      ) : null}
    </Paper>
  ) : null;
  const status = effectiveBridgeStatus === 'ready' ? (
    response?.failed ? 'Не удалось отправить решение. Повторите попытку или прервите задание.'
      : response ? 'Отправляем решение…'
        : pending ? [
          'Требуется подтверждение веб-запроса.',
          permissionState.overflow ? 'Показаны не все запросы. Список обновится автоматически; если задача зависла, прервите её.' : '',
          permissionState.pending.length > 1 ? `Ожидают подтверждения: ${permissionState.pending.length}` : '',
        ].filter(Boolean).join(' ')
          : permissionState.notice || (permissionState.overflow ? 'Показаны не все запросы. Список обновится автоматически; если задача зависла, прервите её.' : '')
  ) : '';

  return (
    <AiAgentShell
      presentation={presentation}
      onRetry={presentation && RETRYABLE_BRIDGE_FAILURES.has(bridgeStatusDetail) ? reloadFrame : undefined}
      permission={(
        <>
          {permission}
          <Typography component="div" role="status" variant="caption"
            sx={{ px: 2, py: status ? 0.75 : 0, bgcolor: 'background.paper', color: 'text.primary' }}>
            {status}
          </Typography>
        </>
      )}
    >
      {frameSrc ? (
        <iframe
          key={frameSession.instance}
          ref={iframeRef}
          title="HUB Assistant"
          src={frameSrc}
          sandbox={hostAvailable ? 'allow-scripts allow-same-origin' : 'allow-scripts'}
          referrerPolicy="no-referrer"
          onLoad={handleFrameLoad}
          style={{ display: 'block', width: '100%', height: '100%', border: 0 }}
        />
      ) : (
        <Box
          sx={{
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            bgcolor: '#0b1017',
            color: '#f4f7fb',
            px: 3,
            textAlign: 'center',
          }}
        >
          <Typography sx={{ color: 'rgba(244,247,251,0.72)', fontSize: 14 }}>
            Не удалось запустить HUB Assistant. Обновите страницу и попробуйте снова.
          </Typography>
        </Box>
      )}
    </AiAgentShell>
  );
}

function AiAgentBoundSession({ userId, onBindingInvalidated }) {
  const [evidence, setEvidence] = useState(undefined);
  const [sessionFailure, setSessionFailure] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    let retryTimer = null;
    let retryAttempt = 0;
    const clearRetry = () => {
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      retryTimer = null;
    };
    const scheduleRetry = () => {
      clearRetry();
      const delay = Math.min(15000, 2000 * (2 ** Math.min(retryAttempt, 3)));
      retryTimer = window.setTimeout(() => void checkBinding(), delay);
    };
    const checkBinding = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const { data } = await apiClient.get('/assistant/session-binding', { signal: controller.signal });
        if (controller.signal.aborted) return;
        const binding = createOpencodeUserBinding({
          id: data?.hubUserId,
          username: data?.hubUsername,
          sessionGeneration: data?.sessionGeneration,
        });
        if (binding?.hubUserId !== userId || !(binding.sessionGeneration > 0)
          || data.bindingId !== `u${userId}:g${binding.sessionGeneration}`) {
          retryAttempt = 0;
          clearRetry();
          setSessionFailure('invalid');
          setEvidence(null);
          return;
        }
        retryAttempt = 0;
        clearRetry();
        setSessionFailure(null);
        setEvidence((previous) => (
          previous?.bindingId === data.bindingId && previous.binding.hubUsername === binding.hubUsername
            ? previous
            : { binding, bindingId: data.bindingId }
        ));
      } catch (error) {
        if (controller.signal.aborted) return;
        setEvidence(null);
        if ([401, 403].includes(error?.response?.status)) {
          retryAttempt = 0;
          clearRetry();
          setSessionFailure('invalid');
        } else {
          setSessionFailure('temporary');
          scheduleRetry();
          retryAttempt += 1;
        }
      } finally {
        inFlight = false;
      }
    };
    void checkBinding();
    window.addEventListener('focus', checkBinding);
    window.addEventListener('online', checkBinding);
    return () => {
      clearRetry();
      controller.abort();
      window.removeEventListener('focus', checkBinding);
      window.removeEventListener('online', checkBinding);
    };
  }, [userId]);

  if (evidence === undefined) return <AiAgentCheckingSession />;

  if (!evidence) {
    const temporary = sessionFailure === 'temporary';
    return (
      <AiAgentMessage
        presentation={{
          chip: temporary ? 'Переподключение' : 'Нет доступа',
          description: temporary ? 'Соединение с серверной сессией прервано.' : 'Не удалось подтвердить серверную версию сессии.',
        }}
        title={temporary ? 'Восстанавливаем сессию' : 'HUB Assistant недоступен'}
        detail={temporary
          ? 'HUB Assistant остановлен. Проверяем подключение автоматически; после восстановления он откроется снова.'
          : 'Войдите повторно. Если проблема сохранится, обратитесь в поддержку.'}
      />
    );
  }
  return (
    <AiAgentFrameSession
      key={evidence.bindingId}
      userBinding={evidence.binding}
      bindingId={evidence.bindingId}
      onBindingInvalidated={onBindingInvalidated}
    />
  );
}

function AiAgentCheckingSession() {
  return (
    <AiAgentMessage
      presentation={null}
      title="Проверяем сессию"
      detail="HUB Assistant откроется после проверки вашей учётной записи."
    />
  );
}

export default function AiAgent() {
  const { user, loading } = useAuth();
  const userKey = userIdentityKey(user);
  const userId = Number(user?.id);
  const [authEpoch, setAuthEpoch] = useState(0);
  const invalidateBinding = useCallback(() => setAuthEpoch((value) => value + 1), []);
  useEffect(() => {
    window.addEventListener('auth-changed', invalidateBinding);
    return () => window.removeEventListener('auth-changed', invalidateBinding);
  }, [invalidateBinding]);

  if (loading) return <AiAgentCheckingSession />;

  if (!userKey) {
    return (
      <AiAgentMessage
        presentation={{
          chip: 'Нет доступа',
          description: 'Для работы нужна подтверждённая учётная запись HUB.',
        }}
        title="HUB Assistant недоступен"
        detail="Войдите в HUB, чтобы продолжить."
      />
    );
  }

  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return (
      <AiAgentMessage
        presentation={{
          chip: 'Нет доступа',
          description: 'Не удалось проверить учётную запись HUB.',
        }}
        title="HUB Assistant недоступен"
        detail="Войдите повторно. Если проблема сохранится, обратитесь в поддержку."
      />
    );
  }

  return (
    <AiAgentBoundSession
      key={`${userId}:${authEpoch}`}
      userId={userId}
      onBindingInvalidated={invalidateBinding}
    />
  );
}

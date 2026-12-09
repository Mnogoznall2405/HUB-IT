import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Box, Button, LinearProgress, Paper, Stack, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import { useAuth } from '../contexts/AuthContext';
import { apiClient } from '../api/http';
import {
  createOpencodeFrameBridgeController,
  createOpencodeUserBinding,
  createStartupHandoffId,
  generateOpencodeFrameToken,
  isWebView2OpenCodeHostAvailable,
} from '../lib/opencodeFrameBridge';
import {
  clearAssistantStartupDraft,
  readAssistantStartupDraft,
  resetAssistantStartupDraft,
  useAssistantStartupDraft,
} from '../lib/assistantStartupDraft';
import AssistantStartupSurface, { STARTUP_FADE_MS } from '../components/aiAgent/AssistantStartupSurface';

const OPENCODE_GUI_URL = '/opencode-gui/';
const OPENCODE_GUI_CANONICAL_URL = 'https://hub-opencode.local/opencode-gui/';

const userIdentityKey = (user) => {
  const id = user?.id;
  if (id !== undefined && id !== null && String(id).trim()) return String(id);
  const username = user?.username;
  return username !== undefined && username !== null && String(username).trim() ? String(username) : '';
};

const createFrameSession = (instance, colorScheme) => {
  try {
    return { instance, token: generateOpencodeFrameToken(), colorScheme };
  } catch {
    return { instance, token: null, colorScheme };
  }
};

const createStartupState = () => ({
  frameLoaded: false, booting: false, shell: false, composer: false, reveal: 'covered',
});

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

// Product timing marks for the split startup metrics (no content, only milestone names).
const markStartup = (name) => {
  try {
    performance.mark(`hub-assistant:${name}`);
  } catch {
    // Timing is diagnostics only.
  }
};

// The GUI reveals as soon as its first composer is painted. These bounds only cover a frame that
// cannot report it: an older embedded GUI without the startup channel, or one stuck after the
// runtime is ready (upstream OpenCode Desktop shows the app anyway after its hydration timeout).
const LEGACY_REVEAL_MS = 4000;
const HYDRATION_REVEAL_MS = 30_000;
const HANDOFF_ACK_MS = 3000;

const DRAFT_HINT_TYPING = 'Можно начинать печатать: текст перейдёт в чат, когда он откроется. Отправка станет доступна после подключения.';

const runtimeStep = (bridgeStatus, detail) => {
  if (bridgeStatus === 'ready') return { id: 'runtime', state: 'done', label: 'Защищённая среда готова' };
  if (bridgeStatus === 'unavailable') return { id: 'runtime', state: 'error', label: 'Защищённая среда недоступна' };
  if (detail === 'runtime') return { id: 'runtime', state: 'active', label: 'Запускаем защищённую среду' };
  return { id: 'runtime', state: 'active', label: 'Проверяем доступ ассистента' };
};

const interfaceStep = (frameLoaded, booting, shell) => {
  if (shell) return { id: 'interface', state: 'done', label: 'Интерфейс готов' };
  if (frameLoaded || booting) return { id: 'interface', state: 'active', label: 'Открываем чат' };
  return { id: 'interface', state: 'active', label: 'Загружаем интерфейс' };
};

const statusSentence = (steps, error) => (error
  ? `${error.title}. ${error.description}`
  : steps.filter((step) => step.state === 'active').map((step) => step.label).join('. '));

function AiAgentStartupStage({ userId, steps, error = null, actions = null }) {
  const [draft, setDraft] = useAssistantStartupDraft(userId);
  return (
    <AiAgentShell presentation={null}>
      <Box sx={{ position: 'relative', height: '100%' }}>
        <AssistantStartupSurface
          steps={steps}
          statusText={statusSentence(steps, error)}
          draft={draft}
          onDraftChange={setDraft}
          draftReadOnly={!userId}
          draftHint={error ? 'Текст сохранится до повторного подключения.' : DRAFT_HINT_TYPING}
          error={error}
          actions={actions}
        />
      </Box>
    </AiAgentShell>
  );
}

function useFirstPaintMark() {
  useEffect(() => {
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => markStartup('first-paint'));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, []);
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
  // The portal palette mode is already the resolved one: a `system` preference follows the OS
  // exactly the way the embedded GUI would resolve it itself.
  const colorScheme = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const [frameSession, setFrameSession] = useState(() => createFrameSession(1, colorScheme));
  const [bridgeStatus, setBridgeStatus] = useState(hostAvailable ? 'connecting' : 'unavailable');
  const [bridgeStatusDetail, setBridgeStatusDetail] = useState(null);
  const [permissionState, setPermissionState] = useState(emptyPermissionState);
  const userId = userBinding.hubUserId;
  const [draft, setDraft] = useAssistantStartupDraft(userId);
  // Startup presentation for the current frame instance only: every reload starts covered again.
  // reveal: covered -> handoff (draft frozen, sent to the stock composer) -> leaving (fade) -> revealed.
  const [startup, setStartup] = useState(createStartupState);
  const [cancelled, setCancelled] = useState(false);
  const [orphanDraft, setOrphanDraft] = useState('');
  const controllerRef = useRef(null);
  const handoffRef = useRef(null);
  const draftRef = useRef(null);
  const [composing, setComposing] = useState(false);
  const handleBridgeStatusChange = useCallback((value, detail) => {
    if (value === 'ready') markStartup('runtime-ready');
    setBridgeStatus(value);
    setBridgeStatusDetail(typeof detail === 'string' ? detail : null);
  }, []);
  const handleFrameStartup = useCallback((message) => {
    if (message.type === 'opencode.startup') {
      setStartup((current) => {
        if (current[message.phase]) return current;
        markStartup(`gui-${message.phase}`);
        return { ...current, [message.phase]: true };
      });
      return;
    }
    const handoff = handoffRef.current;
    if (!handoff || handoff.id !== message.handoffId || handoff.settled) return;
    handoff.settled = true;
    clearAssistantStartupDraft(userId, handoff.text);
    setStartup((current) => (current.reveal === 'handoff' ? { ...current, reveal: 'leaving' } : current));
  }, [userId]);

  const reloadFrame = useCallback((nextColorScheme) => {
    frameLoadCountsRef.current.clear();
    handoffRef.current = null;
    setBridgeStatus(hostAvailable ? 'connecting' : 'unavailable');
    setBridgeStatusDetail(null);
    setPermissionState(emptyPermissionState());
    setStartup(createStartupState());
    // Click handlers pass their event instead of a scheme: only an explicit dark/light overrides.
    const scheme = nextColorScheme === 'dark' || nextColorScheme === 'light' ? nextColorScheme : undefined;
    setFrameSession((current) => createFrameSession(current.instance + 1, scheme ?? current.colorScheme));
  }, [hostAvailable]);

  // A portal theme switch cannot reach the cross-origin isolated frame: scoped storage is sealed
  // inside it and the frame bridge carries no live theme channel. The embedded GUI follows the
  // portal through a full frame reload instead — v1 tradeoff: per-user drafts/tabs survive in
  // canonical scoped storage, but a running turn's live view restarts. The frame session captures
  // the scheme at creation, so the in-place iframe never navigates before this reload replaces it.
  useEffect(() => {
    if (frameSession.colorScheme === colorScheme) return;
    reloadFrame(colorScheme);
  }, [colorScheme, frameSession.colorScheme, reloadFrame]);

  useEffect(() => {
    // The browser fallback embeds the GUI from the portal origin, so the frame shares this storage
    // once its sandbox allows same-origin access; the canonical WebView2 origin never reads it.
    if (hostAvailable) return;
    try {
      localStorage.setItem('opencode-color-scheme', colorScheme);
    } catch {
      // Storage can be blocked; the frame query parameter still carries the scheme.
    }
  }, [colorScheme, hostAvailable]);

  useEffect(() => {
    if (!frameSession.token || cancelled) return undefined;

    const grantRequest = new AbortController();
    const controller = createOpencodeFrameBridgeController({
      token: frameSession.token,
      userBinding,
      getFrameWindow: () => iframeRef.current?.contentWindow ?? null,
      postToHost: postOpenCodeHostMessage,
      onBridgeStatusChange: handleBridgeStatusChange,
      onFrameStartup: handleFrameStartup,
      getAssistantGrant: async () => {
        try {
          const { data } = await apiClient.post('/assistant/grant', { binding_id: bindingId }, { signal: grantRequest.signal });
          return {
            grant: data.grant,
            expiresAt: data.expiresAt ?? data.expires_at,
            profile: data.profile,
            ...(data.employee ? { employee: data.employee } : {}),
          };
        } catch (error) {
          if (!grantRequest.signal.aborted && [401, 403, 409].includes(error?.response?.status)) onBindingInvalidated();
          throw error;
        }
      },
    });

    controllerRef.current = controller;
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
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [frameSession.token, cancelled, userBinding, bindingId, onBindingInvalidated, handleBridgeStatusChange, handleFrameStartup]);

  const handleFrameLoad = useCallback(() => {
    const counts = frameLoadCountsRef.current;
    const count = (counts.get(frameSession.instance) ?? 0) + 1;
    counts.set(frameSession.instance, count);
    if (count === 1) {
      markStartup('frame-load');
      setStartup((current) => (current.frameLoaded ? current : { ...current, frameLoaded: true }));
    }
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
    // The GUI pins its boot color scheme to this parameter (upstream patch 0017); it is the only
    // channel that reaches the cross-origin canonical frame, so it rides in every frame URL.
    params.set('color-scheme', frameSession.colorScheme);
    // In the WebView2 host the GUI runs on its canonical isolated origin so stock client
    // persistence works without exposing portal storage; the portal path is the browser fallback.
    const base = hostAvailable ? OPENCODE_GUI_CANONICAL_URL : OPENCODE_GUI_URL;
    if (hostAvailable && Number.isSafeInteger(userBinding?.hubUserId) && userBinding.hubUserId > 0) {
      // Client persistence is scoped only by the stable HUB user id. Session generation intentionally
      // stays out of this key so drafts/tabs survive a normal re-login of the same user.
      params.set('hubUserKey', `u${userBinding.hubUserId}`);
    }
    return `${base}?${params.toString()}`;
  }, [frameSession.token, frameSession.colorScheme, hostAvailable, userBinding]);

  const effectiveBridgeStatus = hostAvailable ? bridgeStatus : 'unavailable';
  const presentation = bridgeErrorPresentation(effectiveBridgeStatus, Boolean(frameSession.token), bridgeStatusDetail, hostAvailable);
  // The startup surface exists only where a real runtime can start: inside HUB Desktop with a frame token.
  const covering = hostAvailable && Boolean(frameSession.token) && startup.reveal !== 'revealed';
  const reveal = startup.reveal;

  const leaveWithOrphan = useCallback((text) => {
    if (text) setOrphanDraft(text);
    setStartup((current) => (current.reveal === 'covered' || current.reveal === 'handoff'
      ? { ...current, reveal: 'leaving' } : current));
  }, []);

  // Handoff: once the stock composer is painted, freeze the startup draft (after any IME composition)
  // and hand it over exactly once; the draft is cleared only on the frame's acknowledgement.
  useEffect(() => {
    if (!covering || reveal !== 'covered' || !startup.shell || cancelled || composing
      || effectiveBridgeStatus === 'unavailable') return undefined;
    const text = readAssistantStartupDraft(userId);
    const active = document.activeElement;
    const focus = !active || active === document.body || active === draftRef.current || active === iframeRef.current;
    const handoff = { id: createStartupHandoffId(), text, focus, settled: false };
    handoffRef.current = handoff;
    setStartup((current) => ({ ...current, reveal: 'handoff' }));
    if (!controllerRef.current?.sendStartupHandoff({ handoffId: handoff.id, text, focus })) {
      handoff.settled = true;
      leaveWithOrphan(text);
    }
    return undefined;
  }, [covering, reveal, startup.shell, cancelled, composing, effectiveBridgeStatus, userId, leaveWithOrphan]);

  useEffect(() => {
    if (reveal !== 'handoff') return undefined;
    const timer = window.setTimeout(() => {
      const handoff = handoffRef.current;
      if (!handoff || handoff.settled) return;
      handoff.settled = true;
      leaveWithOrphan(handoff.text);
    }, HANDOFF_ACK_MS);
    return () => window.clearTimeout(timer);
  }, [reveal, leaveWithOrphan]);

  // A frame that never reports its shell still gets revealed, keeping any startup draft visible to copy.
  useEffect(() => {
    if (!covering || reveal !== 'covered' || cancelled || effectiveBridgeStatus !== 'ready') return undefined;
    const delay = !startup.booting && startup.frameLoaded ? LEGACY_REVEAL_MS : HYDRATION_REVEAL_MS;
    const timer = window.setTimeout(() => leaveWithOrphan(readAssistantStartupDraft(userId)), delay);
    return () => window.clearTimeout(timer);
  }, [covering, reveal, cancelled, effectiveBridgeStatus, startup.booting, startup.frameLoaded, userId, leaveWithOrphan]);

  const finishReveal = useCallback(() => {
    setStartup((current) => {
      if (current.reveal !== 'leaving') return current;
      markStartup('revealed');
      return { ...current, reveal: 'revealed' };
    });
    const handoff = handoffRef.current;
    if ((!handoff || handoff.focus) && (document.activeElement === document.body || document.activeElement === draftRef.current)) {
      iframeRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (reveal !== 'leaving') return undefined;
    // transitionend can be skipped (hidden tab, interrupted style); never leave the surface stuck.
    const timer = window.setTimeout(finishReveal, STARTUP_FADE_MS + 50);
    return () => window.clearTimeout(timer);
  }, [reveal, finishReveal]);

  const cancelStartup = useCallback(() => {
    handoffRef.current = null;
    setCancelled(true);
    setBridgeStatus('connecting');
    setBridgeStatusDetail(null);
  }, []);

  const restartStartup = useCallback(() => {
    setCancelled(false);
    reloadFrame();
  }, [reloadFrame]);

  const copyOrphanDraft = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(orphanDraft);
      clearAssistantStartupDraft(userId, orphanDraft);
      setOrphanDraft('');
    } catch {
      // Keep the notice: the text is still selectable in place.
    }
  }, [orphanDraft, userId]);

  const dismissOrphanDraft = useCallback(() => {
    clearAssistantStartupDraft(userId, orphanDraft);
    setOrphanDraft('');
  }, [orphanDraft, userId]);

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

  const retryable = presentation && RETRYABLE_BRIDGE_FAILURES.has(bridgeStatusDetail);
  const startupError = cancelled
    ? { tone: 'info', title: 'Запуск остановлен', description: 'Изолированная среда ассистента не запущена. Текст сообщения сохранён.' }
    : effectiveBridgeStatus === 'unavailable' && presentation
      ? { title: presentation.chip, description: presentation.description }
      : null;
  const startupSteps = [
    { id: 'account', state: 'done', label: 'Учётная запись подтверждена' },
    cancelled ? { id: 'runtime', state: 'pending', label: 'Защищённая среда не запущена' } : runtimeStep(effectiveBridgeStatus, bridgeStatusDetail),
    cancelled ? { id: 'interface', state: 'pending', label: 'Интерфейс не загружен' } : interfaceStep(startup.frameLoaded, startup.booting, startup.shell),
  ];
  const startupActions = cancelled
    ? <Button variant="contained" size="small" onClick={restartStartup}>Запустить снова</Button>
    : startupError
      ? (retryable ? <Button variant="contained" size="small" onClick={reloadFrame}>Повторить подключение</Button> : null)
      : <Button size="small" color="inherit" onClick={cancelStartup}>Остановить запуск</Button>;

  return (
    <AiAgentShell
      presentation={covering ? null : presentation}
      onRetry={retryable ? reloadFrame : undefined}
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
        <Box sx={{ position: 'relative', height: '100%', display: 'flex', flexDirection: 'column' }}>
          {orphanDraft && !covering ? (
            <Box role="status" data-testid="assistant-startup-orphan"
              sx={{ flex: '0 0 auto', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, px: 2, py: 0.75, borderBottom: 1, borderColor: 'divider', bgcolor: 'background.paper', color: 'text.primary' }}>
              <Typography component="span" variant="body2" sx={{ flex: '1 1 260px', minWidth: 0 }}>
                Текст, набранный во время запуска, не удалось перенести в чат автоматически.
              </Typography>
              <Button size="small" onClick={copyOrphanDraft}>Скопировать текст</Button>
              <Button size="small" color="inherit" onClick={dismissOrphanDraft}>Скрыть</Button>
              <Box component="pre" tabIndex={0} aria-label="Текст, набранный во время запуска"
                sx={{ flexBasis: '100%', m: 0, maxHeight: '6.5em', overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit', fontSize: 13, color: 'text.secondary' }}>
                {orphanDraft}
              </Box>
            </Box>
          ) : null}
          <Box sx={{ position: 'relative', flex: 1, minHeight: 0 }}>
            {cancelled ? null : (
              <iframe
                key={frameSession.instance}
                ref={iframeRef}
                title="HUB Assistant"
                src={frameSrc}
                sandbox={hostAvailable ? 'allow-scripts allow-same-origin' : 'allow-scripts'}
                referrerPolicy="no-referrer"
                onLoad={handleFrameLoad}
                // While covered the frame keeps booting underneath but is inert: it cannot take focus or
                // keystrokes from the startup draft. It becomes interactive when the handoff starts.
                {...(covering && reveal === 'covered' ? { inert: '' } : {})}
                style={{ display: 'block', width: '100%', height: '100%', border: 0 }}
              />
            )}
            {covering ? (
              <AssistantStartupSurface
                steps={startupSteps}
                statusText={statusSentence(startupSteps, startupError)}
                draft={draft}
                onDraftChange={setDraft}
                draftReadOnly={reveal !== 'covered'}
                draftRef={draftRef}
                onCompositionChange={setComposing}
                draftHint={reveal === 'covered'
                  ? (startupError ? 'Текст сохранится до повторного подключения.' : DRAFT_HINT_TYPING)
                  : 'Переносим текст в чат…'}
                error={startupError}
                actions={reveal === 'covered' ? startupActions : null}
                leaving={reveal === 'leaving'}
                onLeft={finishReveal}
              />
            ) : null}
          </Box>
        </Box>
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

  if (evidence === undefined) return <AiAgentCheckingSession userId={userId} />;

  if (!evidence) {
    const temporary = sessionFailure === 'temporary';
    if (temporary && isWebView2OpenCodeHostAvailable()) {
      return (
        <AiAgentStartupStage
          userId={userId}
          steps={[
            { id: 'account', state: 'active', label: 'Восстанавливаем соединение с сервером' },
            { id: 'runtime', state: 'pending', label: 'Защищённая среда' },
            { id: 'interface', state: 'pending', label: 'Интерфейс' },
          ]}
          error={{ tone: 'info', title: 'Соединение с сервером прервано', description: 'Проверяем подключение автоматически; после восстановления ассистент запустится сам.' }}
        />
      );
    }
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

function AiAgentCheckingSession({ userId = null }) {
  // Inside HUB Desktop the startup surface paints with the route; a plain browser keeps the short message.
  if (isWebView2OpenCodeHostAvailable()) {
    return (
      <AiAgentStartupStage
        userId={userId}
        steps={[
          { id: 'account', state: 'active', label: 'Проверяем учётную запись' },
          { id: 'runtime', state: 'pending', label: 'Защищённая среда' },
          { id: 'interface', state: 'pending', label: 'Интерфейс' },
        ]}
      />
    );
  }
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
  useFirstPaintMark();
  useEffect(() => {
    if (!loading && !userKey) resetAssistantStartupDraft();
  }, [loading, userKey]);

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

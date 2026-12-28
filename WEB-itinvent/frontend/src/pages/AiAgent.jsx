import { createContext, lazy, Suspense, useContext, useLayoutEffect, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Box, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, Stack, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import { useAssistantRoute } from '../components/layout/AssistantOutlet';
import { useAuth } from '../contexts/AuthContext';
import { takeMailAttachment } from '../api/assistantMailAttachment';
import { apiClient } from '../api/http';
import { createAssistantHistoryApi } from '../api/assistantHistory';
import { chatDirectoryAPI } from '../api/chatDirectory';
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
import AssistantStartupSurface, { PackageDownloadButton, STARTUP_FADE_MS } from '../components/aiAgent/AssistantStartupSurface';
import SavedDocumentTransfer from '../components/aiAgent/SavedDocumentTransfer';
import { AssistantButton as Button, AssistantPanel } from '../components/aiAgent/AssistantControls';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession, getStoredUserKey } from '../lib/browserAccountSession';
import { invalidateSWRCacheByPrefix, setSWRCache } from '../lib/swrCache';
import { buildChatAiBotsCacheKeyParts } from './chat/chatCacheKeys';
import { canUseWebAssistant, isOpenCodePwa } from '../lib/assistantAccess';
import { createSharedOpenCodeChannel } from '../lib/sharedOpenCodeChannel';
import { DESKTOP_CAPABILITIES_CHANGED_EVENT, DESKTOP_SHARED_ASSISTANT_CAPABILITY, DESKTOP_WORKSPACE_CHROME_CAPABILITY, isDesktopCapabilityAvailable } from '../lib/desktopBridge';

const OPENCODE_GUI_CANONICAL_URL = 'https://hub-opencode.local/opencode-gui/';
const DesktopActions = lazy(() => import('../components/aiAgent/DesktopActions'));
const DesktopMailSource = lazy(() => import('../components/aiAgent/DesktopMailSource'));
const DesktopTemplateSource = lazy(() => import('../components/aiAgent/DesktopTemplateSource'));
const DesktopHistoryDialog = lazy(() => import('../components/aiAgent/DesktopHistoryDialog'));
const SharedDocuments = lazy(() => import('../components/aiAgent/SharedDocuments'));
const SharedDocflowTasks = lazy(() => import('../components/aiAgent/SharedDocflowTasks'));
const loadAssistantConversation = () => import('./chat/ChatPageContent');
const AssistantConversation = lazy(() => loadAssistantConversation().then(({ ChatPageContent }) => ({
  default: ChatPageContent,
})));

const userIdentityKey = (user) => {
  const id = user?.id;
  if (id !== undefined && id !== null && String(id).trim()) return String(id);
  const username = user?.username;
  return username !== undefined && username !== null && String(username).trim() ? String(username) : '';
};

const createFrameSession = (instance, colorScheme, installPackage = null) => {
  try {
    return { instance, token: generateOpencodeFrameToken(), colorScheme, installPackage };
  } catch {
    return { instance, token: null, colorScheme };
  }
};

const createStartupState = () => ({
  frameLoaded: false, booting: false, shell: false, composer: false, reveal: 'covered',
  packageStatus: null, packageProgress: null, ocrInstall: null,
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
        // Fill the space left by MainLayout, including when a connection banner is visible.
        flex: '1 1 auto',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        position: 'relative',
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
      {permission && (
        <Box sx={{
          position: 'absolute', zIndex: 2, insetInline: 0, mx: 'auto', width: 'min(724px, calc(100% - 20px))',
          bottom: 'min(122px, 32%)', maxHeight: 'min(54%, 480px)', overflowY: 'auto',
          overscrollBehavior: 'contain', borderRadius: '14px', pointerEvents: 'none',
          '& > *': { pointerEvents: 'auto' },
          '& > * + *:not(:empty)': { mt: 1 },
        }}>
          {permission}
        </Box>
      )}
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
// Older GUI kits never report "shell". Once both the frame and the broker are
// ready, allow one short grace period for a late startup message, not a second boot.
const LEGACY_REVEAL_MS = 350;
const HYDRATION_REVEAL_MS = 30_000;
const HANDOFF_ACK_MS = 3000;

const DRAFT_HINT_TYPING = 'Можно начинать печатать. Текст сохранится, а отправка станет доступна после подключения.';

const packageStepLabel = ({ stage, component }) => {
  const name = component === 'ocr' ? 'OCR' : 'ассистента';
  if (stage === 'waiting') return `Ожидаем установки ${name}`;
  if (stage === 'extract') return `Распаковываем файлы ${name}`;
  return `Загружаем файлы ${name}`;
};

const runtimeStep = (bridgeStatus, detail, packageProgress) => {
  if (bridgeStatus === 'ready') return { id: 'runtime', state: 'done', label: 'Защищённая среда готова' };
  if (bridgeStatus === 'unavailable') return { id: 'runtime', state: 'error', label: 'Защищённая среда недоступна' };
  if (packageProgress) return { id: 'runtime', state: 'active', label: packageStepLabel(packageProgress) };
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

// Legacy Desktop reports the bundled installer as a single package.
const BRIDGE_FAILURE_DESCRIPTIONS = {
  'agent-package-failed': 'Не удалось загрузить или установить ассистента и модуль распознавания текста (OCR). Проверьте подключение к сети и свободное место на диске, затем повторите попытку.',
  'artifact-kit-mismatch': 'Комплект агента несовместим с этой сборкой HUB Desktop. Обновите установку целиком — частичное обновление не поддерживается.',
  'relay-unavailable': 'Локальные инструменты недоступны в этом окне. Попробуйте открыть их в главном окне HUB Desktop. Если ошибка повторится, обратитесь к администратору.',
  'relay-start-failed': 'Не удалось запустить встроенный runtime агента. Перезапустите HUB Desktop или обратитесь к администратору.',
  'handshake-timeout': 'Runtime агента не ответил вовремя. Повторите подключение.',
  'assistant-grant-failed': 'Не удалось получить грант доступа ассистента. Обновите страницу или войдите заново.',
  'assistant-grant-invalid': 'Грант доступа ассистента отклонён. Обновите страницу или войдите заново.',
  'bind-rejected': 'Привязка агента отклонена. Перезапустите HUB Desktop и попробуйте снова.',
  'relay-session-conflict': 'В другом окне открыт другой сеанс. Закройте его и повторите подключение.',
  'shared-busy': 'Серверный сеанс занят другим окном или входом. Закройте лишнее окно и повторите подключение.',
  'shared-capacity': 'Сервер ассистента перегружен. Повторите подключение через несколько минут.',
  'shared-disconnected': 'Соединение с серверным сеансом ассистента прервано.',
};
const RETRYABLE_BRIDGE_FAILURES = new Set(['handshake-timeout', 'assistant-grant-failed', 'relay-start-failed', 'agent-package-failed', 'relay-session-conflict', 'shared-busy', 'shared-capacity', 'shared-disconnected']);

const isWebPermissionId = (value) => typeof value === 'string' && /^per_[A-Za-z0-9]{26}$/.test(value);
const isPendingWebPermission = (item) => isWebPermissionId(item?.permissionRequestId)
  && ['websearch', 'webfetch'].includes(item.action)
  && typeof item.target === 'string' && item.target.length > 0 && item.target.length <= 2048;
const sameWebPermission = (item, other) => item.sessionId === other.sessionId
  && item.permissionRequestId === other.permissionRequestId;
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

const Foreground = createContext(true);

function AiAgentFrameSession({ userBinding, bindingId, onBindingInvalidated, shared = false, desktopHistory = false, mobileEmbedded = false, syncHistory = false }) {
  const iframeRef = useRef(null);
  const foreground = useContext(Foreground);
  const { register } = useAssistantRoute();
  const foregroundRef = useRef(foreground);
  useLayoutEffect(() => { foregroundRef.current = foreground; }, [foreground]);
  const approvalPanelRef = useRef(null);
  const approvalTargetRef = useRef(null);
  const approvalOwnedFocus = useRef(false);
  const approvalId = useId();
  const [inlineFrame, setInlineFrame] = useState(null);
  const [sourceRequest, setSourceRequest] = useState(null);
  const [templateRequest, setTemplateRequest] = useState(null);
  const [preparedMail, setPreparedMail] = useState(null);
  const [uploadView, setUploadView] = useState(null);
  const [sessionActivity, setSessionActivity] = useState(null);
  const [transferDocuments, setTransferDocuments] = useState([]);
  // Shared-only surfaces: the held upload approval (frozen bridge info object) and the
  // archive file staged in the portal for the next plain composer submission.
  const [uploadApproval, setUploadApproval] = useState(null);
  // Shared-transcript synchronization warning: bounded Russian status text,
  // cleared when the runtime connection recovers.
  const [historyError, setHistoryError] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [stagedHistory, setStagedHistory] = useState(null);
  const [attachmentError, setAttachmentError] = useState('');
  const [readingMail, setReadingMail] = useState(false);
  const incomingMail = useLocation().state?.mailAttachment;
  const lastMail = useRef(null);
  const stagedHistoryRef = useRef(null);
  const activeSessionRef = useRef(undefined);
  const frameLoadCountsRef = useRef(new Map());
  const nativeAvailable = useMemo(() => isWebView2OpenCodeHostAvailable(), []);
  // The shared server runtime is reachable from any browser: the websocket channel
  // is the host, no WebView2 required. Native installation never applies to it.
  const hostAvailable = shared || nativeAvailable;
  // The portal palette mode is already the resolved one: a `system` preference follows the OS
  // exactly the way the embedded GUI would resolve it itself.
  const colorScheme = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const [frameSession, setFrameSession] = useState(() => createFrameSession(1, colorScheme));
  // The host transport can reconnect without replacing the conversation.
  const submittedSessions = useMemo(() => new Set(), [frameSession.token]);
  // Keep the opaque GUI (including its selected tab and unsent text), not its old transport.
  const [resumeToken, setResumeToken] = useState(null);
  const recovery = useRef({ attempts: 0, readyAt: 0 });
  const resuming = resumeToken?.frame === frameSession.token && Boolean(resumeToken);
  const [bridgeStatus, setBridgeStatus] = useState(hostAvailable ? 'connecting' : 'unavailable');
  const [bridgeStatusDetail, setBridgeStatusDetail] = useState(null);
  const [permissionState, setPermissionState] = useState(emptyPermissionState);
  const userId = userBinding.hubUserId;
  const { hasPermission } = useAuth();
  const [draft, setDraft] = useAssistantStartupDraft(userId);
  // Startup presentation for the current frame instance only: every reload starts covered again.
  // reveal: covered -> handoff (draft frozen, sent to the stock composer) -> leaving (fade) -> revealed.
  const [startup, setStartup] = useState(createStartupState);
  // Display hint only: undefined is a legacy GUI, null is a draft with no active session.
  const { activeSessionId } = startup;
  activeSessionRef.current = activeSessionId;
  useEffect(() => {
    // Activity tokens are exact-turn invalidations: a session switch or a fresh
    // frame instance must never let a stale prompt/view unblock restored reads.
    setSessionActivity(null);
  }, [activeSessionId, frameSession.token]);
  stagedHistoryRef.current = stagedHistory;
  // A staged archive file is bound to the frame token, the account and the session it
  // was staged in. A draft staged before the first session is promoted into it exactly
  // once; any later session switch drops the file rather than leaking it across.
  useEffect(() => {
    setStagedHistory((current) => {
      if (!current) return null;
      if (current.token !== frameSession.token) return null;
      if (activeSessionId === undefined) return current;
      if (current.sessionId == null && typeof activeSessionId === 'string') {
        return { ...current, sessionId: activeSessionId };
      }
      if (current.sessionId && current.sessionId !== activeSessionId) return null;
      return current;
    });
  }, [activeSessionId, frameSession.token]);
  const visibleInTab = (item) => (!shared && activeSessionId === undefined) || (typeof activeSessionId === 'string' && item?.sessionId === activeSessionId);
  const preparedMailId = visibleInTab(preparedMail) ? preparedMail?.id ?? null : null;
  const [cancelled, setCancelled] = useState(false);
  const [orphanDraft, setOrphanDraft] = useState('');
  const controllerRef = useRef(null);
  // Live shared-channel send slot for web consent replies: the reply must travel
  // the same authenticated websocket the request arrived on, never the native host
  // bridge and never the frame. Cleared synchronously with the effect cleanup.
  const sharedReplyRef = useRef(null);
  const packageRestarted = useRef(false);
  const consumedInstallToken = useRef(null);
  const handoffRef = useRef(null);
  const draftRef = useRef(null);
  const [composing, setComposing] = useState(false);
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

  const reloadFrame = useCallback((nextColorScheme, installPackage = null, retryBudget = null) => {
    frameLoadCountsRef.current.clear();
    handoffRef.current = null;
    setBridgeStatus(hostAvailable ? 'connecting' : 'unavailable');
    setBridgeStatusDetail(null);
    setPermissionState(emptyPermissionState());
    setStartup(createStartupState());
    // Click handlers pass their event instead of a scheme: only an explicit dark/light overrides.
    const scheme = nextColorScheme === 'dark' || nextColorScheme === 'light' ? nextColorScheme : undefined;
    setResumeToken(null);
    recovery.current = retryBudget ?? { attempts: 0, readyAt: 0 };
    setFrameSession((current) => createFrameSession(current.instance + 1, scheme ?? current.colorScheme, installPackage));
  }, [hostAvailable]);

  const handlePackageProgress = useCallback((packageProgress) => {
    // A fast GUI can report shell (or even acknowledge a draft) before Desktop reports
    // installation. That frame will be replaced, so keep the editable draft in the portal.
    const handoff = handoffRef.current;
    if (handoff) {
      handoffRef.current = null;
      if (handoff.text && !readAssistantStartupDraft(userId)) setDraft(handoff.text);
      setOrphanDraft('');
    }
    setStartup((current) => ({ ...current, reveal: 'covered', packageProgress }));
  }, [userId, setDraft]);

  // A portal theme switch cannot reach the cross-origin isolated frame: scoped storage is sealed
  // inside it and the frame bridge carries no live theme channel. The embedded GUI follows the
  // portal on its next startup. A retained frame can own a live turn, an unsent
  // draft or an unconfirmed file. Never destroy it for a theme change.
  useEffect(() => {
    if (!foreground || (register && startup.reveal === 'revealed')
      || frameSession.installPackage || startup.packageStatus?.agentInstalled === false
      || frameSession.colorScheme === colorScheme) return;
    reloadFrame(colorScheme);
  }, [foreground, register, startup.reveal, colorScheme, frameSession.colorScheme,
    frameSession.installPackage, startup.packageStatus, reloadFrame]);

  useEffect(() => {
    if (!frameSession.token || cancelled) return undefined;
    // A trusted click authorizes only one controller. Replayed effects, reconnects
    // and frame reloads must never retry a download.
    if (frameSession.installPackage) {
      if (consumedInstallToken.current === frameSession.token) {
        reloadFrame();
        return undefined;
      }
      consumedInstallToken.current = frameSession.token;
    }

    const grantRequest = new AbortController();
    if (shared && resuming && !resumeToken.account.isCurrent()) {
      setBridgeStatus('unavailable');
      setBridgeStatusDetail('shared-disconnected');
      return undefined;
    }
    // Presentation-only flag latch: the backend grant profile is the single source, the
    // bridge re-checks this closure at decision time, and a grant rotation clears any held
    // prompt before the new grant crosses the bridge.
    let mailDraftEnabled = false;
    let sourceEnabled = false;
    let mailSendEnabled = false;
    // Web consent is a v4 shared capability: native frames keep their existing host
    // pipeline, a shared frame processes web state only while the grant advertises it.
    let webAllowed = !shared;
    // The shared transport owns exactly one lazy websocket per channel. A retryable
    // remote close rebinds through a verified recovery onto the same opaque frame;
    // anything else stays terminal: never replayed, never queued.
    const frameAccount = captureBrowserAccountSession();
    let controller = null;
    let retryTimer = null;
    let recovering = false;
    let terminal = false;
    const isCurrent = () => frameAccount.isCurrent() && frameAccount.userKey === String(userId);
    const stopRecovery = () => {
      recovering = false;
      window.clearTimeout(retryTimer);
      window.removeEventListener('storage', checkRecoveryAccount);
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, checkRecoveryAccount);
    };
    const checkRecoveryAccount = () => {
      if (!recovering || isCurrent()) return;
      stopRecovery();
      controller?.disconnect('shared-disconnected');
    };
    const recoverTransport = () => {
      if (grantRequest.signal.aborted || recovering || terminal) return;
      const suspended = controller?.suspendSharedTransport();
      const budget = recovery.current;
      // A never-bound cold start has nothing to suspend: it recovers only through a
      // fresh frame, never through a fake resume of the unready one.
      const coldStart = !suspended && !resuming && !controller?.isHostReady();
      if (suspended && Date.now() - budget.readyAt >= 60000) budget.attempts = 0;
      if ((!suspended && !resuming && !coldStart) || !isCurrent() || budget.attempts >= 3) {
        controller?.disconnect('shared-disconnected');
        return;
      }
      if (coldStart || (resuming && !suspended)) {
        // The unready controller's own handshake deadline is independent of the server
        // bind deadline: once recovery is agreed, its pending timer must not fire into
        // the delayed retries, and its silent socket is disposed so no late traffic
        // can reach the next attempt.
        controller?.cancelPendingSharedOpen();
        channel?.dispose();
      }
      recovering = true;
      sharedReplyRef.current = null;
      setPermissionState(emptyPermissionState());
      setStagedHistory((entry) => (entry?.file.fromMail ? entry : null));
      setBridgeStatus('reconnecting');
      setBridgeStatusDetail(null);
      window.addEventListener('storage', checkRecoveryAccount);
      window.addEventListener(BROWSER_ACCOUNT_EVENT, checkRecoveryAccount);
      const retry = async () => {
        if (grantRequest.signal.aborted || !recovering) return;
        if (!isCurrent()) return checkRecoveryAccount();
        try {
          const { data } = await apiClient.get('/assistant/session-binding', { signal: grantRequest.signal, timeout: 10000 });
          if (grantRequest.signal.aborted || !recovering) return;
          if (!isCurrent()) return checkRecoveryAccount();
          if (data?.sharedOpenCode !== true || data.hubUserId !== userId || data.bindingId !== bindingId
            || data.sessionGeneration !== userBinding.sessionGeneration || data.hubUsername !== userBinding.hubUsername) {
            stopRecovery();
            controller?.disconnect('shared-disconnected');
            return;
          }
          if (coldStart) {
            // A cold bind never produced a live runtime to resume: only a fresh frame
            // instance may open, carrying the same bounded retry budget.
            reloadFrame(undefined, null, budget);
            return;
          }
          // Object identity starts a new controller. The frame URL never changes.
          setResumeToken({ frame: frameSession.token, account: frameAccount, streams: suspended ?? resumeToken.streams });
        } catch (error) {
          if (grantRequest.signal.aborted || !recovering) return;
          if (![401, 403, 409].includes(error?.response?.status) && budget.attempts < 3) {
            schedule();
            return;
          }
          stopRecovery();
          controller?.disconnect('shared-disconnected');
        }
      };
      const schedule = () => {
        const delay = [1000, 2500, 5000][budget.attempts++];
        retryTimer = window.setTimeout(retry, delay);
      };
      schedule();
    };
    const handleHost = (data) => {
      if (recovering) return;
      if (grantRequest.signal.aborted) return;
      if (webAllowed && data?.version === 1 && data.instanceId === frameSession.token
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
            const present = new Set(pending.filter((item) => item.sessionId === data.sessionId).map((item) => item.permissionRequestId));
            pending.push(...[...incoming.values()].filter((item) => !present.has(item.permissionRequestId)));
            return {
              ...current,
              pending: pending.slice(0, 32),
              overflow: data.overflow === true || pending.length > 32,
              overflowSessionId: data.sessionId,
              notice: pending.length ? '' : current.notice,
            };
          });
        } else if (data.type === 'opencode.webPermission') {
          const validId = isWebPermissionId(data.permissionRequestId);
          const isPending = isPendingWebPermission(data);
          setPermissionState((current) => {
            if (isPending) {
              if (current.pending.some((item) => sameWebPermission(item, data))) return current;
              if (current.pending.length >= 32) return { ...current, overflow: true, overflowSessionId: data.sessionId };
              return { ...current, pending: [...current.pending, data], notice: '' };
            }
            if (!validId) return current;
            const pending = current.pending.filter((item) => !sameWebPermission(item, data));
            return pending.length === current.pending.length ? current : { ...current, pending };
          });
        }
      }
      if (webAllowed && data?.version === 1 && (data.type === 'opencode.responseStart' || data.type === 'opencode.error')) {
        setPermissionState((current) => {
          if (!current.reply || current.reply.requestId !== data.requestId) return current;
          if (data.status !== 204 && data.status !== 404)
            return { ...current, reply: { ...current.reply, failed: true } };
          const remaining = current.pending.filter((item) => !sameWebPermission(item, current.reply));
          return {
            pending: remaining,
            reply: null,
            noticeSessionId: current.reply.sessionId,
            notice: remaining.length ? ''
              : data.status === 404 ? 'Веб-запрос больше не ожидает решения.'
                : current.reply.decision === 'once' ? 'Веб-запрос разрешён. Результат появится в диалоге.' : '',
          };
        });
      }
      controller?.handleHostMessage(data);
    };
    const channel = shared ? createSharedOpenCodeChannel({
      instanceId: frameSession.token,
      onMessage: (data) => handleHost(data),
      onDisconnect: (reason) => { stopRecovery(); controller?.disconnect(reason); },
      onTransportLoss: recoverTransport,
      isCurrent,
    }) : null;
    sharedReplyRef.current = channel?.postMessage ?? null;
    controller = createOpencodeFrameBridgeController({
      token: frameSession.token,
      userBinding,
      historyApi: syncHistory ? createAssistantHistoryApi({
        bindingId,
        signal: grantRequest.signal,
        isCurrent,
        onError: setHistoryError,
      }) : null,
      getFrameWindow: () => iframeRef.current?.contentWindow ?? null,
      postToHost: shared ? channel.postMessage : postOpenCodeHostMessage,
      onSharedOpenTimeout: shared ? recoverTransport : null,
      installPackage: frameSession.installPackage,
      onPackageStatus: (packageStatus) => {
        if (!packageStatus.agentInstalled) handlePackageProgress(null);
        setStartup((current) => ({ ...current, packageStatus }));
      },
      onPackageProgress: handlePackageProgress,
      onOcrInstall: (ocrInstall) => setStartup((current) => ({ ...current, ocrInstall })),
      onBridgeStatusChange: (value, detail) => {
        if (grantRequest.signal.aborted) return;
        if (value === 'ready') {
          markStartup('runtime-ready');
          recovery.current.readyAt = Date.now();
          setHistoryError('');
        }
        if (value === 'unavailable' && (detail === 'agent-package-ready' || detail === 'agent-package-failed')) {
          // Setup can fail even before the first progress report.
          handlePackageProgress(null);
          if (detail === 'agent-package-ready' && !packageRestarted.current) {
            packageRestarted.current = true;
            reloadFrame();
            return;
          }
          // A second installation result must not create an automatic open loop.
          setBridgeStatus('unavailable');
          setBridgeStatusDetail('agent-package-failed');
          return;
        }
        if (value === 'unavailable') {
          terminal = true;
          stopRecovery();
        }
        if (shared && resuming && value === 'connecting') {
          setBridgeStatus('reconnecting');
          setBridgeStatusDetail(null);
          return;
        }
        setBridgeStatus(value);
        setBridgeStatusDetail(typeof detail === 'string' ? detail : null);
      },
      onFrameStartup: handleFrameStartup,
      onActiveSession: (activeSessionId) => {
        if (!grantRequest.signal.aborted) {
          setStartup((current) => current.activeSessionId === activeSessionId ? current : { ...current, activeSessionId });
        }
      },
      onTemplateRequest: setTemplateRequest,
      isForeground: () => foregroundRef.current,
      submittedSessions,
      shared,
      resumedFrame: resuming ? { sessionId: activeSessionRef.current, streams: resumeToken.streams } : null,
      onSharedUploadRequest: shared ? setUploadApproval : undefined,
      getStagedAttachment: () => {
        const entry = stagedHistoryRef.current;
        if (!entry || entry.token !== frameSession.token) return null;
        if (!entry.account.isCurrent() || entry.account.userKey !== String(userId)) return null;
        if (!frameAccount.isCurrent() || frameAccount.userKey !== String(userId)) return null;
        const currentSession = activeSessionRef.current;
        if (entry.sessionId && typeof currentSession === 'string' && entry.sessionId !== currentSession) return null;
        return entry.file;
      },
      onStagedForwarded: (file) => {
        setStagedHistory((current) => (current?.file === file ? null : current));
        setAttachmentError('');
      },
      isMailDraftEnabled: () => mailDraftEnabled,
      // Mail-send automation (composer-upload pickup) lives only while this exact
      // account holds an unaborted grant: anything less must never even scan.
      isMailSendEnabled: () => mailSendEnabled && !grantRequest.signal.aborted && frameAccount.isCurrent() && frameAccount.userKey === String(userId),
      onMailSourceRequest: (request) => {
        if (grantRequest.signal.aborted) return;
        setSourceRequest(sourceEnabled && request ? request : null);
      },
      onPromptObserved: ({ sessionId, inputId, text }) => {
        // Fire-and-forget mirror for the server-side send review (recipient anchor /
        // content-conflict annotations on confirmation cards). In-memory and short-TTL
        // on the server; a failure only degrades annotations, never the prompt itself.
        // Only while this exact account holds the unaborted grant: the observation is
        // correlated to the exact admitted input id, never to a foreign session.
        if (grantRequest.signal.aborted || !isCurrent()) return;
        apiClient.post('/assistant/input-observations', { session_id: sessionId, input_id: inputId, text }, { signal: grantRequest.signal }).catch(() => {});
      },
      onUploadTurnViewed: (sessionId) => setUploadView({ sessionId }),
      onSessionActivity: shared ? setSessionActivity : undefined,
      getAssistantGrant: async () => {
        try {
          const { data } = await apiClient.post('/assistant/grant', { binding_id: bindingId }, { signal: grantRequest.signal });
          if (grantRequest.signal.aborted || recovering || (shared && !isCurrent())) throw new Error('assistant grant superseded');
          if (!grantRequest.signal.aborted) {
            // Mailbox and draft actions are receipts of the respective scope: the shared
            // server runtime never mints a mailbox intent, its mail cards arrive through
            // the draft-only shared-actions channel and stay portal-confirmable only.
            const inlineAllowed = shared ? data.shared_inline_actions === true : data.inline_actions === true;
            mailDraftEnabled = shared ? inlineAllowed && data.shared_mail_actions === true : data.mail_draft_intent === true;
            mailSendEnabled = mailDraftEnabled && (shared || data.mail_send_preview === true);
            sourceEnabled = mailSendEnabled && inlineAllowed && !(shared && data.shared_mail_thread_drafts === true);
            webAllowed = !shared || data.shared_web_permissions === true;
            if (shared && !webAllowed) setPermissionState({ pending: [], reply: null, notice: '' });
            if (!sourceEnabled) {
              setSourceRequest(null);
              setPreparedMail(null);
            }
            setInlineFrame(inlineAllowed ? frameSession.token : null);
          }
          return {
            grant: data.grant,
            expiresAt: data.expiresAt ?? data.expires_at,
            profile: data.profile,
            ...(data.employee ? { employee: data.employee } : {}),
          };
        } catch (error) {
          if (!grantRequest.signal.aborted && !recovering && !terminal && !resuming && [401, 403, 409].includes(error?.response?.status)) onBindingInvalidated();
          throw error;
        }
      },
    });

    controllerRef.current = controller;
    const frameListener = (event) => controller.handleFrameMessage(event);
    window.addEventListener('message', frameListener);

    const webview = window.chrome?.webview;
    let removeHostListener;
    if (!shared && typeof webview?.addEventListener === 'function') {
      // Native and shared frames share exactly one host-message pipeline: the same
      // validation, the same web-consent state machine, the same controller handoff.
      const hostListener = (event) => handleHost(event?.data);
      webview.addEventListener('message', hostListener);
      removeHostListener = () => webview.removeEventListener('message', hostListener);
    }

    // Eager open: the grant fetch and native broker bind are overlapped with the multi-second
    // iframe boot instead of waiting for its hello. Listeners are already wired, so no host
    // result can be missed, and latched states reach the frame when its hello eventually arrives.
    controller.start();

    return () => {
      grantRequest.abort();
      stopRecovery();
      window.removeEventListener('message', frameListener);
      removeHostListener?.();
      // Dispose synchronously so a same-user reload/account switch cannot bind the replacement
      // iframe before the old native broker revocation has been posted. Controller internals make
      // this revoke idempotent, including React StrictMode cleanup/setup pairs.
      controller.dispose();
      channel?.dispose();
      // The reply slot dies synchronously with its channel: a later decide on an
      // unmounted or reloaded frame must find no live transport rather than post
      // a consent into a replacement socket of another session generation.
      if (sharedReplyRef.current === channel?.postMessage) sharedReplyRef.current = null;
      if (controllerRef.current === controller) controllerRef.current = null;
      setSourceRequest(null);
      setTemplateRequest(null);
      setPreparedMail(null);
      setUploadApproval(null);
      // A transport change can reuse this frame. Keep the opaque selection only
      // for that exact account and frame, never a document buffer or consent.
      setStagedHistory((entry) => (entry?.file.fromMail && entry.account.isCurrent()
        && entry.token === frameSession.token ? entry : null));
    };
  }, [submittedSessions, frameSession.token, frameSession.installPackage, cancelled, userBinding, bindingId, onBindingInvalidated, handleFrameStartup, handlePackageProgress, reloadFrame, shared, resuming, resumeToken, syncHistory]);

  // Visibility-driven transcript maintenance: bootstrap re-scan, remote revision
  // discovery and pending recovery run only while the surface is actually visible.
  useEffect(() => {
    if (!syncHistory) return undefined;
    const notify = () => {
      if (foreground && document.visibilityState === 'visible') controllerRef.current?.notifyHistoryVisible();
      else controllerRef.current?.notifyHistoryHidden();
    };
    notify();
    window.addEventListener('focus', notify);
    document.addEventListener('visibilitychange', notify);
    return () => {
      window.removeEventListener('focus', notify);
      document.removeEventListener('visibilitychange', notify);
      controllerRef.current?.notifyHistoryHidden();
    };
  }, [foreground, syncHistory, frameSession.token, bridgeStatus]);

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
    if (!hostAvailable || !frameSession.token) return null;
    const params = new URLSearchParams();
    params.set('hubBridgeToken', frameSession.token);
    // The GUI pins its boot color scheme to this parameter (upstream patch 0017); it is the only
    // channel that reaches the cross-origin canonical frame, so it rides in every frame URL.
    params.set('color-scheme', frameSession.colorScheme);
    if (Number.isSafeInteger(userBinding?.hubUserId) && userBinding.hubUserId > 0) {
      // Client persistence is scoped only by the stable HUB user id. Session generation intentionally
      // stays out of this key so drafts/tabs survive a normal re-login of the same user.
      params.set('hubUserKey', `u${userBinding.hubUserId}`);
    }
    if (shared) {
      // The shared GUI is served by the HUB web server itself but sandboxed without
      // allow-same-origin, so it runs as an opaque origin exactly like the canonical
      // desktop host: no portal cookies, no portal storage, bridge-only messaging.
      const url = new URL('/opencode-gui/', window.location.origin);
      params.set('hubShared', '1');
      url.search = params.toString();
      return url.toString();
    }
    return `${OPENCODE_GUI_CANONICAL_URL}?${params.toString()}`;
  }, [frameSession.token, frameSession.colorScheme, hostAvailable, userBinding, shared]);

  const effectiveBridgeStatus = hostAvailable ? bridgeStatus : 'unavailable';
  // A failed recovery or policy refusal destroys the opaque frame. Only a verified rebind keeps it.
  const sharedTerminal = shared && effectiveBridgeStatus === 'unavailable'
    && (resuming || bridgeStatusDetail === 'shared-busy' || bridgeStatusDetail === 'shared-capacity' || bridgeStatusDetail === 'shared-disconnected');
  const reconnecting = shared && effectiveBridgeStatus === 'reconnecting';
  const { packageStatus } = startup;
  const agentMissing = packageStatus?.agentInstalled === false;
  const packageProgress = !cancelled && effectiveBridgeStatus === 'connecting' ? startup.packageProgress : null;
  const presentation = bridgeErrorPresentation(effectiveBridgeStatus, Boolean(frameSession.token), bridgeStatusDetail, hostAvailable);
  // The startup surface exists only where a real runtime can start: inside HUB Desktop with a frame token.
  const covering = hostAvailable && Boolean(frameSession.token) && startup.reveal !== 'revealed';
  const reveal = startup.reveal;

  const canRemember = !mobileEmbedded && !covering && (effectiveBridgeStatus === 'ready' || reconnecting);
  useEffect(() => {
    if (!register || !canRemember) return undefined;
    return register(() => controllerRef.current?.hasRunningTurn() ?? null, !shared);
  }, [register, canRemember, shared]);

  const leaveWithOrphan = useCallback((text) => {
    if (text) setOrphanDraft(text);
    setStartup((current) => (current.reveal === 'covered' || current.reveal === 'handoff'
      ? { ...current, reveal: 'leaving' } : current));
  }, []);

  // Handoff: once the stock composer is painted, freeze the startup draft (after any IME composition)
  // and hand it over exactly once; the draft is cleared only on the frame's acknowledgement.
  useEffect(() => {
    if (!covering || reveal !== 'covered' || !startup.shell || agentMissing || packageProgress || cancelled || composing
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
  }, [covering, reveal, startup.shell, agentMissing, packageProgress, cancelled, composing, effectiveBridgeStatus, userId, leaveWithOrphan]);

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
    if (!covering || reveal !== 'covered' || cancelled || composing || effectiveBridgeStatus !== 'ready') return undefined;
    const delay = !startup.booting && startup.frameLoaded ? LEGACY_REVEAL_MS : HYDRATION_REVEAL_MS;
    const timer = window.setTimeout(() => leaveWithOrphan(readAssistantStartupDraft(userId)), delay);
    return () => window.clearTimeout(timer);
  }, [covering, reveal, cancelled, composing, effectiveBridgeStatus, startup.booting, startup.frameLoaded, userId, leaveWithOrphan]);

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
    packageRestarted.current = false;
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

  const visiblePermissions = permissionState.pending.filter(visibleInTab);
  const pending = effectiveBridgeStatus === 'ready' ? visiblePermissions[0] : null;
  const pendingId = pending?.permissionRequestId;
  const pendingSessionId = pending?.sessionId;
  useEffect(() => {
    const active = document.activeElement;
    if (!foreground) return;
    if (pendingId && (active === document.body || active === iframeRef.current || approvalPanelRef.current?.contains(active))) {
      approvalOwnedFocus.current = true;
      approvalTargetRef.current?.focus();
    } else if (!pendingId && approvalOwnedFocus.current) {
      approvalOwnedFocus.current = false;
      if (active === document.body) iframeRef.current?.focus();
    }
  }, [foreground, pendingId, pendingSessionId]);
  const response = pending && permissionState.reply && sameWebPermission(pending, permissionState.reply) ? permissionState.reply : null;
  // A hidden reply still owns the single native reply slot and its timeout.
  const inFlightReply = permissionState.reply && !permissionState.reply.failed;
  const replyRequestId = permissionState.reply?.requestId;
  const replyFailed = permissionState.reply?.failed === true;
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
    if (!foregroundRef.current || !event.nativeEvent.isTrusted || !pending || pending.instanceId !== frameSession.token || inFlightReply) return;
    // Shared consent is strictly scoped to the tab the request arrived on: a stale
    // or detached button never replies for another session.
    if (shared && (!event.currentTarget.isConnected || activeSessionRef.current !== pending.sessionId)) return;
    const requestId = `permission_${generateOpencodeFrameToken()}`;
    const { instanceId, sessionId, permissionRequestId, action, target } = pending;
    // The consent reply travels the exact transport the request arrived on: the live
    // authenticated shared websocket for a shared frame, the native host bridge else.
    // A dead channel never falls back to another transport — the reply simply dies.
    const send = shared ? sharedReplyRef.current : postOpenCodeHostMessage;
    if (!send) return;
    const sent = send({
      version: 1, type: 'opencode.permissionReply', requestId, instanceId,
      sessionId, permissionRequestId, action, target, decision,
    });
    setPermissionState((current) => ({
      ...current, reply: { requestId, sessionId, permissionRequestId, decision, failed: !sent }, notice: '',
    }));
  };

  const permission = pending ? (
    <AssistantPanel key={`${pendingSessionId}:${pendingId}`} ref={approvalPanelRef} component="section" aria-label="Подтверждение веб-запроса" elevation={0}>
      <Typography id={approvalId} variant="subtitle2">
        {pending.action === 'websearch' ? 'Поисковый запрос для Exa' : 'Адрес веб-страницы'}
      </Typography>
      <Box ref={approvalTargetRef} aria-labelledby={approvalId} component="pre" dir="ltr" tabIndex={0} sx={{
        m: 0, mt: 0.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '20vh', overflow: 'auto',
      }}>{pending.target}</Box>
      <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" justifyContent="flex-end" sx={{ mt: 1 }}>
        <Button disabled={Boolean(inFlightReply)} onClick={(event) => decide(event, 'reject')}>Отклонить</Button>
        <Button variant="contained" disabled={Boolean(inFlightReply)} onClick={(event) => decide(event, 'once')}>
          Разрешить один раз
        </Button>
      </Stack>
      {response && !response.failed ? (
        <LinearProgress aria-label="Отправляем решение" sx={{ mt: 1 }} />
      ) : null}
    </AssistantPanel>
  ) : null;
  const permissionNotice = visibleInTab({ sessionId: permissionState.noticeSessionId }) ? permissionState.notice : '';
  const overflowNotice = permissionState.overflow && visibleInTab({ sessionId: permissionState.overflowSessionId })
    ? 'Показаны не все запросы. Список обновится автоматически; если задача зависла, прервите её.' : '';
  const status = effectiveBridgeStatus === 'ready' ? (
    response?.failed ? 'Не удалось отправить решение. Повторите попытку или прервите задание.'
      : response ? 'Отправляем решение…'
        : pending ? [
          'Требуется подтверждение веб-запроса.',
          overflowNotice,
          visiblePermissions.length > 1 ? `Ожидают подтверждения: ${visiblePermissions.length}` : '',
        ].filter(Boolean).join(' ')
          : permissionNotice || overflowNotice
  ) : '';

  const sharedDocumentsAvailable = shared && typeof activeSessionId === 'string'
    && /^ses_[A-Za-z0-9]{26}$/.test(activeSessionId);
  const retryable = presentation && RETRYABLE_BRIDGE_FAILURES.has(bridgeStatusDetail);
  // Installation belongs to the desktop host; a shared frame can never end up in it.
  const choosePackages = !shared && agentMissing && bridgeStatusDetail === 'agent-package-required';
  const installFailed = !shared && packageStatus && frameSession.installPackage && bridgeStatusDetail === 'agent-package-failed';
  const canInstallOcr = packageStatus?.ocrInstalled === false && packageStatus.ocrBytes > 0;
  const offerOcr = !covering && effectiveBridgeStatus === 'ready' && canInstallOcr;
  const { ocrInstall } = startup;
  const ocrBusy = Boolean(ocrInstall?.component);
  const ocrStatus = ocrBusy ? packageStepLabel(ocrInstall)
    : ocrInstall?.stage === 'ready' ? 'OCR установлен. Распознавание заработает при следующем открытии ассистента.'
      : ocrInstall?.stage === 'unsupported' ? 'Для установки OCR без закрытия чата обновите HUB Desktop.'
        : ocrInstall?.stage === 'failed' ? 'Не удалось установить OCR. Проверьте подключение и свободное место.'
          : 'Для сканов';
  // Stable identity for the whole frame lifetime: DesktopActions effects must not
  // restart on every render of this page.
  const getSharedController = useCallback(() => controllerRef.current, []);

  // The upload approval decision is meaningful exactly once per held info object; a
  // synthetic or detached click never decides anything, and a stale dialog instance
  // simply finds no held request left in the controller.
  const decideUploadApproval = (event, approved) => {
    if (!foregroundRef.current || !event.nativeEvent.isTrusted || !event.currentTarget.isConnected) return;
    const info = uploadApproval;
    setUploadApproval(null);
    if (info) controllerRef.current?.decideSharedUpload(info, approved);
  };

  const cancelStagedTemplate = () => {
    const request = templateRequest;
    if (request?.staged) controllerRef.current?.decideTemplate(request, null);
  };

  // Trusted accept: re-verify the account and the staged entry at click time, read the
  // file bytes only now (never at staging or preview), and re-verify everything again
  // inside stillCurrent before the controller is allowed to forward anything.
  const acceptStagedTemplate = async (event) => {
    if (!foregroundRef.current || !event.nativeEvent.isTrusted || !event.currentTarget.isConnected) return;
    if (readingMail) return;
    const request = templateRequest;
    const transfer = controllerRef.current;
    const entry = stagedHistoryRef.current;
    if (!request?.staged || !entry || entry.file !== request.staged) return;
    if (!entry.account.isCurrent() || entry.account.userKey !== String(userId)) return;
    if (entry.token !== frameSession.token) return;
    // The prompt's own session is the binding scope: a pinned entry must match it
    // exactly, a draft-staged entry may promote into its first session only.
    const sessionMatches = (candidate) => (candidate.sessionId
      ? candidate.sessionId === request.sessionId
      : activeSessionRef.current == null || activeSessionRef.current === request.sessionId);
    if (!sessionMatches(entry)) return;
    let bytes;
    if (entry.file.fromMail) {
      setAttachmentError('');
      setReadingMail(true);
    }
    try {
      bytes = new Uint8Array(await entry.file.arrayBuffer());
    } catch {
      if (entry.file.fromMail && stagedHistoryRef.current?.file === entry.file) {
        setAttachmentError('Не удалось проверить вложение. Повторите попытку или выберите его заново в почте.');
      }
      return;
    } finally {
      if (entry.file.fromMail) setReadingMail(false);
    }
    // File identity rather than entry identity: the draft promotion replaces the entry
    // object with a pinned copy of the same file, which must not invalidate the transfer.
    // The entry itself is only cleared by onStagedForwarded after the prompt carrying
    // the bytes has actually been forwarded — never at decision time.
    const stillCurrent = () => {
      const current = stagedHistoryRef.current;
      return foregroundRef.current && controllerRef.current === transfer && Boolean(current)
        && current.file === entry.file
        && current.token === frameSession.token
        && entry.account.isCurrent()
        && entry.account.userKey === getStoredUserKey()
        && sessionMatches(current);
    };
    if (!stillCurrent()) return;
    transfer?.decideTemplate(
      request, { name: entry.file.name, bytes }, stillCurrent,
    );
  };

  const stageHistoryFile = useCallback(async (file) => {
    if (!file || typeof file.arrayBuffer !== 'function' || typeof file.name !== 'string' || !file.name) return false;
    const account = captureBrowserAccountSession();
    if (!account.isCurrent() || account.userKey !== String(userId)) return false;
    setStagedHistory({
      file,
      token: frameSession.token,
      sessionId: typeof activeSessionRef.current === 'string' ? activeSessionRef.current : null,
      account,
    });
    return true;
  }, [frameSession.token, userId]);

  useLayoutEffect(() => {
    if (!foreground || mobileEmbedded || !incomingMail || lastMail.current === incomingMail
      || covering || effectiveBridgeStatus !== 'ready') return;
    lastMail.current = incomingMail;
    // The last explicit selection replaces the previous one even when two
    // different messages have identically named attachments. On failure keep neither.
    if (templateRequest?.staged) controllerRef.current?.decideTemplate(templateRequest, null);
    stagedHistoryRef.current = null;
    setStagedHistory(null);
    const file = takeMailAttachment(incomingMail, userId, bindingId);
    if (!file || !hasPermission('mail.access') || !hasPermission('chat.ai.use')) {
      setHistoryError('Выбор вложения недоступен. Повторно откройте его из письма.');
      return;
    }
    if ((templateRequest && !templateRequest.staged) || uploadApproval) {
      setHistoryError('Уже выбран файл или ожидается подтверждение. Завершите действие и снова откройте вложение.');
      return;
    }
    setAttachmentError('');
    void stageHistoryFile(file);
  }, [incomingMail, userId, bindingId, stageHistoryFile, hasPermission, foreground, mobileEmbedded, covering,
    effectiveBridgeStatus, templateRequest, uploadApproval]);

  // A stable close identity: the dialog keeps a live native archive session and an
  // inline arrow would reconnect it on every unrelated state change.
  const closeHistoryDialog = useCallback(() => setHistoryOpen(false), []);

  const requestInstall = (event, component) => {
    const canInstall = (component === 'agent' && agentMissing) || (component === 'ocr' && canInstallOcr);
    if (event.nativeEvent.isTrusted !== true || !canInstall) return;
    if (component === 'ocr' && offerOcr) {
      void controllerRef.current?.installOcr();
      return;
    }
    packageRestarted.current = false;
    reloadFrame(undefined, component);
  };
  const ocrButton = canInstallOcr && (
    <PackageDownloadButton component="ocr" bytes={packageStatus.ocrBytes} onInstall={requestInstall} />
  );
  let startupNotice = cancelled
    ? { tone: 'info', title: 'Запуск остановлен', description: 'Изолированная среда ассистента не запущена. Текст сообщения сохранён.' }
    : effectiveBridgeStatus === 'unavailable' && presentation
      ? { title: presentation.chip, description: presentation.description }
      : null;
  let startupSteps = [
    { id: 'account', state: 'done', label: 'Учётная запись подтверждена' },
    cancelled ? { id: 'runtime', state: 'pending', label: 'Защищённая среда не запущена' } : runtimeStep(effectiveBridgeStatus, bridgeStatusDetail, packageProgress),
    cancelled ? { id: 'interface', state: 'pending', label: 'Интерфейс не загружен' } : interfaceStep(startup.frameLoaded, startup.booting, startup.shell),
  ];
  let startupActions = cancelled
    ? <Button variant="contained" size="small" onClick={restartStartup}>Запустить снова</Button>
    : startupNotice
      ? (retryable
        ? (
          <Button variant="contained" size="small" onClick={shared ? onBindingInvalidated : restartStartup}>
            Повторить подключение
          </Button>
        )
        : null)
      : <Button size="small" color="inherit" onClick={cancelStartup}>Остановить запуск</Button>;

  if (choosePackages || installFailed) {
    startupSteps = [];
    startupNotice = installFailed ? {
      title: frameSession.installPackage === 'ocr' ? 'Не удалось установить OCR' : 'Не удалось установить ассистента',
      description: 'Проверьте подключение к сети и свободное место на диске. Для чата OCR не требуется.',
    } : {
      tone: 'info',
      title: 'Для чата скачайте ассистента',
      description: packageStatus.ocrInstalled
        ? 'OCR для распознавания текста на сканах уже установлен.'
        : canInstallOcr
          ? 'OCR распознаёт текст на сканах. Для чата он необязателен, его можно скачать позже.'
          : 'OCR недоступен. Чат работает без него.',
    };
    startupActions = (
      <>
        {agentMissing
          ? <PackageDownloadButton component="agent" bytes={packageStatus.agentBytes} onInstall={requestInstall} />
          : <Button type="button" variant="contained" onClick={restartStartup}>Продолжить без OCR</Button>}
        {ocrButton}
      </>
    );
  } else if (frameSession.installPackage && !startupNotice) {
    const label = packageStepLabel(packageProgress ?? { component: frameSession.installPackage, stage: 'waiting' });
    startupSteps = [{ id: 'runtime', state: 'active', label }];
  }

  return (
    <AiAgentShell
      presentation={covering ? null : presentation}
      onRetry={retryable ? (shared ? onBindingInvalidated : restartStartup) : undefined}
      permission={(
        <>
          {foreground && !reconnecting && permission}
          {(effectiveBridgeStatus === 'ready' || reconnecting) && frameSession.token ? (
            <Box sx={{ display: permission || reconnecting ? 'none' : 'contents' }}>
              {foreground && !reconnecting && !covering && !templateRequest?.staged && visibleInTab(templateRequest) && templateRequest?.instanceId === frameSession.token && controllerRef.current && (
                <Suspense fallback={null}>
                  <DesktopTemplateSource key={templateRequest.requestId} request={templateRequest}
                    controller={controllerRef.current} userId={userId} bindingId={bindingId} />
                </Suspense>
              )}
              {foreground && !reconnecting && !covering && sharedDocumentsAvailable && hasPermission('docflow.read') && (
                <Suspense fallback={null}>
                  <SharedDocflowTasks
                    key={JSON.stringify([frameSession.token, userId, activeSessionId])}
                    userId={userId}
                    sessionId={activeSessionId}
                    getController={getSharedController}
                    activity={sessionActivity?.sessionId === activeSessionId ? sessionActivity : null}
                    canAct={hasPermission('docflow.act')}
                  />
                </Suspense>
              )}
              {!covering && inlineFrame === frameSession.token && (shared
                ? typeof activeSessionId === 'string' && /^ses_[A-Za-z0-9]{26}$/.test(activeSessionId)
                : activeSessionId !== null) && (
                <Suspense fallback={null}>
                  <DesktopActions foreground={foreground && !reconnecting} key={JSON.stringify([frameSession.token, activeSessionId])} userId={userId} bindingId={bindingId}
                    activeSessionId={activeSessionId} preferredId={preparedMailId}
                    getSharedController={shared ? getSharedController : undefined}
                    getReportController={getSharedController}
                    localInstanceId={shared ? undefined : frameSession.token}
                    uploadView={uploadView?.sessionId === activeSessionId ? uploadView : null}
                    availableDocuments={transferDocuments.filter((document) => document.instanceId === frameSession.token
                      && document.sessionId === activeSessionId)} />
                  {foreground && !reconnecting && sourceRequest && visibleInTab(sourceRequest) && !permission && (
                    <DesktopMailSource key={`${sourceRequest.sessionId}:${sourceRequest.inputId}`}
                      request={sourceRequest} userId={userId} bindingId={bindingId} activeSessionId={activeSessionId} shared={shared}
                      onClose={() => setSourceRequest(null)}
                      onPrepared={(link) => {
                        setSourceRequest(null);
                        setPreparedMail({ id: link.id, sessionId: sourceRequest.sessionId });
                      }} />
                  )}
                </Suspense>
              )}
              {foreground && !shared && (
                <SavedDocumentTransfer key={frameSession.token} instanceId={frameSession.token} userId={userId}
                  activeSessionId={activeSessionId} readDocumentMail={controllerRef.current?.readDocumentMail}
                  onDocumentsChange={setTransferDocuments} />
              )}
            </Box>
          ) : null}
          <Typography component="div" role="status" variant="caption"
            sx={{ px: 2, py: status || historyError ? 0.75 : 0, bgcolor: 'background.paper', color: 'text.primary' }}>
            {status}
            {historyError ? (
              <Box component="span" sx={{ display: 'block', color: 'warning.main', overflowWrap: 'anywhere' }}>
                {historyError}
              </Box>
            ) : null}
          </Typography>
        </>
      )}
    >
      {frameSrc ? (
        <Box sx={{ position: 'relative', height: '100%', display: 'flex', flexDirection: 'column' }}>
          {syncHistory && !shared ? (
            <Typography variant="caption" color="text.secondary" sx={{
              flexShrink: 0, px: 1.5, py: 0.25, bgcolor: 'background.paper',
              borderBottom: 1, borderColor: 'divider', textAlign: 'right',
            }}>
              На этом ПК · Общая история
            </Typography>
          ) : null}
          {offerOcr && (
            <Box sx={{
              flexShrink: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end',
              gap: 1, px: 1, py: 0.5, bgcolor: 'background.paper', color: 'text.secondary', borderBottom: 1, borderColor: 'divider',
            }}>
              <Box sx={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere' }}>
                <Typography component="div" role={ocrInstall?.stage === 'failed' ? 'alert' : 'status'} variant="caption">
                  {ocrStatus}
                </Typography>
                {ocrInstall?.stage === 'download' && (
                  <LinearProgress aria-label="Загрузка OCR" variant="determinate"
                    value={Math.floor(100 * ocrInstall.receivedBytes / ocrInstall.totalBytes)} />
                )}
              </Box>
              {ocrBusy ? (
                <Button type="button" size="small" color="inherit" onClick={() => controllerRef.current?.cancelOcr()}>
                  Отменить загрузку OCR
                </Button>
              ) : !['ready', 'unsupported'].includes(ocrInstall?.stage) && ocrButton}
            </Box>
          )}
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
          {foreground && !mobileEmbedded && (shared || stagedHistory?.file.fromMail) && !covering && effectiveBridgeStatus === 'ready'
            && (desktopHistory || stagedHistory || sharedDocumentsAvailable) ? (
            <Box sx={{
              flexShrink: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end',
              gap: 1, px: 1, py: 0.5, bgcolor: 'background.paper', color: 'text.secondary', borderBottom: 1, borderColor: 'divider',
            }}>
              {foreground && !mobileEmbedded && (shared || stagedHistory?.file.fromMail) && !covering && effectiveBridgeStatus === 'ready'
                && (desktopHistory || stagedHistory || sharedDocumentsAvailable) ? (
                <>
                  {stagedHistory ? (
                    <Box sx={{ flex: '1 1 200px', minWidth: 0, display: 'flex', alignItems: 'center', gap: 1 }}>
                      <Typography component="span" variant="caption" sx={{ overflowWrap: 'anywhere' }}>
                        {stagedHistory.file.fromMail ? (
                          <>Вложение из почты «{stagedHistory.file.name}»<br />{stagedHistory.file.label}</>
                        )
                          : `К следующему сообщению приложен файл: ${stagedHistory.file.name}`}
                      </Typography>
                      <Button size="small" color="inherit" onClick={() => {
                        cancelStagedTemplate();
                        setStagedHistory(null);
                        setAttachmentError('');
                      }}>Убрать</Button>
                    </Box>
                  ) : <Box sx={{ flex: '1 1 200px' }} />}
                  {desktopHistory ? (
                    <Button size="small" onClick={() => setHistoryOpen(true)}>История на этом компьютере</Button>
                  ) : null}
                  {sharedDocumentsAvailable ? (
                    <Suspense fallback={null}>
                      <SharedDocuments
                        key={`${frameSession.token}:${activeSessionId}`}
                        getController={() => controllerRef.current}
                        sessionId={activeSessionId}
                        userId={userId}
                      />
                    </Suspense>
                  ) : null}
                </>
              ) : <Box sx={{ flex: '1 1 200px' }} />}
            </Box>
          ) : null}
          <Box sx={{ position: 'relative', flex: 1, minHeight: 0 }}>
            {cancelled || agentMissing || frameSession.installPackage || sharedTerminal ? null : (
              <iframe
                key={frameSession.instance}
                ref={iframeRef}
                title={isOpenCodePwa() ? 'OpenCode' : 'HUB Assistant'}
                src={frameSrc}
                sandbox={shared ? 'allow-scripts' : (hostAvailable ? 'allow-scripts allow-same-origin' : 'allow-scripts')}
                referrerPolicy="no-referrer"
                onLoad={handleFrameLoad}
                // While covered the frame keeps booting underneath but is inert: it cannot take focus or
                // keystrokes from the startup draft. It becomes interactive when the handoff starts.
                {...(!foreground || reconnecting || (covering && reveal === 'covered') ? { inert: '' } : {})}
                style={{ display: 'block', width: '100%', height: '100%', border: 0 }}
              />
            )}
            {reconnecting && !covering && (
              <Stack role="status" alignItems="center" justifyContent="center" sx={{ position: 'absolute', inset: 0, bgcolor: 'background.paper', color: 'text.primary' }}>
                <Typography variant="body2">Восстанавливаем соединение с ассистентом…</Typography>
              </Stack>
            )}
            {covering ? (
              <AssistantStartupSurface
                steps={startupSteps}
                packageProgress={packageProgress}
                statusText={statusSentence(startupSteps, startupNotice)}
                draft={draft}
                onDraftChange={setDraft}
                draftReadOnly={reveal !== 'covered'}
                draftRef={draftRef}
                onCompositionChange={setComposing}
                draftHint={reveal === 'covered'
                  ? (startupNotice && !choosePackages ? 'Текст сохранится до повторного подключения.' : DRAFT_HINT_TYPING)
                  : 'Переносим текст в чат…'}
                error={startupNotice}
                actions={reveal === 'covered' ? startupActions : null}
                leaving={reveal === 'leaving'}
                skipFade={!startup.shell && !startup.booting}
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
      {foreground && <Dialog
        open={Boolean(uploadApproval)}
        onClose={() => {
          // Escape/backdrop is a rejection, never an approval: canceling needs no trusted click.
          const info = uploadApproval;
          setUploadApproval(null);
          if (info) controllerRef.current?.decideSharedUpload(info, false);
        }}
        aria-labelledby="shared-upload-approval-title"
      >
        <DialogTitle id="shared-upload-approval-title">Передать файл в общий диалог OpenCode?</DialogTitle>
        <DialogContent>
          <Typography variant="body2">
            {`Файл ${String(uploadApproval?.extension || '').toUpperCase()} будет загружен на сервер HUB и станет доступен в этом диалоге на других устройствах.`}
          </Typography>
          {['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'csv', 'tsv'].includes(String(uploadApproval?.extension || '').toLowerCase()) && (
            <Typography variant="body2" sx={{ mt: 1 }}>
              Если вы попросите отправить документ по почте, HUB сохранит копию в «Моих файлах» на 7 дней и прикрепит её к черновику. Отправку нужно подтвердить отдельно.
            </Typography>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={(event) => decideUploadApproval(event, false)}>Отмена</Button>
          <Button variant="contained" onClick={(event) => decideUploadApproval(event, true)}>Передать файл</Button>
        </DialogActions>
      </Dialog>}
      {foreground && <Dialog
        open={Boolean(templateRequest?.staged) && !covering}
        onClose={cancelStagedTemplate}
        aria-labelledby="staged-history-confirm-title"
      >
        <DialogTitle id="staged-history-confirm-title">
          {templateRequest?.staged?.fromMail ? 'Передать вложение ассистенту?' : 'Передать историю в общий диалог OpenCode?'}
        </DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ mb: 1 }}>
            {templateRequest?.staged?.fromMail
              ? (
                <>
                  {templateRequest.staged.label}<br />
                  <strong>{templateRequest.staged.name}</strong><br />
                  Ассистент получит выбранный файл и ваше сообщение. Модель может обработать содержимое файла через шлюз HUB.
                </>
              )
              : templateRequest?.staged ? `Файл «${templateRequest.staged.name}» будет загружен на сервер HUB вместе с сообщением:` : ''}
          </Typography>
          <Box component="pre" tabIndex={0} sx={{
            m: 0, maxHeight: '30vh', overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
            font: 'inherit', fontSize: 13, color: 'text.secondary',
          }}>
            {templateRequest?.text || ''}
          </Box>
          {attachmentError && templateRequest?.staged?.fromMail && (
            <Typography role="alert" color="error" sx={{ mt: 1 }}>{attachmentError}</Typography>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={cancelStagedTemplate}>Отмена</Button>
          <Button variant="contained" disabled={readingMail} onClick={(event) => { void acceptStagedTemplate(event); }}>
            {readingMail ? 'Проверяю файл…' : templateRequest?.staged?.fromMail ? 'Передать ассистенту' : 'Передать и отправить'}
          </Button>
        </DialogActions>
      </Dialog>}
      {foreground && historyOpen && shared && desktopHistory ? (
        <Suspense fallback={null}>
          <DesktopHistoryDialog
            key={frameSession.token}
            userId={userId}
            onAttach={stageHistoryFile}
            onClose={closeHistoryDialog}
            postToHost={postOpenCodeHostMessage}
            renderBinding={(renderBound) => (
              <AiAgentBoundSession userId={userId} renderBound={renderBound} />
            )}
          />
        </Suspense>
      ) : null}
    </AiAgentShell>
  );
}

function AiAgentBoundSession({ userId, onBindingInvalidated, renderBound, primary = false }) {
  const route = useAssistantRoute();
  const active = !primary || route.active;
  const [rechecking, setRechecking] = useState(false);
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!active || !rechecking) {
      setWaiting(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setWaiting(true), 500);
    return () => window.clearTimeout(timer);
  }, [active, rechecking]);
  useLayoutEffect(() => { if (!active) setRechecking(true); }, [active]);
  const [evidence, setEvidence] = useState(undefined);
  const [sessionFailure, setSessionFailure] = useState(null);
  useEffect(() => {
    if (!active) return undefined;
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
        const { data } = await apiClient.get('/assistant/session-binding', { signal: controller.signal, timeout: 10000 });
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
        setRechecking(false);
        const sharedOpenCode = data.sharedOpenCode === true;
        const openCodeHistory = data.openCodeHistory === true;
        setEvidence((previous) => (
          previous?.bindingId === data.bindingId && previous.binding.hubUsername === binding.hubUsername
            && previous.sharedOpenCode === sharedOpenCode && previous.openCodeHistory === openCodeHistory
            ? previous
            : { binding, bindingId: data.bindingId, sharedOpenCode, openCodeHistory }
        ));
      } catch (error) {
        if (controller.signal.aborted) return;
        const code = error?.response?.status;
        const temporary = [408, 500, 502, 503, 504].includes(code)
          || ['ERR_NETWORK', 'ETIMEDOUT', 'ECONNABORTED'].includes(error?.code);
        if (primary && temporary) {
          // A temporary binding failure hides the frame. Only a successful check
          // can show it again. The grant watchdog still enforces the real expiry.
          setRechecking(true);
          if (retryAttempt >= 2) {
            setSessionFailure('temporary');
            setEvidence((previous) => previous ?? null);
          }
          scheduleRetry();
          retryAttempt += 1;
          return;
        }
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
  }, [userId, active, primary]);

  if (renderBound && !evidence) {
    return (
      <Typography role={evidence === undefined ? 'status' : 'alert'} sx={{ p: 2 }}>
        {evidence === undefined ? 'Проверяем доступ…' : sessionFailure === 'temporary' ? 'Восстанавливаем соединение…' : 'Войдите в HUB повторно.'}
      </Typography>
    );
  }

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
  // Archive-style consumers reuse the account/session verification and focus retry but
  // render their own bounded surface: no iframe and no startup draft surface for them.
  if (primary && renderBound && route.register) {
    // Keep the frame in place, but never paint the previous user's data or a
    // confirmation portal until the server has revalidated this particular return.
    const visible = active && !rechecking;
    return (
      <Foreground.Provider value={visible}>
        {waiting && active && rechecking && (
          <Typography role="status" sx={{ p: 2 }}>Восстанавливаем соединение…</Typography>
        )}
        <div style={{ display: visible ? 'contents' : 'none' }}>
          {renderBound(evidence)}
        </div>
      </Foreground.Provider>
    );
  }
  if (renderBound) return renderBound(evidence);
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
  // Inside HUB Desktop the startup surface paints with the route; a plain browser keeps
  // the short message. The shared conversation is the default even in the desktop host,
  // so only an explicit local mode may already advertise the OpenCode startup here.
  const { search } = useLocation();
  const explicitLocal = new URLSearchParams(search).get('mode') === 'local';
  if (isWebView2OpenCodeHostAvailable() && explicitLocal) {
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

function WebAssistant({ userId, allowed, desktopHistory = false }) {
  const navigate = useNavigate();
  const { search, key: navigationKey } = useLocation();
  const [failedNavigation, setFailedNavigation] = useState(null);
  const handleUnavailableReply = useCallback(() => setFailedNavigation(navigationKey), [navigationKey]);
  const params = new URLSearchParams(search);
  const replyConversation = params.get('replyConversation') || '';
  const replyMessage = params.get('replyMessage') || '';
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState(null);
  const [conversationId, setConversationId] = useState('');
  const [history, setHistory] = useState(null);
  const closeHistory = useCallback(() => setHistory(null), []);
  useEffect(() => {
    if (!desktopHistory) setHistory(null);
  }, [desktopHistory]);
  // StrictMode replays the mount effect while the first catalog request is still
  // in flight. The replay joins this ref instead of firing a second request.
  const catalogRequestRef = useRef(null);
  useEffect(() => {
    if (!allowed) return undefined;
    let active = true;
    const account = captureBrowserAccountSession();
    const current = () => {
      if (!active) return false;
      if (account.userKey === String(userId) && account.isCurrent()) return true;
      setError('access');
      return false;
    };
    const open = async () => {
      try {
        if (!current()) return;
        // Load the thread UI in parallel, but only the server can select the conversation.
        void loadAssistantConversation().catch(() => {});
        const catalogKey = buildChatAiBotsCacheKeyParts(userId);
        if (!catalogRequestRef.current) {
          catalogRequestRef.current = chatDirectoryAPI.listAiBots()
            .finally(() => { catalogRequestRef.current = null; });
        }
        const catalog = await catalogRequestRef.current;
        const { items } = catalog;
        if (!current()) return;
        const bot = items?.find((item) => item.slug === 'corp-assistant' && item.is_enabled !== false && item.placement !== 'hidden');
        if (!bot?.id) {
          setError('unavailable');
          return;
        }
        // Open rechecks access and skips archived conversations; never create a new
        // general chat just because the current list has no conversation id.
        const conversation = await chatDirectoryAPI.openAiBotConversation(bot.id);
        if (!current()) return;
        if (conversation?.kind !== 'ai' || !conversation.id) throw new Error('Missing assistant conversation');
        // Opening can create a replacement for an archived chat. In that case the embedded
        // thread needs a new catalog, not the one that preceded the open request.
        invalidateSWRCacheByPrefix(...catalogKey);
        if (bot.conversation_id === conversation.id
          || (Array.isArray(bot.conversation_ids) && bot.conversation_ids.includes(conversation.id))) {
          setSWRCache(catalogKey, catalog);
        }
        setConversationId(conversation.id);
      } catch (cause) {
        if (current()) setError([401, 403].includes(cause?.response?.status) ? 'access' : 'network');
      }
    };
    void open();
    return () => { active = false; };
  }, [allowed, attempt, userId]);

  const denied = !allowed || error === 'access';
  if (!denied && conversationId) {
    // A notification may focus one message, never choose a conversation or prefill the composer.
    const hasReplyLink = params.has('replyConversation') || params.has('replyMessage');
    const mismatch = replyConversation !== conversationId;
    if (hasReplyLink && (mismatch || !/^[A-Za-z0-9_-]{1,128}$/.test(replyMessage) || failedNavigation === navigationKey)) {
      return (
        <Stack alignItems="center" justifyContent="center" spacing={1.5} sx={{ flex: 1, p: 3, textAlign: 'center' }}>
          <Typography role="alert">
            {mismatch ? 'Этот ответ не относится к текущей беседе ассистента.' : 'Не удалось открыть ответ по ссылке.'}
          </Typography>
          <Button onClick={() => navigate('/ai-agent', { replace: true })}>Открыть текущую беседу</Button>
        </Stack>
      );
    }
    return (
      <>
        <Suspense fallback={<LinearProgress aria-label="Загрузка беседы" />}>
          <AssistantConversation
            embedded
            embeddedAssistant
            embeddedConversationId={conversationId}
            embeddedMessageId={replyMessage}
            onEmbeddedMessageUnavailable={handleUnavailableReply}
            embeddedBackLabel="К чатам"
            onEmbeddedBack={() => navigate('/chat')}
            onOpenDesktopHistory={desktopHistory ? (attach) => setHistory({ attach }) : undefined}
          />
        </Suspense>
        {history && desktopHistory ? (
          <Suspense fallback={null}>
            <DesktopHistoryDialog
              key={conversationId}
              userId={userId}
              onAttach={history.attach}
              onClose={closeHistory}
              postToHost={postOpenCodeHostMessage}
              renderBinding={(renderBound) => (
                <AiAgentBoundSession userId={userId} renderBound={renderBound} />
              )}
            />
          </Suspense>
        ) : null}
      </>
    );
  }
  return (
    <Stack component="main" alignItems="center" justifyContent="center" spacing={1.5} sx={{ flex: 1, p: 3, textAlign: 'center' }}>
      <Typography variant="h6" component="h1">HUB Ассистент</Typography>
      <Typography role={denied || error ? 'alert' : 'status'} color="text.secondary">
        {!allowed ? 'Веб-ассистент недоступен. Откройте раздел «HUB Assistant» в приложении HUB Desktop.'
          : denied ? 'Нет доступа к веб-ассистенту. Обратитесь к администратору HUB.'
            : error === 'unavailable' ? 'HUB Ассистент недоступен в каталоге. Повторите попытку или обратитесь к администратору.'
              : error ? 'Не удалось открыть беседу. Проверьте подключение.' : 'Открываем беседу…'}
      </Typography>
      {!denied && error && (
        <Button onClick={() => { setError(null); setAttempt((value) => value + 1); }}>Повторить</Button>
      )}
    </Stack>
  );
}

// Only a pre-sharing Desktop (0.1.59) secondary window is legacy: it advertises native
// editor chrome but no shared local assistant relay. Since 0.1.60 both windows share one
// local runtime, so the modern secondary is a full participant, not a reduced surface.
const isLegacyWorkspace = () => isDesktopCapabilityAvailable(DESKTOP_WORKSPACE_CHROME_CAPABILITY)
  && !isDesktopCapabilityAvailable(DESKTOP_SHARED_ASSISTANT_CAPABILITY);
const isSharedAssistantCapable = () => isDesktopCapabilityAvailable(DESKTOP_SHARED_ASSISTANT_CAPABILITY);
const subscribeToCapabilities = (notify) => {
  window.addEventListener(DESKTOP_CAPABILITIES_CHANGED_EVENT, notify);
  return () => window.removeEventListener(DESKTOP_CAPABILITIES_CHANGED_EVENT, notify);
};

export default function AiAgent({ mobileEmbedded = false } = {}) {
  const { user, loading, hasPermission } = useAuth();
  const { active, retainedNative } = useAssistantRoute();
  const location = useLocation();
  const search = active ? location.search : '';
  const navigate = useNavigate();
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

  const workspaceWindow = useSyncExternalStore(subscribeToCapabilities, isLegacyWorkspace);
  // The capability can arrive after the first paint on a slow bridge: subscribing to
  // the change event is what makes a delayed shared-local-assistant notice actually
  // reroute the default surface instead of sticking to the first probe.
  const sharedCapable = useSyncExternalStore(subscribeToCapabilities, isSharedAssistantCapable);

  // The shared route must not advertise the OpenCode startup surface before the
  // employee explicitly chose local mode. A known workspace window never carries
  // the local surface at all, so it waits on the shared progress indicator too.
  if (loading) {
    return !mobileEmbedded && new URLSearchParams(search).get('mode') === 'local' && !workspaceWindow
      ? <AiAgentCheckingSession />
      : <LinearProgress aria-label="Проверяем сессию" />;
  }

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

  const allowed = canUseWebAssistant(hasPermission);
  const sandbox = hasPermission('chat.ai.sandbox');
  const nativeHost = isWebView2OpenCodeHostAvailable();
  const desktop = nativeHost && sandbox;
  // Native fallback without the server hint is not for every WebView2: a window needs the
  // explicit shared-assistant capability or the primary role. A 0.1.59 secondary window
  // lacks both and keeps the corporate #255 fallback it had before sharing existed.
  const sharedAssistantCapable = nativeHost && sharedCapable;
  // Without the server hint the native default is narrow: the modern shared-local
  // capability always qualifies, and a pre-sharing primary qualifies only when the
  // user has no corporate thread to fall back to. A corporate-access 0.1.59 primary
  // keeps the #255 corporate fallback it had before sharing existed.
  const nativeDefault = desktop && (sharedAssistantCapable || (!allowed && !workspaceWindow));
  const params = new URLSearchParams(search);
  const hasReplyLink = !mobileEmbedded && (params.has('replyConversation') || params.has('replyMessage'));
  const openCodeOnly = mobileEmbedded || isOpenCodePwa() || (params.get('mode') === 'opencode' && !hasReplyLink);
  // ?mode=local stays the explicit native-only compatibility path, never a chooser.
  const explicitLocal = !openCodeOnly && params.get('mode') === 'local' && !hasReplyLink;
  // Legacy reply links cannot switch an OpenCode-only client to the former chat.
  const corporateLink = !openCodeOnly && (params.get('mode') === 'shared' || hasReplyLink);
  const archiveHistory = !retainedNative && !mobileEmbedded && desktop && !workspaceWindow && hasPermission('chat.write');
  const fallbackSurface = openCodeOnly ? (
    <AiAgentMessage
      presentation={{ chip: 'OpenCode', description: 'Для этой вкладки нужен доступ к общему OpenCode.' }}
      title="OpenCode недоступен"
      detail={sandbox ? 'Общий OpenCode отключён на сервере.' : 'У текущей учётной записи нет доступа к OpenCode.'}
    />
  ) : (
    <WebAssistant
      key={`${userId}:${authEpoch}:${allowed}:${workspaceWindow}`}
      userId={userId}
      allowed={allowed}
      desktopHistory={archiveHistory}
    />
  );
  const legacyWorkspaceWarning = (
    <Stack component="main" alignItems="center" justifyContent="center" spacing={1.5} sx={{ flex: 1, p: 3, textAlign: 'center' }}>
      <Typography variant="h6" component="h1">Локальные инструменты доступны в главном окне HUB Desktop</Typography>
      {allowed && <Button onClick={() => navigate('/ai-agent', { replace: true })}>Открыть общий чат</Button>}
    </Stack>
  );
  if (desktop && workspaceWindow && explicitLocal) {
    return legacyWorkspaceWarning;
  }
  const boundKey = `${userId}:${authEpoch}:${workspaceWindow}`;
  let local = false;
  let surface;
  if (!sandbox) {
    // Users without sandbox access never request a grant.
    surface = fallbackSurface;
  } else if (corporateLink) {
    surface = fallbackSurface;
  } else if (explicitLocal && !desktop) {
    // Explicit local in a plain browser has no native host to offer.
    surface = fallbackSurface;
  } else if (explicitLocal) {
    local = true;
    surface = <AiAgentBoundSession key={boundKey} userId={userId} onBindingInvalidated={invalidateBinding} />;
  } else {
    // Default route: one server-attested binding decides the surface. A shared runtime
    // hint wins in every client; without it only a capable desktop window defaults to
    // native OpenCode, and ordinary web plus pre-sharing secondary windows keep the
    // corporate fallback. A failed shared bind never reroutes into another history.
    surface = (
      <AiAgentBoundSession
        primary
        key={boundKey}
        userId={userId}
        onBindingInvalidated={invalidateBinding}
        renderBound={(evidence) => {
          // Hybrid transcript participant: with the server history hint a capable
          // primary desktop window runs its own native OpenCode but writes into the
          // one common ordered transcript. Explicit local mode stays private, and
          // mobile or explicit OpenCode-only surfaces are always shared-only.
          if (evidence.openCodeHistory && desktop && !workspaceWindow && !openCodeOnly) {
            return (
              <AiAgentFrameSession
                key={`native:${evidence.bindingId}`}
                userBinding={evidence.binding}
                bindingId={evidence.bindingId}
                onBindingInvalidated={invalidateBinding}
                syncHistory
              />
            );
          }
          if (evidence.sharedOpenCode) {
            return (
              <AiAgentFrameSession
                key={`shared:${evidence.bindingId}`}
                userBinding={evidence.binding}
                bindingId={evidence.bindingId}
                onBindingInvalidated={invalidateBinding}
                shared
                desktopHistory={archiveHistory}
                mobileEmbedded={mobileEmbedded}
                syncHistory={evidence.openCodeHistory}
              />
            );
          }
          if (openCodeOnly) return fallbackSurface;
          if (nativeDefault) {
            return (
              <AiAgentFrameSession
                key={`native:${evidence.bindingId}`}
                userBinding={evidence.binding}
                bindingId={evidence.bindingId}
                onBindingInvalidated={invalidateBinding}
              />
            );
          }
          // A pre-sharing secondary whose user has no corporate thread would otherwise
          // land on a dead fallback: keep the explicit main-window warning instead.
          if (desktop && workspaceWindow && !allowed) return legacyWorkspaceWarning;
          return fallbackSurface;
        }}
      />
    );
  }
  // One conversation everywhere: no mode chooser. The explicit local deep link stays as
  // an advanced compatibility path, with a single way back to the shared thread.
  if (!local || !allowed) return surface;
  return (
    <Stack sx={{ flex: 1, minHeight: 0, minWidth: 0 }}>
      <Box sx={{ px: 1, py: 0.5, bgcolor: 'background.paper', borderBottom: 1, borderColor: 'divider' }}>
        <Button
          onClick={() => navigate('/ai-agent', { replace: true })}
          sx={{ '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: 1 } }}
        >
          Вернуться к переписке
        </Button>
      </Box>
      <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
        {surface}
      </Box>
    </Stack>
  );
}

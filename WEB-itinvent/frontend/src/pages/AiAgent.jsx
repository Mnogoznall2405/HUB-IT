import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Box, Typography } from '@mui/material';
import { useAuth } from '../contexts/AuthContext';
import { apiClient } from '../api/http';
import {
  createOpencodeFrameBridgeController,
  createOpencodeUserBinding,
  generateOpencodeFrameToken,
  getOpencodeTransportMode,
  isWebView2OpenCodeHostAvailable,
} from '../lib/opencodeFrameBridge';

const OPENCODE_GUI_URL = '/opencode-gui/';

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

function AiAgentShell({ presentation, children }) {
  const showTransportNotice = presentation.tone === 'error' || presentation.tone === 'mock';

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
      {showTransportNotice ? (
        <Box
          role="status"
          sx={{
            flex: '0 0 auto',
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            px: 2,
            py: 0.75,
            bgcolor: presentation.tone === 'error' ? '#421417' : '#3b310d',
            borderBottom: '1px solid rgba(255,255,255,0.12)',
          }}
        >
          <Typography component="span" sx={{ fontSize: 12, fontWeight: 700, flex: '0 0 auto' }}>
            {presentation.chip}
          </Typography>
          <Typography component="span" sx={{ fontSize: 12, color: 'rgba(244,247,251,0.78)' }}>
            {presentation.description}
          </Typography>
        </Box>
      ) : null}
      <Box sx={{ flex: 1, minHeight: 0, bgcolor: '#fafafa' }}>
        {children}
      </Box>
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

const transportPresentation = (transport, bridgeStatus, tokenAvailable) => {
  if (transport === 'mock') {
    return {
      chip: 'MOCK',
      tone: 'mock',
      description: 'Явный test/mock mode: оригинальный GUI, полностью mock backend; файлы, команды и сеть недоступны.',
    };
  }

  if (!tokenAvailable || bridgeStatus === 'unavailable') {
    return {
      chip: 'BRIDGE OFF',
      tone: 'error',
      description: 'Bridge локального runtime недоступен в этом окружении. Откройте раздел в HUB Desktop; mock backend автоматически не включается.',
    };
  }

  if (bridgeStatus === 'ready') {
    return {
      chip: 'BRIDGE',
      tone: 'ready',
      description: 'GUI подключён к локальному runtime через изолированный bridge; прямой доступ к файлам, командам и сети запрещён.',
    };
  }

  return {
    chip: 'BRIDGE',
    tone: 'bridge',
    description: 'Подключаем локальный runtime через изолированный bridge; mock backend автоматически не включается.',
  };
};

function AiAgentFrameSession({ transport, userBinding }) {
  const iframeRef = useRef(null);
  const frameLoadCountsRef = useRef(new Map());
  const hostAvailable = useMemo(() => isWebView2OpenCodeHostAvailable(), []);
  const [frameSession, setFrameSession] = useState(() => createFrameSession(1));
  const [reportedTransport, setReportedTransport] = useState(null);
  const [bridgeStatus, setBridgeStatus] = useState(hostAvailable ? 'connecting' : 'unavailable');

  const requestAssistantGrant = useCallback(async () => {
    const generation = userBinding?.sessionGeneration ?? 0;
    const bindingId = `u${userBinding.hubUserId}:g${generation}`;
    const response = await apiClient.post('/assistant/grant', { binding_id: bindingId });
    const data = response.data;
    return { grant: data.grant, expiresAt: data.expiresAt ?? data.expires_at, profile: data.profile };
  }, [userBinding]);

  const reloadFrame = useCallback(() => {
    frameLoadCountsRef.current.clear();
    setReportedTransport(null);
    setBridgeStatus(hostAvailable ? 'connecting' : 'unavailable');
    setFrameSession((current) => createFrameSession(current.instance + 1));
  }, [hostAvailable]);

  useEffect(() => {
    if (!frameSession.token) return undefined;

    const controller = createOpencodeFrameBridgeController({
      token: frameSession.token,
      userBinding,
      getFrameWindow: () => iframeRef.current?.contentWindow ?? null,
      postToHost: postOpenCodeHostMessage,
      onTransportMode: setReportedTransport,
      onBridgeStatusChange: setBridgeStatus,
      getAssistantGrant: transport === 'bridge' ? requestAssistantGrant : undefined,
    });

    const frameListener = (event) => controller.handleFrameMessage(event);
    window.addEventListener('message', frameListener);

    const webview = window.chrome?.webview;
    let removeHostListener;
    if (typeof webview?.addEventListener === 'function') {
      const hostListener = (event) => controller.handleHostMessage(event?.data);
      webview.addEventListener('message', hostListener);
      removeHostListener = () => webview.removeEventListener('message', hostListener);
    }

    return () => {
      window.removeEventListener('message', frameListener);
      removeHostListener?.();
      // Dispose synchronously so a same-user reload/account switch cannot bind the replacement
      // iframe before the old native broker revocation has been posted. Controller internals make
      // this revoke idempotent, including React StrictMode cleanup/setup pairs.
      controller.dispose();
    };
  }, [frameSession.token, userBinding, requestAssistantGrant, transport]);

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
    params.set('hubTransport', transport);
    params.set('hubBridgeToken', frameSession.token);
    return `${OPENCODE_GUI_URL}?${params.toString()}`;
  }, [frameSession.token, transport]);

  const effectiveTransport = reportedTransport ?? transport;
  const effectiveBridgeStatus = effectiveTransport === 'mock'
    ? 'mock'
    : hostAvailable ? bridgeStatus : 'unavailable';
  const presentation = transportPresentation(effectiveTransport, effectiveBridgeStatus, Boolean(frameSession.token));

  return (
    <AiAgentShell presentation={presentation} onReload={reloadFrame}>
      {frameSrc ? (
        <iframe
          key={frameSession.instance}
          ref={iframeRef}
          title="OpenCode GUI prototype"
          src={frameSrc}
          sandbox="allow-scripts"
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
            Не удалось создать криптографически стойкий токен frame bridge. OpenCode GUI не запущен.
          </Typography>
        </Box>
      )}
    </AiAgentShell>
  );
}

export default function AiAgent() {
  const { user, loading } = useAuth();
  const location = useLocation();
  const transport = getOpencodeTransportMode(location.search);
  const userKey = userIdentityKey(user);
  const userId = user?.id;
  const username = user?.username;
  const sessionGeneration = user?.sessionGeneration ?? user?.session_generation;
  const userBinding = useMemo(
    () => createOpencodeUserBinding({ id: userId, username, sessionGeneration }),
    [userId, username, sessionGeneration],
  );

  if (loading) {
    return (
      <AiAgentMessage
        presentation={{
          chip: 'AUTH',
          tone: 'bridge',
          description: 'Проверяем сессию перед запуском изолированного OpenCode runtime.',
        }}
        title="Проверяем сессию"
        detail="OpenCode GUI будет доступен только после подтверждения пользователя."
      />
    );
  }

  if (!userKey) {
    return (
      <AiAgentMessage
        presentation={{
          chip: 'UNAVAILABLE',
          tone: 'error',
          description: 'OpenCode bridge недоступен без подтверждённой учётной записи.',
        }}
        title="OpenCode bridge недоступен"
        detail="Не удалось определить пользователя для привязки и ротации frame token."
      />
    );
  }

  if (!userBinding) {
    return (
      <AiAgentMessage
        presentation={{
          chip: 'UNAVAILABLE',
          tone: 'error',
          description: 'OpenCode bridge требует валидный числовой HUB user id для native user binding.',
        }}
        title="OpenCode bridge недоступен"
        detail="У текущей учётной записи нет валидного числового пользователя, необходимого изолированному runtime."
      />
    );
  }

  return (
    <AiAgentFrameSession
      key={`${userKey}:${sessionGeneration ?? 0}:${transport}`}
      transport={transport}
      userBinding={userBinding}
    />
  );
}

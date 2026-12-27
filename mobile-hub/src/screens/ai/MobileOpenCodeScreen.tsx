import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Cover } from '../../components/ui/WorkspaceVisuals';
import { useIsFocused } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Platform,
  type KeyboardEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import {
  createOpenCodeSession,
  isAllowedOpenCodeNavigation,
  OPEN_CODE_PATH,
} from '../../api/mobileOpenCode';
import { useAuth } from '../../auth/AuthContext';
import { getSessionGeneration, subscribeAccessTokenChanges } from '../../auth/tokenStore';
import { isBottomNavHiddenPath } from '../../navigation/bottomNavVisibility';
import { goBackOrReplace } from '../account/accountBack';
import { bottomNavMetrics } from '../../navigation/bottomNavMetrics';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';

const WATCHDOG_MS = 35_000;

type Phase = 'bootstrap' | 'opencode';

function stripUrlHash(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function samePageIgnoringHash(left: string, right: string): boolean {
  return Boolean(left && right) && stripUrlHash(left) === stripUrlHash(right);
}

function messageUrlMatches(eventUrl: unknown, expectedUrl: string, topUrl: string): boolean {
  if (typeof eventUrl !== 'string' || !eventUrl || eventUrl === 'null' || !expectedUrl) return false;
  if (!samePageIgnoringHash(topUrl, expectedUrl)) return false;
  try {
    const candidate = new URL(eventUrl);
    const expected = new URL(expectedUrl);
    if (candidate.protocol !== expected.protocol) return false;
    if (candidate.username || candidate.password) return false;
    if (candidate.origin !== expected.origin) return false;
    if (samePageIgnoringHash(candidate.toString(), expected.toString())) return true;
    return candidate.pathname === '/' && !candidate.search && !candidate.hash;
  } catch {
    return false;
  }
}

function CenteredState({
  tokens,
  icon,
  title,
  detail,
  busy = false,
  retryLabel,
  onRetry,
}: {
  tokens: FluentTokens;
  icon: string;
  title: string;
  detail: string;
  busy?: boolean;
  retryLabel?: string;
  onRetry?: () => void;
}) {
  return (
    <ScrollView contentContainerStyle={styles.statePane}>
      {busy ? <View style={styles.wave}>
        <Cover art="frequency" height={92} />
        <Text style={{ color: '#fff', fontFamily: 'Manrope', fontSize: 23, fontWeight: '800' }}>OpenCode</Text>
      </View> : <View style={[styles.stateIcon, { backgroundColor: tokens.accentSoft }]}>
        <MaterialCommunityIcons name={icon as never} size={34} color={tokens.accentText} accessible={false} />
      </View>}
      {busy ? <ActivityIndicator color={tokens.accentText} /> : null}
      <Text accessibilityLiveRegion="polite" style={[styles.stateTitle, { color: tokens.textPrimary }]}>{title}</Text>
      <Text style={[styles.stateDetail, { color: tokens.textSecondary }]}>{detail}</Text>
      {retryLabel && onRetry ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={retryLabel}
          onPress={onRetry}
          style={({ pressed }) => [styles.retryButton, { backgroundColor: tokens.primary, opacity: pressed ? 0.86 : 1 }]}
        >
          <Text style={[styles.retryText, { color: tokens.onPrimary }]}>{retryLabel}</Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

function MobileOpenCodeSession({
  userId,
  tokens,
  onRetry,
}: {
  userId: number;
  tokens: FluentTokens;
  onRetry: () => void;
}) {
  const [bootstrapUri, setBootstrapUri] = useState('');
  const [sourceUri, setSourceUri] = useState('');
  const [phase, setPhase] = useState<Phase>('bootstrap');
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const phaseRef = useRef<Phase>('bootstrap');
  const topUrlRef = useRef('');
  const failedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const watchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generationRef = useRef(getSessionGeneration());

  const clearWatchdog = useCallback(() => {
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
  }, []);

  const fail = useCallback(() => {
    if (failedRef.current) return;
    failedRef.current = true;
    clearWatchdog();
    abortRef.current?.abort();
    setFailed(true);
    setSourceUri('');
  }, [clearWatchdog]);

  const sessionIsCurrent = useCallback(() => (
    generationRef.current === getSessionGeneration() && !failedRef.current
  ), []);

  useEffect(() => subscribeAccessTokenChanges((token) => {
    if (!token || generationRef.current !== getSessionGeneration()) fail();
  }), [fail]);

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    let active = true;
    const stale = () => !active || controller.signal.aborted || generationRef.current !== getSessionGeneration();
    watchdogRef.current = setTimeout(() => {
      if (!stale()) fail();
    }, WATCHDOG_MS);
    createOpenCodeSession(userId, controller.signal)
      .then((uri) => {
        if (stale()) return;
        setBootstrapUri(uri);
        setSourceUri(uri);
      })
      .catch(() => {
        if (!stale()) fail();
      });
    return () => {
      active = false;
      controller.abort();
      clearWatchdog();
    };
  }, [clearWatchdog, fail, userId]);

  const openCodeUri = bootstrapUri ? new URL(OPEN_CODE_PATH, bootstrapUri).toString() : '';

  const expectedTopUrl = useCallback((url: string): boolean => {
    if (!url || !bootstrapUri) return false;
    if (phaseRef.current === 'bootstrap') {
      return url === bootstrapUri || url === stripUrlHash(bootstrapUri) || url === openCodeUri;
    }
    return url === openCodeUri;
  }, [bootstrapUri, openCodeUri]);

  const rememberTopUrl = useCallback((url: unknown) => {
    if (typeof url === 'string' && url) topUrlRef.current = url;
  }, []);

  const handleNavigationStateChange = useCallback((navState: { url?: string }) => {
    const url = String(navState?.url || '');
    if (!url || !sessionIsCurrent()) return;
    rememberTopUrl(url);
    if (phaseRef.current === 'bootstrap' && openCodeUri && url === openCodeUri) {
      phaseRef.current = 'opencode';
      setPhase('opencode');
    }
    if (!expectedTopUrl(url)) fail();
  }, [expectedTopUrl, fail, openCodeUri, rememberTopUrl, sessionIsCurrent]);

  const handleMessage = useCallback((event: { nativeEvent?: { data?: unknown; url?: unknown } }) => {
    if (!sessionIsCurrent()) return;
    let payload: { type?: unknown; next_path?: unknown; userId?: unknown } | null = null;
    try {
      const parsed = JSON.parse(String(event?.nativeEvent?.data || ''));
      if (parsed && typeof parsed === 'object') payload = parsed;
    } catch {
      return;
    }
    if (!payload) return;
    const eventUrl = event?.nativeEvent?.url;

    if (payload.type === 'hubit-mobile-web-session-ready') {
      if (phaseRef.current !== 'bootstrap' || !messageUrlMatches(eventUrl, bootstrapUri, topUrlRef.current)) return;
      if (payload.next_path !== OPEN_CODE_PATH || !openCodeUri) {
        fail();
        return;
      }
      setSourceUri(openCodeUri);
      return;
    }

    if (payload.type === 'hubit-opencode-session-ended') {
      if (messageUrlMatches(eventUrl, openCodeUri, topUrlRef.current)) fail();
      return;
    }

    if (payload.type === 'hubit-opencode-ready') {
      if (phaseRef.current !== 'opencode' || !messageUrlMatches(eventUrl, openCodeUri, topUrlRef.current)) return;
      if (typeof payload.userId !== 'number' || payload.userId !== userId) {
        fail();
        return;
      }
      clearWatchdog();
      setReady(true);
    }
  }, [bootstrapUri, clearWatchdog, fail, openCodeUri, sessionIsCurrent, userId]);

  if (failed) {
    return (
      <CenteredState
        tokens={tokens}
        icon="code-tags"
        title="Не удалось подключиться"
        detail="Проверьте соединение с сервером и повторите попытку."
        retryLabel="Повторить"
        onRetry={onRetry}
      />
    );
  }

  return (
    <View style={styles.webWrap}>
      {sourceUri ? (
        // Route every scheme through our guard instead of letting WebView open unlisted URLs externally.
        <WebView
          testID="mobile-opencode-webview"
          source={{ uri: sourceUri }}
          style={[styles.webView, !ready && styles.hiddenWebView]}
          pointerEvents={ready ? 'auto' : 'none'}
          accessibilityElementsHidden={!ready}
          importantForAccessibility={ready ? 'auto' : 'no-hide-descendants'}
          automaticallyAdjustContentInsets={false}
          contentInsetAdjustmentBehavior="never"
          originWhitelist={['*']}
          onShouldStartLoadWithRequest={(request) => isAllowedOpenCodeNavigation(
            request.url,
            bootstrapUri,
            (request as { isTopFrame?: boolean }).isTopFrame,
          )}
          onOpenWindow={() => {}}
          setSupportMultipleWindows
          javaScriptCanOpenWindowsAutomatically={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          thirdPartyCookiesEnabled={false}
          cacheEnabled={false}
          webviewDebuggingEnabled={__DEV__}
          onLoadStart={(event) => { if (ready) fail(); else rememberTopUrl(event.nativeEvent.url); }}
          onNavigationStateChange={handleNavigationStateChange}
          onMessage={handleMessage}
          onError={fail}
          onHttpError={fail}
          onRenderProcessGone={fail}
          onContentProcessDidTerminate={fail}
        />
      ) : null}
      {!ready ? (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.loadingCover, { backgroundColor: tokens.pageBg }]}>
          <CenteredState
            tokens={tokens}
            icon="code-tags"
            title="Открываем OpenCode…"
            detail={phase === 'bootstrap' ? 'Подключаем общий диалог.' : 'Загружаем интерфейс ассистента.'}
            busy
          />
        </View>
      ) : null}
    </View>
  );
}

export function MobileOpenCodeScreen() {
  const { user, loading, hasPermission, offlineMode, appLockPendingUnlock } = useAuth();
  const focused = useIsFocused();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const insets = useSafeAreaInsets();
  const { height, fontScale } = useWindowDimensions();
  const bottomClearance = isBottomNavHiddenPath('/ai-agent')
    ? insets.bottom
    : bottomNavMetrics(fontScale).contentHeight + Math.max(insets.bottom, 9);
  const [keyboard, setKeyboard] = useState(() => Keyboard.metrics());
  const [retryEpoch, setRetryEpoch] = useState(0);

  useEffect(() => {
    if (!focused) return;
    const update = (event: KeyboardEvent) => setKeyboard(event.endCoordinates);
    const show = Keyboard.addListener('keyboardDidShow', update);
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboard(undefined));
    const frame = Platform.OS === 'ios'
      ? Keyboard.addListener('keyboardWillChangeFrame', update) : undefined;
    const dismiss = Platform.OS === 'ios'
      ? Keyboard.addListener('keyboardWillHide', () => setKeyboard(undefined)) : undefined;
    setKeyboard(Keyboard.metrics());
    return () => {
      show.remove();
      hide.remove();
      frame?.remove();
      dismiss?.remove();
    };
  }, [focused]);

  // This tab starts at the top of the window (the status inset is inside it).
  // Bound the WebView by the IME's top edge. A resized parent can already be
  // shorter, so subtracting the keyboard height again would leave a large gap.
  // A floating iPad keyboard does not cover the whole bottom edge.
  const docked = Platform.OS !== 'ios' || (keyboard && keyboard.screenY < height
    && keyboard.screenY + keyboard.height >= height - 1);
  const keyboardTop = docked && keyboard && keyboard.screenY > insets.top && keyboard.height > 0
    ? Math.min(height, keyboard.screenY)
    : undefined;
  const userId = Number(user?.id || 0);
  const sessionKey = `${userId}:${getSessionGeneration()}:${retryEpoch}`;

  let content = null;
  // Android mail WebViews can clear the shared cookie jar. Re-enter through a fresh exchange on tab return.
  if (!focused || !user || loading || appLockPendingUnlock) {
    content = null;
  } else if (offlineMode) {
    content = (
      <CenteredState
        tokens={tokens}
        icon="cloud-off-outline"
        title="Нет подключения к сети"
        detail="OpenCode откроется после восстановления связи с сервером."
      />
    );
  } else if (!Number.isSafeInteger(userId) || userId <= 0 || !hasPermission('chat.ai.sandbox')) {
    content = (
      <CenteredState
        tokens={tokens}
        icon="code-tags"
        title="Нет доступа к OpenCode"
        detail="У текущей учётной записи нет доступа к общему OpenCode."
      />
    );
  } else {
    content = (
      <MobileOpenCodeSession
        key={sessionKey}
        userId={userId}
        tokens={tokens}
        onRetry={() => setRetryEpoch((value) => value + 1)}
      />
    );
  }

  return (
    <View
      testID="mobile-opencode-screen"
      style={[styles.screen, {
        backgroundColor: tokens.pageBg,
        paddingTop: insets.top,
        paddingLeft: insets.left,
        paddingRight: insets.right,
        maxHeight: keyboardTop,
        paddingBottom: keyboardTop === undefined ? bottomClearance : 0,
      }]}
    >
      {Platform.OS === 'ios' ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Назад из OpenCode"
          onPress={() => goBackOrReplace('/(shell)/menu')}
          style={styles.iosBack}
        >
          <MaterialCommunityIcons name="chevron-left" size={24} color={tokens.accentText} />
          <Text style={{ color: tokens.accentText, fontSize: 16 }}>Назад</Text>
        </Pressable>
      ) : null}
      {content}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  iosBack: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingLeft: 6, paddingRight: 14 },
  webWrap: { flex: 1, minHeight: 0 },
  webView: { flex: 1 },
  hiddenWebView: { opacity: 0 },
  loadingCover: { justifyContent: 'center' },
  statePane: {
    flexGrow: 1,
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    gap: 12,
  },
  stateIcon: {
    width: 68,
    height: 68,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  wave: { width: '100%', maxWidth: 430, borderRadius: 24, overflow: 'hidden', padding: 17, paddingTop: 96, backgroundColor: '#123562' },
  stateTitle: { fontSize: 20, fontWeight: '800', fontFamily: 'Manrope', textAlign: 'center' },
  stateDetail: { fontSize: 14, lineHeight: 20, textAlign: 'center' },
  retryButton: {
    minHeight: 44,
    minWidth: 132,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
    marginTop: 6,
  },
  retryText: { fontWeight: '800', fontSize: 15 },
});

export default MobileOpenCodeScreen;

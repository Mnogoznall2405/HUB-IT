import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, Animated, Linking, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useMotionActive } from '../ui/useMotionActive';
import { WebView } from 'react-native-webview';
import type { MailAttachment } from '../../api/mailApi';
import { getSafeNativeMailExternalUrl, prepareNativeMailHtml, shouldAllowMailDocumentNavigation } from '../../mail/nativeMailHtml';
import type { FluentTokens } from '../../theme/fluentTokens';

const MAIL_HEIGHT_BRIDGE = `
  (function () {
    var pending = false;
    var lastHeight = 0;
    var measure = function () {
      pending = false;
      var body = document.body;
      var root = document.documentElement;
      // The root scrollHeight includes the initial WebView viewport, even for one line.
      var height = Math.ceil(Math.max(
        body ? body.scrollHeight : 0,
        body ? body.offsetHeight : 0,
        root && root.scrollHeight > root.clientHeight ? root.scrollHeight : 0,
        root ? root.offsetHeight : 0,
        1
      ));
      if (height === lastHeight) return;
      lastHeight = height;
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'mail-height', height: height }));
    };
    var sendHeight = function () {
      if (pending) return;
      pending = true;
      window.requestAnimationFrame(measure);
    };
    window.addEventListener('load', sendHeight);
    Array.prototype.forEach.call(document.images || [], function (image) {
      image.addEventListener('load', sendHeight);
      image.addEventListener('error', sendHeight);
    });
    document.addEventListener('click', function (event) {
      var target = event.target;
      while (target && target.tagName !== 'A') target = target.parentElement;
      if (!target || !target.href) return;
      event.preventDefault();
      event.stopPropagation();
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'mail-link', url: target.href }));
    }, true);
    if (window.ResizeObserver && document.documentElement) {
      var observer = new ResizeObserver(sendHeight);
      observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
    }
    measure();
    setTimeout(sendHeight, 120);
    setTimeout(sendHeight, 500);
  })();
  true;
`;

type MailHtmlBodyProps = {
  bodyHtml: string;
  plainText?: string | null;
  attachments?: MailAttachment[];
  compact?: boolean;
  flat?: boolean;
  readerTextMode?: boolean;
  tokens: FluentTokens;
};

export function NativeMailHtmlBody(props: MailHtmlBodyProps) {
  const { height, fontScale } = useWindowDimensions();
  return <MailHtmlContent {...props} windowHeight={height} fontScale={fontScale} />;
}

const MailHtmlContent = memo(function MailHtmlContent({
  bodyHtml, plainText, attachments, compact, flat = false, readerTextMode, tokens, windowHeight, fontScale,
}: MailHtmlBodyProps & { windowHeight: number; fontScale: number }) {
  const textZoom = Math.round((Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1) * 100);
  const [localTextMode, setTextOnly] = useState(false);
  const textOnly = readerTextMode ?? localTextMode;
  const [renderFailed, setRenderFailed] = useState(false);
  const [allowExternalImages, setAllowExternalImages] = useState(false);
  // Both the full reader's scroll view and each conversation card use panelSolid.
  const surface = tokens.panelSolid;
  const prepared = useMemo(() => prepareNativeMailHtml(bodyHtml, attachments, {
    allowExternalImages,
    dark: tokens.scheme === 'dark',
    readerSurface: surface,
  }), [allowExternalImages, attachments, bodyHtml, surface, tokens.scheme]);
  const webFallback = useMemo(
    () => String(plainText || '').trim() || htmlToReadableText(bodyHtml) || 'В письме нет содержимого.',
    [bodyHtml, plainText],
  );

  // Recreate only the document that actually changed. A previous native view
  // may still deliver its last measurement after a theme or content change.
  const html = textOnly || renderFailed ? null : prepared.document;
  const [document, setDocument] = useState({ html, revision: 0, height: 0 });
  const { revision, height } = document;
  if (document.html !== html) setDocument({ html, revision: revision + 1, height: 0 });
  const currentRevision = useRef(revision);
  useLayoutEffect(() => { currentRevision.current = revision; }, [revision]);
  const longContent = height > 20_000;
  const contentHeight = height ? Math.max(80, height) : compact ? 260 : 420;

  useEffect(() => {
    setRenderFailed(false);
    setTextOnly(false);
  }, [bodyHtml]);

  const openExternalLink = useCallback(async (value: unknown) => {
    const url = getSafeNativeMailExternalUrl(value);
    if (!url) return;
    try {
      await Linking.openURL(url);
    } catch {
      Alert.alert('Не удалось открыть ссылку', 'На устройстве нет подходящего приложения или ссылка недоступна.');
    }
  }, []);

  const dataDocumentLoadedRef = useRef(-1);
  const handleNavigation = useCallback((url: string) => {
    if (revision !== currentRevision.current) return false;
    const isDataDocument = String(url || '').trim().toLowerCase().startsWith('data:text/html');
    // Первая data:-навигация — сам загружаемый документ (Android); остальные — нет.
    if (shouldAllowMailDocumentNavigation(url, { allowDataDocument: isDataDocument && dataDocumentLoadedRef.current !== revision })) {
      if (isDataDocument) dataDocumentLoadedRef.current = revision;
      return true;
    }
    void openExternalLink(url);
    return false;
  }, [openExternalLink, revision]);

  const longContentHeight = Math.max(160, Math.min(900, Math.round(windowHeight * 0.72)));
  const ready = height > 0 && html !== null;
  const motion = useMotionActive(flat && !textOnly && !renderFailed);
  const [opacity] = useState(() => new Animated.Value(1));
  const wasReady = useRef(false);
  const short = !longContent && contentHeight <= windowHeight;
  useLayoutEffect(() => {
    const reveal = ready && !wasReady.current && motion && short;
    wasReady.current = ready;
    if (!reveal) {
      opacity.setValue(1);
      return;
    }
    opacity.setValue(0.65);
    const fade = Animated.timing(opacity, { toValue: 1, duration: 130, useNativeDriver: true, isInteraction: false });
    fade.start();
    return () => fade.stop();
  }, [ready, motion, short, opacity]);

  return (
    <View style={styles.container}>
      {Platform.OS !== 'web' && (readerTextMode === undefined || renderFailed) ? <View>
        {renderFailed ? <Text accessibilityRole="alert" style={{ color: tokens.textSecondary }}>Не удалось показать оформление. Текст письма доступен ниже.</Text> : null}
        <Pressable accessibilityRole="button" accessibilityLabel={textOnly || renderFailed ? 'Показать оформление письма' : 'Читать письмо как текст'}
          onPress={() => { setTextOnly(!(textOnly || renderFailed)); setRenderFailed(false); }} style={styles.privacyAction}>
          <Text style={{ color: tokens.accentText }}>{textOnly || renderFailed ? 'Показать оформление' : 'Читать как текст'}</Text>
        </Pressable>
      </View> : null}
      {!textOnly && !renderFailed && (prepared.hasBlockedExternalImages || allowExternalImages) ? (
        <View style={[styles.privacyBar, { backgroundColor: tokens.panelInset }]}>
          <Text style={[styles.privacyText, { color: tokens.textSecondary }]}>
            {allowExternalImages
              ? 'Внешние изображения разрешены для этого письма.'
              : 'Внешние изображения скрыты для защиты приватности.'}
          </Text>
          <Pressable
            testID="native-mail-toggle-external-images"
            accessibilityRole="button"
            accessibilityLabel={allowExternalImages ? 'Скрыть внешние изображения' : 'Показать внешние изображения'}
            onPress={() => setAllowExternalImages((current) => !current)}
            style={styles.privacyAction}
          >
            <Text style={[styles.privacyActionText, { color: tokens.accentText }]}>
              {allowExternalImages ? 'Скрыть' : 'Показать'}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {Platform.OS === 'web' || textOnly || renderFailed ? (
        <Text testID="native-mail-html-web-fallback" selectable style={[styles.webFallback, { color: tokens.textPrimary }]}>{webFallback}</Text>
      ) : <Animated.View style={[
        styles.webFrame,
        flat ? styles.webFrameFlat : null,
        { borderColor: tokens.borderSoft, backgroundColor: surface, opacity },
      ]}>
        <WebView
          key={revision}
          testID="native-mail-html-body"
          containerStyle={{ backgroundColor: surface }}
          onLoadStart={() => setDocument(prev => prev.revision === revision && prev.height ? { ...prev, height: 0 } : prev)}
          source={{ html: prepared.document, baseUrl: 'about:blank' }}
          originWhitelist={['about:blank', 'data:text/html*', 'http://*', 'https://*', 'mailto:*', 'tel:*']}
          onShouldStartLoadWithRequest={(request) => handleNavigation(request.url)}
          onError={() => { if (revision === currentRevision.current) setRenderFailed(true); }}
          onRenderProcessGone={() => { if (revision === currentRevision.current) setRenderFailed(true); }}
          javaScriptEnabled
          injectedJavaScript={MAIL_HEIGHT_BRIDGE}
          onMessage={(event) => {
            if (revision !== currentRevision.current) return;
            try {
              const payload = JSON.parse(String(event.nativeEvent.data || '')) as { type?: string; height?: number; url?: string };
              const nextHeight = Number(payload.height || 0);
              if (payload.type === 'mail-height' && Number.isFinite(nextHeight) && nextHeight > 0) {
                const measured = Math.ceil(nextHeight);
                setDocument(prev => prev.revision === revision && prev.height !== measured ? { ...prev, height: measured } : prev);
              } else if (payload.type === 'mail-link') {
                void openExternalLink(payload.url);
              }
            } catch {
              // Ignore malformed bridge messages. The sanitized document is the only expected sender.
            }
          }}
          javaScriptCanOpenWindowsAutomatically={false}
          domStorageEnabled={false}
          cacheEnabled={false}
          incognito
          allowFileAccess={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          setSupportMultipleWindows={false}
          nestedScrollEnabled={longContent}
          scrollEnabled={longContent}
          textZoom={textZoom}
          accessibilityLabel={String(plainText || '').trim() || 'Содержимое HTML-письма'}
          style={{
            height: longContent ? longContentHeight : contentHeight,
            opacity: ready ? 1 : 0,
            backgroundColor: surface,
          }}
        />
      </Animated.View>}
      {longContent && !textOnly && !renderFailed ? (
        <Text testID="native-mail-long-html-hint" style={[styles.longContentHint, { color: tokens.textTertiary }]}>Длинное письмо: прокручивайте содержимое внутри блока.</Text>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: { marginTop: 15, gap: 8 },
  privacyBar: { minHeight: 44, borderRadius: 10, paddingLeft: 10, flexDirection: 'row', alignItems: 'center', gap: 8 },
  privacyText: { flex: 1, fontSize: 11, lineHeight: 16, fontWeight: '600' },
  privacyAction: { minWidth: 76, minHeight: 44, paddingHorizontal: 10, alignItems: 'center', justifyContent: 'center' },
  privacyActionText: { fontSize: 12, fontWeight: '900' },
  webFrame: { overflow: 'hidden', borderWidth: 1, borderRadius: 12 },
  webFrameFlat: { borderWidth: 0, borderRadius: 0 },
  webFallback: { fontSize: 16, lineHeight: 25 },
  longContentHint: { fontSize: 11, lineHeight: 16 },
});

function htmlToReadableText(value: string): string {
  return String(value || '')
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<\/(?:p|div|li|h[1-6]|tr)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

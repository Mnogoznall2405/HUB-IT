import { NativeModal as Modal } from '../ui/NativeModal';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { parseInventoryQrPayload, type InventoryQrPayload } from '../../database/nativeDatabaseModel';
import { useMotionActive } from '../ui/useMotionActive';
import { NativeToastHost } from '../nativeToast';
import type { FluentTokens } from '../../theme/fluentTokens';

const SAME_CODE_DELAY_MS = 1_500;
const STREAM_ERROR_HIDE_MS = 2_500;

function ScanBeam({ enabled }: { enabled: boolean }) {
  const active = useMotionActive(enabled);
  const [height, setHeight] = useState(0);
  const [progress] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!active || !height) return;
    progress.setValue(0);
    const sweep = Animated.loop(Animated.timing(progress, {
      toValue: 1, duration: 3400, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
    }));
    sweep.start();
    return () => sweep.stop();
  }, [active, height, progress]);
  if (!active) return null;
  return (
    <View testID="native-qr-beam-bounds" pointerEvents="none" style={styles.beamBounds} onLayout={event => setHeight(event.nativeEvent.layout.height)}>
      {height > 0 ? <Animated.View testID="native-qr-sweep" style={[styles.beam, {
        transform: [{ translateY: progress.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0, height, 0] }) }],
      }]} /> : null}
    </View>
  );
}

export function NativeDatabaseQrScannerModal({
  visible,
  tokens,
  onClose,
  onScanned,
  continuous = false,
  overlay,
  cameraRef,
  cameraPaused = false,
  photoMode = false,
  fitPhotoFrame = false,
}: {
  visible: boolean;
  tokens: FluentTokens;
  onClose: () => void;
  onScanned: (payload: InventoryQrPayload) => void;
  continuous?: boolean;
  overlay?: ReactNode;
  // Нужен режиму «Быстрые фото»: кадры снимаются той же камерой, что и сканирует QR.
  cameraRef?: Ref<CameraView>;
  // Камера отпущена, пока поверх открыта системная камера телефона.
  cameraPaused?: boolean;
  photoMode?: boolean;
  // Видоискатель 3:4 целиком, как итоговый снимок: без обрезки по краям экрана.
  fitPhotoFrame?: boolean;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const frameWidth = Math.min(viewport.width, viewport.height * 3 / 4);
  const finderSize = Math.min(300, viewport.width * 0.66, viewport.height * 0.66);
  const [scanned, setScanned] = useState(false);
  const [decoded, setDecoded] = useState(false);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!visible || cameraPaused || photoMode) setDecoded(false);
    return () => { if (highlightTimer.current) clearTimeout(highlightTimer.current); };
  }, [visible, cameraPaused, photoMode]);
  const [error, setError] = useState('');
  // Фонарик камеры сканера: в тёмных серверных QR и техника иначе не видны.
  const [torchOn, setTorchOn] = useState(false);
  const scanTimesRef = useRef(new Map<string, number>());
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!visible) {
      setTorchOn(false);
      setScanned(false);
      setError('');
      scanTimesRef.current.clear();
    }
  }, [visible]);

  useEffect(() => () => {
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
  }, []);

  const handleBarcode = useCallback((result: BarcodeScanningResult) => {
    const now = Date.now();
    const lastAt = scanTimesRef.current.get(result.data);
    scanTimesRef.current.set(result.data, now);
    if (scanTimesRef.current.size > 64) {
      for (const [data, at] of scanTimesRef.current) {
        if (now - at > 30_000) scanTimesRef.current.delete(data);
      }
    }
    if (lastAt !== undefined && now - lastAt < SAME_CODE_DELAY_MS) return;
    if (!continuous && scanned) return;
    const payload = parseInventoryQrPayload(result.data);
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    if (!payload) {
      setDecoded(false);
      if (!continuous) setScanned(true);
      setError('QR-код не содержит поддерживаемый инвентарный номер.');
      if (continuous) {
        if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
        errorTimerRef.current = setTimeout(() => setError(''), STREAM_ERROR_HIDE_MS);
      }
      return;
    }
    if (!continuous) setScanned(true);
    setError('');
    if (!photoMode) {
      setDecoded(true);
      highlightTimer.current = setTimeout(() => setDecoded(false), 950);
    }
    onScanned(payload);
  }, [continuous, onScanned, photoMode, scanned]);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={onClose}
      accessibilityViewIsModal
    >
      <SafeAreaView testID="native-qr-scanner-modal" style={[styles.root, { backgroundColor: '#05090d' }]}>
        <View style={styles.header}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Закрыть сканер QR-кода"
            onPress={onClose}
            style={styles.headerAction}
          >
            <MaterialCommunityIcons name="close" size={25} color="#fff" />
          </Pressable>
          <Text accessibilityRole="header" style={styles.title}>
            {photoMode ? 'Быстрые фото' : 'Сканировать инвентарный QR'}
          </Text>
          {permission?.granted && !cameraPaused ? (
            <Pressable
              testID="native-database-qr-torch"
              accessibilityRole="switch"
              accessibilityLabel={torchOn ? 'Выключить фонарик' : 'Включить фонарик'}
              accessibilityState={{ checked: torchOn }}
              onPress={() => setTorchOn((value) => !value)}
              style={styles.headerAction}
            >
              <MaterialCommunityIcons name={torchOn ? 'flashlight' : 'flashlight-off'} size={25} color={torchOn ? '#ffd54f' : '#fff'} />
            </Pressable>
          ) : (
            <View style={styles.headerAction} />
          )}
        </View>

        {permission?.granted && photoMode && error ? (
          <View style={[styles.photoError, { backgroundColor: tokens.panelSolid }]}>
            <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text>
          </View>
        ) : null}
        {!permission ? (
          <View style={styles.center}>
            <ActivityIndicator color="#fff" />
            <Text style={styles.help}>Проверяем доступ к камере…</Text>
          </View>
        ) : permission.granted ? (
          <View
            style={styles.cameraWrap}
            onLayout={photoMode ? ({ nativeEvent: { layout } }) => {
              setViewport({ width: layout.width, height: layout.height });
            } : undefined}
          >
            {cameraPaused ? null : (
              <View style={fitPhotoFrame ? [styles.photoFrame, frameWidth > 0 && { width: frameWidth }] : StyleSheet.absoluteFill}>
                <CameraView
                  ref={cameraRef}
                  testID="native-database-qr-camera"
                  style={StyleSheet.absoluteFill}
                  facing="back"
                  enableTorch={torchOn}
                  barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                  onBarcodeScanned={!continuous && scanned ? undefined : handleBarcode}
                  onMountError={() => setError('Не удалось запустить камеру. Закройте сканер и попробуйте снова.')}
                />
              </View>
            )}
            <View pointerEvents="none" style={styles.overlay}>
              <View style={[styles.finder, photoMode && { width: finderSize }, decoded && styles.decoded]}>
                <ScanBeam enabled={visible && !photoMode && !cameraPaused && !scanned && !decoded && !error} />
                {decoded ? (
                  <View style={styles.decodedLabel}>
                    <MaterialCommunityIcons name="qrcode-scan" size={17} color="#91f6ff" />
                    <Text accessibilityLiveRegion="polite" style={styles.decodedText}>QR распознан</Text>
                  </View>
                ) : null}
              </View>
              {!photoMode ? <Text style={styles.help}>Наведите камеру на QR-код инвентарной карточки</Text> : null}
            </View>
            {error && !photoMode ? (
              <View style={[styles.errorCard, continuous ? styles.errorCardTop : null, { backgroundColor: tokens.panelSolid }]}>
                <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text>
                {continuous ? null : (
                  <Pressable
                    testID="native-database-qr-rescan"
                    accessibilityRole="button"
                    accessibilityLabel="Сканировать другой QR-код"
                    onPress={() => { setScanned(false); setError(''); }}
                    style={[styles.button, { backgroundColor: tokens.primary }]}
                  >
                    <Text style={styles.buttonText}>Сканировать снова</Text>
                  </Pressable>
                )}
              </View>
            ) : null}
            {!photoMode && overlay ? <View pointerEvents="box-none" style={styles.overlayDock}>{overlay}</View> : null}
          </View>
        ) : (
          <View style={styles.center}>
            <MaterialCommunityIcons name="camera-off-outline" size={52} color="#fff" />
            <Text accessibilityRole="alert" style={styles.permissionTitle}>Камере нужен доступ</Text>
            <Text style={styles.help}>Без разрешения приложение не сможет считать инвентарный QR-код.</Text>
            <Pressable
              testID="native-database-qr-permission"
              accessibilityRole="button"
              onPress={() => {
                if (permission.canAskAgain) void requestPermission();
                else void Linking.openSettings();
              }}
              style={[styles.button, { backgroundColor: tokens.primary }]}
            >
              <Text style={styles.buttonText}>{permission.canAskAgain ? 'Разрешить камеру' : 'Открыть настройки'}</Text>
            </Pressable>
          </View>
        )}
        {permission?.granted && photoMode ? overlay : null}
        {/* Ш5-7: тосты рендерятся внутри нативной Modal — иначе на Android их
            перекрывает окно сканера («Уже в списке», «Нет связи…» и т.д.). */}
        <NativeToastHost />
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { minHeight: 64, paddingTop: 8, paddingHorizontal: 8, flexDirection: 'row', alignItems: 'center' },
  headerAction: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, color: '#fff', textAlign: 'center', fontSize: 16, fontWeight: '900' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 15 },
  cameraWrap: { flex: 1, overflow: 'hidden', justifyContent: 'center' },
  photoFrame: { alignSelf: 'center', width: '100%', aspectRatio: 3 / 4, overflow: 'hidden' },
  photoError: { marginHorizontal: 12, marginBottom: 6, borderRadius: 12, padding: 10 },
  overlay: { position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 28 },
  finder: { width: '78%', maxWidth: 320, aspectRatio: 1, borderWidth: 3, borderRadius: 24, borderColor: '#fff', backgroundColor: 'transparent' },
  beamBounds: { position: 'absolute', top: 16, left: 12, right: 12, bottom: 18 },
  beam: { height: 3, backgroundColor: '#93faff', borderRadius: 2, shadowColor: '#00f3ff', shadowOpacity: 0.9, shadowRadius: 6, elevation: 3 },
  decoded: { borderColor: '#78f6ff', backgroundColor: '#00deef15' },
  decodedLabel: { position: 'absolute', top: 8, maxWidth: '96%', alignSelf: 'center', backgroundColor: '#062537ed', paddingVertical: 5, paddingHorizontal: 10, borderRadius: 14, flexDirection: 'row', alignItems: 'center', gap: 6 },
  decodedText: { color: '#fff', fontSize: 13, fontWeight: '700', flexShrink: 1 },
  help: { marginTop: 16, color: '#fff', textAlign: 'center', fontSize: 14, lineHeight: 21, fontWeight: '700' },
  permissionTitle: { color: '#fff', textAlign: 'center', fontSize: 21, fontWeight: '900' },
  errorCard: { position: 'absolute', left: 20, right: 20, bottom: 28, borderRadius: 18, padding: 16 },
  errorCardTop: { top: 16, bottom: undefined },
  overlayDock: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  error: { textAlign: 'center', fontSize: 13, lineHeight: 19, fontWeight: '800' },
  button: { minHeight: 48, minWidth: 190, marginTop: 14, borderRadius: 13, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center' },
  buttonText: { color: '#fff', fontSize: 14, fontWeight: '900' },
});

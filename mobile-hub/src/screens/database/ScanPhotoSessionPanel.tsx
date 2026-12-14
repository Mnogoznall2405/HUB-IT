import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { AppState } from 'react-native';
import { useAuth, useServerCheck } from '../../auth/AuthContext';
import { NativeScanPhotoPanel } from '../../components/database/NativeScanPhotoPanel';
import { showNativeToast } from '../../components/nativeToast';
import { shareDiagnosticReport } from '../../diagnostics/diagnostics';
import { getBatteryOptimizationState, openBatteryOptimizationSettings } from '../../network/batteryOptimization';

type Props = Omit<ComponentProps<typeof NativeScanPhotoPanel>,
  'link' | 'onCheckLink' | 'onSendDiagnostics' | 'onBatterySettings'>;

const PROBE_INTERVAL_MS = 60_000;
const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000];

// Only the active photo session needs to observe server probes and battery restrictions.
export function ScanPhotoSessionPanel(props: Props) {
  const { offlineMode, checkServerNow } = useAuth();
  const check = useServerCheck();
  const [checking, setChecking] = useState(false);
  const [batteryRestricted, setBatteryRestricted] = useState(false);
  const mounted = useRef(false);
  const inFlight = useRef(false);
  const failures = useRef(0);
  const active = useRef(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');

  useEffect(() => {
    mounted.current = true;
    void getBatteryOptimizationState().then(state => {
      if (mounted.current) setBatteryRestricted(state === 'restricted');
    });
    return () => { mounted.current = false; };
  }, []);

  const checkLink = useCallback(async (manual: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setChecking(true);
    try {
      const ok = await checkServerNow();
      failures.current = ok ? 0 : failures.current + 1;
      if (manual && mounted.current) showNativeToast(ok ? 'Сервер отвечает' : 'Сервер не отвечает — проверьте Wi-Fi');
    } finally {
      inFlight.current = false;
      if (mounted.current) setChecking(false);
    }
  }, [checkServerNow]);

  // При физическом обрыве повтор уже выполняет AuthContext. Здесь нужен случай,
  // когда сеть подключена, а сервер временно недоступен.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function schedule(resumed: boolean) {
      clearTimeout(timer);
      if (!active.current || offlineMode || checking) return;
      const retryIndex = Math.min(Math.max(failures.current - 1, 0), RETRY_DELAYS_MS.length - 1);
      const interval = check?.ok ? PROBE_INTERVAL_MS : RETRY_DELAYS_MS[retryIndex];
      const age = check ? Math.max(0, Date.now() - check.at) : interval;
      if (resumed && !check?.ok) void checkLink(false);
      else timer = setTimeout(() => { void checkLink(false); }, Math.max(0, interval - age));
    }
    schedule(false);
    const subscription = AppState.addEventListener('change', (state) => {
      const wasActive = active.current;
      active.current = state === 'active';
      schedule(!wasActive && active.current);
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, [check, checking, checkLink, offlineMode]);

  async function sendDiagnostics() {
    try {
      await shareDiagnosticReport();
    } catch {
      if (mounted.current) showNativeToast('Не удалось подготовить диагностику');
    }
  }

  async function openSettings() {
    const opened = await openBatteryOptimizationSettings();
    if (!opened && mounted.current) showNativeToast('Откройте Настройки → Батарея → HUB-IT → Без ограничений');
  }

  return (
    <NativeScanPhotoPanel
      {...props}
      link={{ offline: offlineMode, check, checking, batteryRestricted }}
      onCheckLink={() => { void checkLink(true); }}
      onSendDiagnostics={sendDiagnostics}
      onBatterySettings={openSettings}
    />
  );
}

import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useAuth, useServerCheck } from '../../auth/AuthContext';
import { NativeScanPhotoPanel } from '../../components/database/NativeScanPhotoPanel';
import { showNativeToast } from '../../components/nativeToast';
import { shareDiagnosticReport } from '../../diagnostics/diagnostics';
import { getBatteryOptimizationState, openBatteryOptimizationSettings } from '../../network/batteryOptimization';

type Props = Omit<ComponentProps<typeof NativeScanPhotoPanel>,
  'link' | 'onCheckLink' | 'onSendDiagnostics' | 'onBatterySettings'>;

// Only the active photo session needs to observe server probes and battery restrictions.
export function ScanPhotoSessionPanel(props: Props) {
  const { offlineMode, checkServerNow } = useAuth();
  const check = useServerCheck();
  const [checking, setChecking] = useState(false);
  const [batteryRestricted, setBatteryRestricted] = useState(false);
  const mounted = useRef(false);
  const inFlight = useRef(false);

  useEffect(() => {
    mounted.current = true;
    void getBatteryOptimizationState().then(state => {
      if (mounted.current) setBatteryRestricted(state === 'restricted');
    });
    return () => { mounted.current = false; };
  }, []);

  async function checkLink() {
    if (inFlight.current) return;
    inFlight.current = true;
    setChecking(true);
    try {
      const ok = await checkServerNow();
      if (mounted.current) showNativeToast(ok ? 'Сервер отвечает' : 'Сервер не отвечает — проверьте Wi-Fi');
    } finally {
      inFlight.current = false;
      if (mounted.current) setChecking(false);
    }
  }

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
      onCheckLink={() => { void checkLink(); }}
      onSendDiagnostics={sendDiagnostics}
      onBatterySettings={openSettings}
    />
  );
}

import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo, useCallback } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MfuDevice } from '../../api/mfuApi';
import { minimumMfuSupplyPercent, mfuSnmpStatusLabel } from '../../mfu/nativeMfuModel';
import { ink, type FluentTokens } from '../../theme/workspaceTokens';
import { IconBlock, ProgressTrack } from '../ui/WorkspaceVisuals';

function pingLabel(status: MfuDevice['ping']['status']): string {
  if (status === 'online') return 'В сети';
  if (status === 'offline') return 'Оффлайн';
  return 'Неизвестно';
}

export const NativeMfuDeviceCard = memo(function NativeMfuDeviceCard({ device, tokens, onPress }: { device: MfuDevice; tokens: FluentTokens; onPress: (device: MfuDevice) => void }) {
  const minimum = minimumMfuSupplyPercent(device);
  const live = device.ping.status === 'online' && device.snmp.status === 'ok';
  const supply = device.snmp.supplies.find(item => item.percent === minimum)?.name || 'Расходник';
  const supplyLabel = minimum === null ? '' : `${live ? supply : 'Расходник'} ${Math.round(minimum)}%`;
  const lastSuccess = new Date(device.snmp.last_success_at);
  const lastSuccessLabel = Number.isNaN(lastSuccess.getTime()) ? '' : lastSuccess.toLocaleString('ru-RU');
  const pingColor = device.ping.status === 'online' ? tokens.success : (device.ping.status === 'offline' ? tokens.error : tokens.textTertiary);
  const handlePress = useCallback(() => onPress(device), [device, onPress]);
  return (
    <Pressable
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={[device.model_name || device.type_name, pingLabel(device.ping.status), device.branch_name,
        device.location_name, mfuSnmpStatusLabel(device.snmp.status), !live && 'Нет свежего ответа устройства',
        !live && lastSuccessLabel, supplyLabel].filter(Boolean).join('. ')}
      accessibilityHint="Открывает подробности МФУ"
      style={({ pressed }) => [styles.card, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, opacity: pressed ? 0.76 : 1 }]}
    >
      <IconBlock icon="printer" color={!live ? ink.slate : minimum !== null && minimum < 20 ? ink.orange : ink.mint} />
      <View style={styles.content}>
        <Text numberOfLines={2} style={[styles.title, { color: tokens.textPrimary }]}>{device.model_name || device.type_name || 'МФУ'}</Text>
        <Text numberOfLines={1} style={[styles.meta, { color: tokens.textSecondary }]}>{device.inv_no || device.hostname || device.ip_address || 'Без идентификатора'}</Text>
        <Text numberOfLines={1} style={[styles.meta, { color: tokens.textSecondary }]}>{device.branch_name || 'Без филиала'} · {device.location_name || 'Без локации'}</Text>
        {!live ? <Text style={[styles.meta, { color: tokens.warning }]}>
          {device.snmp.status === 'ok' ? 'Нет свежего ответа устройства' : mfuSnmpStatusLabel(device.snmp.status)}
          {lastSuccessLabel ? ` · Последние данные: ${lastSuccessLabel}` : ' · Нет свежих данных'}
        </Text> : null}
        {minimum !== null && live ? <>
          <Text style={[styles.badgeText, { marginTop: 9, color: minimum < 20 ? tokens.warning : tokens.textPrimary }]}>{supplyLabel}</Text>
          <ProgressTrack tokens={tokens} value={minimum} color={minimum < 20 ? tokens.warning : tokens.success} />
        </> : null}
        <View style={styles.badges}>
          <View style={[styles.badge, { backgroundColor: tokens.panelInset }]}><View style={[styles.dot, { backgroundColor: pingColor }]} /><Text style={[styles.badgeText, { color: tokens.textPrimary }]}>{pingLabel(device.ping.status)}</Text></View>
          {!live && minimum !== null ? <Text style={[styles.meta, { color: tokens.textSecondary }]}>{supplyLabel}</Text> : null}
          {device.snmp.page_total !== null ? <View style={[styles.badge, { backgroundColor: tokens.panelInset }]}><Text style={[styles.badgeText, { color: tokens.textPrimary }]}>{Math.round(device.snmp.page_total)} стр.</Text></View> : null}
        </View>
      </View>
      <MaterialCommunityIcons name="chevron-right" size={22} color={tokens.iconMuted} />
    </Pressable>
  );
});

const styles = StyleSheet.create({
  card: { minHeight: 112, borderRadius: 19, padding: 12, flexDirection: 'row', alignItems: 'flex-start', gap: 11 },
  content: { flex: 1, minWidth: 0 },
  title: { fontFamily: 'Manrope', fontSize: 16, lineHeight: 22, fontWeight: '800' },
  meta: { marginTop: 2, fontSize: 12, lineHeight: 18 },
  badges: { marginTop: 8, flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  badge: { maxWidth: '100%', minHeight: 28, borderRadius: 13, paddingHorizontal: 8, flexDirection: 'row', alignItems: 'center', gap: 5 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  badgeText: { flexShrink: 1, fontSize: 12, lineHeight: 18, fontWeight: '800' },
});

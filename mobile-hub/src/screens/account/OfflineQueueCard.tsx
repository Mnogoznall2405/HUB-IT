import { useEffect, useState } from 'react';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { AppState, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { readChatQueueSummary, subscribeNativeChatOutbox } from '../../chat/nativeChatOutbox';
import { getPendingChatReplyCount, subscribePendingChatReplies } from '../../notifications/pendingNotificationReplies';
import { getOfflineCommandCount, subscribeOfflineCommandQueue } from '../../offline/offlineCommandQueue';
import type { FluentTokens } from '../../theme/fluentTokens';
import { AccountSecondaryButton, AccountSectionCard } from './AccountChrome';
import { formatBytes } from './offlineCenterModel';

type QueueState = {
  chat: Awaited<ReturnType<typeof readChatQueueSummary>> | null;
  replies: number | null;
  reads: number | null;
};

export function OfflineQueueCard({ userId, tokens, canReadChat, offline, busy, retrying, fileCacheBytes, batteryBusy, clearing, onRetry, onOpenChat, onBattery, onClear }: {
  userId: number;
  tokens: FluentTokens;
  canReadChat: boolean;
  offline: boolean;
  busy: boolean;
  retrying: boolean;
  fileCacheBytes: number | null;
  batteryBusy: boolean;
  clearing: boolean;
  onRetry: () => void;
  onOpenChat: () => void;
  onBattery: () => void;
  onClear: () => void;
}) {
  const backgroundLabel = Platform.OS === 'ios' ? 'Настройки приложения в iOS' : 'Настройки батареи и фона';
  const [state, setState] = useState<QueueState>();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!userId) return;
    let epoch = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      timer = undefined;
      const request = ++epoch;
      const [chat, replies, reads] = await Promise.all([
        canReadChat ? readChatQueueSummary(userId).catch(() => null) : null,
        getPendingChatReplyCount(userId).catch(() => null),
        getOfflineCommandCount(userId, true).catch(() => null),
      ]);
      if (request === epoch) setState({ chat, replies, reads });
    };
    // Coalesce bursts of outbox writes without re-reading the encrypted catalog.
    const changed = () => {
      if (!timer) timer = setTimeout(load, 100);
    };
    const unsubscribeChat = canReadChat ? subscribeNativeChatOutbox(changed) : undefined;
    const unsubscribeReplies = subscribePendingChatReplies(changed);
    const unsubscribeReads = subscribeOfflineCommandQueue(changed);
    const app = AppState.addEventListener('change', next => { if (next === 'active') changed(); });
    void load();
    return () => {
      epoch++;
      clearTimeout(timer);
      unsubscribeChat?.();
      unsubscribeReplies();
      unsubscribeReads();
      app.remove();
    };
  }, [canReadChat, refresh, retrying, userId]);

  const chat = state?.chat;
  const failed = state && ((canReadChat && !chat) || state.replies == null || state.reads == null);
  const allReadable = Boolean(state) && (!canReadChat || Boolean(chat)) && state?.replies != null && state?.reads != null;
  const queueEmpty = allReadable
    && (chat?.pending ?? 0) === 0
    && (chat?.preparing ?? 0) === 0
    && (chat?.manual ?? 0) === 0
    && (chat?.cancelled ?? 0) === 0
    && (chat?.retry ?? 0) === 0
    && (chat?.files ?? 0) === 0
    && (state?.replies ?? 0) === 0
    && (state?.reads ?? 0) === 0;
  const text = [styles.text, { color: tokens.textPrimary }];
  const hint = [styles.hint, { color: tokens.textSecondary }];
  return (
    <AccountSectionCard tokens={tokens} title="Синхронизация">
      <View style={styles.group}>
        {!state ? <Text style={hint}>Проверяем очереди…</Text> : null}
        {state && queueEmpty && !failed ? (
          <View style={styles.emptyRow}>
            <MaterialCommunityIcons name="check-circle-outline" size={20} color={tokens.success} />
            <Text accessibilityLiveRegion="polite" style={[text, styles.flexShrink]}>Очередь пуста</Text>
          </View>
        ) : null}
        {canReadChat && (!queueEmpty || failed || !state) ? (
          <View style={[styles.chat, { backgroundColor: tokens.panelInset }]}>
            <Text accessibilityLiveRegion="polite" style={text}>Сообщения чата: {chat?.pending ?? '—'}</Text>
            {chat ? <Text style={hint}>Вложений в очереди: {chat.files}</Text> : null}
            {chat?.preparing ? <Text style={hint}>Ещё не сохранено файлов: {chat.preparing}. Не закрывайте приложение.</Text> : null}
            {chat?.retry ? <Text style={hint}>Ждут автоповтора: {chat.retry}</Text> : null}
            {chat?.manual ? <Text style={[styles.text, { color: tokens.warning }]}>Требуют ручной проверки: {chat.manual}</Text> : null}
            {chat?.cancelled ? <Text style={hint}>Отменено: {chat.cancelled}. Не отправятся автоматически.</Text> : null}
          </View>
        ) : null}
        {state && (!queueEmpty || failed) ? (
          <View style={styles.counts}>
            <Text style={text}>Ответы из уведомлений: {state?.replies ?? '—'}</Text>
            <Text style={text}>Отметки прочтения: {state?.reads ?? '—'}</Text>
          </View>
        ) : null}
        {failed ? <>
          <Text accessibilityRole="alert" style={{ color: tokens.error }}>Часть очередей недоступна.</Text>
          <AccountSecondaryButton tokens={tokens} label="Проверить очереди" onPress={() => setRefresh(value => value + 1)} />
        </> : null}
        <Text style={hint}>{offline
          ? 'Повторная отправка доступна после восстановления связи.'
          : 'Повтор касается только ответов из уведомлений и отметок прочтения.'}</Text>
        <View style={styles.actionsRow}>
          <AccountSecondaryButton tokens={tokens} disabled={offline || busy} loading={retrying}
            label="Повторить отправку" onPress={onRetry} />
          {canReadChat ? <AccountSecondaryButton tokens={tokens} label="Открыть очередь чата" onPress={onOpenChat} /> : null}
        </View>

        <View style={[styles.storage, { borderTopColor: tokens.borderSoft }]}>
          <Text accessibilityRole="header" style={[styles.storageTitle, { color: tokens.textSecondary }]}>Хранилище и фон</Text>
          <View style={styles.storageRow}>
            <MaterialCommunityIcons name="folder-outline" size={20} color={tokens.iconMuted} />
            <Text style={[styles.storageLabel, { color: tokens.textPrimary }]}>Кэш файлов</Text>
            <Text style={[styles.storageValue, { color: tokens.textSecondary }]}>{fileCacheBytes == null ? '—' : formatBytes(fileCacheBytes)}</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={backgroundLabel}
            accessibilityState={{ busy: batteryBusy, disabled: batteryBusy }}
            disabled={batteryBusy}
            onPress={onBattery}
            style={({ pressed }) => [styles.storageAction, pressed && { backgroundColor: tokens.actionHover }]}
          >
            <MaterialCommunityIcons name="battery-outline" size={20} color={tokens.accentText} />
            <Text style={[styles.storageLabel, { color: tokens.textPrimary }]}>{backgroundLabel}</Text>
            <MaterialCommunityIcons name="open-in-new" size={17} color={tokens.iconMuted} />
          </Pressable>
          <Pressable
            testID="native-offline-clear-cache"
            accessibilityRole="button"
            accessibilityLabel="Очистить кэш файлов"
            accessibilityState={{ busy: clearing, disabled: clearing || busy }}
            disabled={clearing || busy}
            onPress={onClear}
            style={({ pressed }) => [styles.storageAction, styles.clearAction, { borderTopColor: tokens.borderSoft }, pressed && { backgroundColor: tokens.actionHover }]}
          >
            <MaterialCommunityIcons name="delete-outline" size={20} color={tokens.error} />
            <Text style={[styles.storageLabel, { color: tokens.error }]}>Очистить кэш файлов</Text>
          </Pressable>
        </View>
      </View>
    </AccountSectionCard>
  );
}

const styles = StyleSheet.create({
  group: { gap: 10 },
  emptyRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
  chat: { borderRadius: 12, padding: 12, gap: 4 },
  counts: { gap: 4, marginTop: 4 },
  actionsRow: { gap: 8 },
  storage: { marginTop: 6, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth, gap: 2 },
  storageTitle: { fontSize: 12, lineHeight: 16, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 4 },
  storageRow: { minHeight: 44, paddingVertical: 9, flexDirection: 'row', alignItems: 'center', gap: 10 },
  storageAction: { minHeight: 44, marginHorizontal: -8, paddingHorizontal: 8, paddingVertical: 9, borderRadius: 10, flexDirection: 'row', alignItems: 'center', gap: 10 },
  storageLabel: { flex: 1, minWidth: 0, fontSize: 14, lineHeight: 19, fontWeight: '600' },
  storageValue: { fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
  clearAction: { marginTop: 4, borderTopWidth: StyleSheet.hairlineWidth, borderRadius: 0 },
  flexShrink: { flexShrink: 1, minWidth: 0 },
  text: { fontSize: 14, lineHeight: 20, fontWeight: '700', fontVariant: ['tabular-nums'] },
  hint: { fontSize: 13, lineHeight: 18 },
});

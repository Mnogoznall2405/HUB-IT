import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import { useChatTokens } from '../../theme/chatTokens';
import { chatReactions, chatWallpapers, type ChatAppearance } from '../../chat/chatAppearance';
import { cancelScheduledText, deliveryCapabilities, scheduledTexts, type ScheduledText } from '../../api/chatDeliveryOptions';
import { formatApiError } from '../../api/formatError';
import type { UnconfirmedDelivery } from '../../chat/chatDrafts';

const two = (n: number) => String(n).padStart(2, '0');
const localDate = (at: Date) => [two(at.getDate()), two(at.getMonth() + 1), at.getFullYear()].join('.');
const localTime = (at: Date) => [two(at.getHours()), two(at.getMinutes())].join(':');
function parseLocal(day: string, time: string) {
  const values = /^(\d\d)\.(\d\d)\.(\d{4}) (\d\d):(\d\d)$/.exec(day + ' ' + time);
  if (!values) return null;
  const [, d, m, y, h, min] = values.map(Number);
  const at = new Date(y, m - 1, d, h, min);
  return localDate(at) === day && localTime(at) === time ? at : null;
}

type Props = {
  unconfirmed?: UnconfirmedDelivery;
  conversationId: string;
  mode: 'appearance' | 'send';
  appearance: ChatAppearance;
  loadingAppearance: boolean;
  retryAppearance?: () => void;
  canSend: boolean;
  onClose: () => void;
  onSave: (prefs: ChatAppearance) => Promise<void>;
  onDeliver: (when: Date | null) => Promise<void>;
};

export function ChatOptionsSheet({ conversationId, mode, appearance, loadingAppearance, retryAppearance, canSend, onClose, onSave, onDeliver, unconfirmed }: Props) {
  const t = useChatTokens();
  const reduced = useReducedMotion();
  const [edited, setPrefs] = useState<ChatAppearance | null>(null);
  const prefs = edited ?? appearance;
  const [screen, setScreen] = useState<'appearance' | 'send' | 'queue'>(mode);
  const [caps, setCaps] = useState<Awaited<ReturnType<typeof deliveryCapabilities>> | null>(null);
  const [queue, setQueue] = useState<ScheduledText[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const mounted = useRef(true);
  const [day, setDay] = useState(() => localDate(new Date(Date.now() + 3600000)));
  const [time, setTime] = useState(() => localTime(new Date(Date.now() + 3600000)));
  const [removeId, setRemoveId] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!canSend || screen === 'appearance') return;
    let active = true;
    setError('');
    setCaps(null);
    void deliveryCapabilities().then(async result => {
      if (!active) return;
      if (screen === 'queue' && result.scheduled) {
        const items = await scheduledTexts(conversationId);
        if (!active) return;
        setQueue(items);
      }
      setCaps(result);
    }).catch(cause => {
      if (active) setError(formatApiError(cause, 'Не удалось получить параметры отправки'));
    });
    return () => { active = false; };
  }, [screen, conversationId, canSend, retry]);
  const close = () => {
    if (pending.current) return;
    if (screen === 'queue') { setError(''); setScreen(mode); setRemoveId(''); }
    else onClose();
  };
  const submit = async (action: () => Promise<void>, dismiss = true) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
      if (mounted.current && dismiss) onClose();
    } catch (cause) {
      if (mounted.current) setError(formatApiError(cause, 'Действие не выполнено. Попробуйте ещё раз.'));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const schedule = () => {
    const when = parseLocal(day, time);
    if (!when) { setError('Введите дату ДД.ММ.ГГГГ и время ЧЧ:ММ.'); return; }
    const delay = when.getTime() - Date.now();
    if (delay < 30000 || delay > 366 * 86400000) {
      setError('Выберите время от 30 секунд до 366 дней от текущего момента.');
      return;
    }
    void submit(() => onDeliver(when));
  };
  const preset = (minutes: number) => {
    const at = new Date(Date.now() + minutes * 60000);
    setDay(localDate(at)); setTime(localTime(at)); setError('');
  };
  const text = { color: t.textPrimary };
  const secondary = { color: t.textSecondary };
  const button = (label: string, action: () => void, primary = false) => (
    <Pressable onPress={action} accessibilityRole="button" accessibilityLabel={label} disabled={busy}
      style={({ pressed }) => [styles.action, { backgroundColor: primary ? t.composerActionBg : t.sidebarSearchBg, opacity: pressed || busy ? 0.65 : 1 }]}>
      <Text style={{ color: primary ? t.composerActionText : t.accentText, fontWeight: '600', textAlign: 'center' }}>{label}</Text>
    </Pressable>
  );
  const chip = (label: string, title: string, selected: boolean, action: () => void, bg?: string) => (
    <Pressable key={label} accessibilityLabel={label} accessibilityRole="button" accessibilityState={{ selected }}
      disabled={busy} onPress={action} style={[styles.chip, { backgroundColor: bg || t.sidebarSearchBg, borderColor: selected ? t.accentText : 'transparent' }]}>
      <Text style={[text, { fontSize: title.length <= 2 ? 19 : 14 }]}>{title}</Text>
    </Pressable>
  );
  const title = screen === 'appearance' ? 'Оформление чата' : screen === 'send' ? 'Способ отправки' : 'Отложенные сообщения';
  return (
    <Modal transparent animationType={reduced ? 'none' : 'fade'} onRequestClose={close}>
      <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <Pressable style={StyleSheet.absoluteFill} onPress={close} accessible={false} />
        <View style={[styles.sheet, { backgroundColor: t.panelBg }]}>
          <View style={styles.header}>
            <Text accessibilityRole="header" style={[styles.title, text]}>{title}</Text>
            <Pressable onPress={close} accessibilityRole="button" accessibilityLabel="Закрыть параметры" style={styles.close}>
              <MaterialCommunityIcons name={screen === 'queue' ? 'arrow-left' : 'close'} color={t.textSecondary} size={24} />
            </Pressable>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
            {screen === 'appearance' && loadingAppearance ? (
              retryAppearance ? <>
                <Text accessibilityRole="alert" style={secondary}>Не удалось загрузить оформление</Text>
                {button('Повторить', retryAppearance)}
              </> : <ActivityIndicator color={t.accentText} />
            ) : screen === 'appearance' ? <>
              <Text style={[styles.label, text]}>Быстрая реакция</Text>
              <View style={styles.row}>{chatReactions.map(emoji => chip('Быстрая реакция ' + emoji, emoji,
                prefs.quickReaction === emoji, () => setPrefs({ ...prefs, quickReaction: emoji })))}</View>
              <Text style={[styles.label, text]}>Размер текста</Text>
              <View style={styles.row}>{[14, 16, 18, 20].map(size => chip('Размер текста ' + size, String(size),
                prefs.fontSize === size, () => setPrefs({ ...prefs, fontSize: size })))}</View>
              <Text style={secondary}>Реакция и размер текста применяются ко всем чатам на этом устройстве.</Text>
              <Text style={[styles.label, text]}>Фон этого диалога</Text>
              <View style={styles.row}>{(Object.keys(chatWallpapers) as ChatAppearance['wallpaper'][]).map(key => {
                const [name, light, dark] = chatWallpapers[key];
                return chip('Фон ' + name, name, key === prefs.wallpaper, () => setPrefs({ ...prefs, wallpaper: key }),
                  (t.scheme === 'dark' ? dark : light) || t.threadBg);
              })}</View>
              <View style={[styles.sample, { backgroundColor: chatWallpapers[prefs.wallpaper][t.scheme === 'dark' ? 2 : 1] || t.threadBg }]}>
                <Text style={[styles.example, { color: t.bubbleOwnText, backgroundColor: t.bubbleOwnBg, fontSize: prefs.fontSize }]}>До встречи! {prefs.quickReaction}</Text>
              </View>
              {button('Применить оформление', () => void submit(() => onSave(prefs)), true)}
              {canSend ? button('Отложенные сообщения', () => setScreen('queue')) : null}
            </> : !canSend ? <Text style={secondary}>Отправка недоступна.</Text> : !caps ? (
              error ? button('Повторить', () => setRetry(v => v + 1)) : <ActivityIndicator color={t.accentText} />
            ) : screen === 'queue' ? <>
              {!caps.scheduled ? <Text style={secondary}>Отложенная отправка отключена на сервере.</Text>
                : !queue.length ? <Text style={secondary}>Нет отложенных сообщений</Text> : null}
              {queue.map(item => <View key={item.id} style={[styles.item, { backgroundColor: t.sidebarSearchBg }]}>
                <Text style={{ color: t.accentText }}>{new Date(item.scheduled_for).toLocaleString('ru-RU')}</Text>
                <Text style={text} numberOfLines={4}>{item.body}</Text>
                {item.status === 'failed' ? <Text style={{ color: t.dangerText }}>Не доставлено</Text> : null}
                {item.status === 'sending' ? <Text style={secondary}>Отправляется…</Text> : removeId === item.id
                  ? button('Подтвердить отмену', () => void submit(async () => {
                    await cancelScheduledText(item.id);
                    setQueue(items => items.filter(row => row.id !== item.id));
                    setRemoveId('');
                  }, false))
                  : button('Отменить отправку', () => setRemoveId(item.id))}
              </View>)}
            </> : <>
              {caps.quiet && unconfirmed?.kind !== 'schedule' ? <>
                {button('Отправить без push-уведомления', () => void submit(() => onDeliver(null)))}
                <Text style={secondary}>В открытом приложении получатель может услышать звук.</Text>
              </> : null}
              {caps.scheduled && unconfirmed?.kind !== 'quiet' ? <>
                {!caps.safeSchedule ? (
                  <Text style={secondary}>Для планирования отправки требуется обновление сервера.</Text>
                ) : unconfirmed?.kind === 'schedule' ? <>
                  <Text style={text}>Ожидает подтверждения · {new Date(unconfirmed.at).toLocaleString('ru-RU')}</Text>
                  {unconfirmed.id
                    ? button('Повторить запрос', () => void submit(() => onDeliver(new Date(unconfirmed.at))), true)
                    : <Text style={secondary}>Проверьте очередь перед новой отправкой.</Text>}
                </> : <>
                <Text style={[styles.label, text]}>Отправить позже</Text>
                <View style={styles.row}>
                  {button('Через 15 мин', () => preset(15))}
                  {button('Через час', () => preset(60))}
                </View>
                <Text style={secondary}>Дата и время на этом устройстве</Text>
                <View style={styles.row}>
                  <TextInput value={day} onChangeText={setDay} maxLength={10} editable={!busy} accessibilityLabel="Дата отправки"
                    style={[styles.field, text, { backgroundColor: t.sidebarSearchBg }]} />
                  <TextInput value={time} onChangeText={setTime} maxLength={5} editable={!busy} accessibilityLabel="Время отправки"
                    style={[styles.field, text, { backgroundColor: t.sidebarSearchBg }]} />
                </View>
                {button('Запланировать отправку', schedule, true)}
                </>}
                {button('Отложенные сообщения', () => setScreen('queue'))}
              </> : !caps.quiet || unconfirmed?.kind === 'schedule' ? <Text style={secondary}>Способ отправки недоступен. Текст остался в поле ввода.</Text> : null}
            </>}
            {busy ? <ActivityIndicator color={t.accentText} /> : null}
            {error ? <Text accessibilityRole="alert" style={{ color: t.dangerText }}>{error}</Text> : null}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.42)', justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, maxHeight: '90%', width: '100%', maxWidth: 560, alignSelf: 'center' },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 18, paddingTop: 10 },
  title: { flex: 1, fontSize: 20, fontWeight: '700' },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  body: { padding: 18, paddingBottom: 36, gap: 12 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  label: { fontWeight: '600', fontSize: 16 },
  action: { paddingHorizontal: 14, paddingVertical: 12, minHeight: 46, justifyContent: 'center', borderRadius: 16 },
  chip: { paddingHorizontal: 9, minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 16, borderWidth: 2 },
  field: { flex: 1, minWidth: 112, paddingHorizontal: 12, fontSize: 16, minHeight: 48, borderRadius: 12 },
  item: { padding: 12, borderRadius: 16, gap: 6 },
  sample: { padding: 12, borderRadius: 16, alignItems: 'flex-end' },
  example: { padding: 12, borderRadius: 16 },
});

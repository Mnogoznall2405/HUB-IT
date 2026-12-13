import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Button } from 'react-native-paper';
import type { ChatUserSummary } from '../../api/types';
import { useNewGroupDraft } from '../../chat/useNewGroupDraft';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ScreenSheet } from './ScreenSheet';
import { type SheetCloseReason, useSheetDeviceLog } from './sheetDeviceLog';

type AiBot = { id: string; name: string };

export function NewChatSheet({
  visible,
  ownerId,
  offline = false,
  users,
  bots,
  variant = 'chats',
  onClose,
  onDirect,
  onSearchUsers,
  onGroup,
  onBot,
  onGeneralAi,
}: {
  visible: boolean;
  ownerId: number;
  offline?: boolean;
  users: ChatUserSummary[];
  bots: AiBot[];
  variant?: 'chats' | 'ai';
  onClose: () => void;
  onDirect: (userId: number) => void | Promise<void>;
  onSearchUsers?: (query: string) => Promise<ChatUserSummary[]>;
  onGroup: (title: string, memberIds: number[], clearSubmitted: () => Promise<void>) => Promise<void>;
  onBot: (botId: string) => void | Promise<void>;
  onGeneralAi?: () => void | Promise<void>;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const [mode, setMode] = useState<'direct' | 'group'>('direct');
  const [query, setQuery] = useState('');
  const restoreGroup = useCallback(() => setMode('group'), []);
  const draft = useNewGroupDraft(visible && variant === 'chats' ? ownerId : 0, restoreGroup);
  const { title: groupTitle, members } = draft.group;
  const selected = useMemo(() => members.map(member => member.id), [members]);
  const creating = useRef(false);
  const [busy, setBusy] = useState(false);
  const [remoteUsers, setRemoteUsers] = useState<{ query: string; items: ChatUserSummary[] } | null>(null);
  const [searchingUsers, setSearchingUsers] = useState(false);
  const [userSearchError, setUserSearchError] = useState('');
  const markClose = useSheetDeviceLog('new_chat', visible);
  const wasVisible = useRef(false);

  useEffect(() => {
    if (visible && !wasVisible.current && offline && variant === 'chats') setMode('group');
    wasVisible.current = visible;
    if (visible) return;
    setMode('direct');
    setQuery('');
    setBusy(false);
    setRemoteUsers(null);
    setSearchingUsers(false);
    setUserSearchError('');
  }, [visible, offline, variant]);

  useEffect(() => {
    const normalizedQuery = query.trim();
    if (!visible || offline || variant !== 'chats' || !normalizedQuery || !onSearchUsers) {
      setSearchingUsers(false);
      setUserSearchError('');
      return;
    }

    let active = true;
    setSearchingUsers(true);
    setUserSearchError('');
    const timer = setTimeout(() => {
      void onSearchUsers(normalizedQuery)
        .then((items) => {
          if (!active) return;
          setRemoteUsers({ query: normalizedQuery, items });
          setSearchingUsers(false);
        })
        .catch(() => {
          if (!active) return;
          setUserSearchError('Не удалось выполнить поиск по каталогу. Повторите попытку.');
          setSearchingUsers(false);
        });
    }, 250);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [offline, onSearchUsers, query, variant, visible]);

  const candidates = useMemo(() => {
    const known = new Map(users.map(user => [user.id, user]));
    if (offline && remoteUsers) for (const user of remoteUsers.items) known.set(user.id, user);
    if (mode === 'group') {
      for (const member of members) if (!known.has(member.id)) known.set(member.id, member);
    }
    return [...known.values()];
  }, [members, mode, offline, remoteUsers, users]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const source = !offline && remoteUsers?.query === query.trim() ? remoteUsers.items : candidates;
    if (!q) return source;
    return source.filter((u) => {
      const name = `${u.full_name || ''} ${u.username} ${u.corporate_email || ''}`.toLowerCase();
      return name.includes(q) || String(u.id).includes(q);
    });
  }, [query, remoteUsers, candidates, offline]);

  const toggle = ({ id, full_name, username }: ChatUserSummary) => {
    draft.edit({
      title: groupTitle,
      members: selected.includes(id) ? members.filter(person => person.id !== id) : [...members, { id, full_name, username }],
    });
  };

  const reset = () => {
    if (busy) return;
    onClose();
  };

  // A refused close (busy) must not leave a mark for the next close to report.
  const closeBy = (reason: SheetCloseReason) => {
    if (busy) return;
    markClose(reason);
    reset();
  };

  const runCreate = async (action: () => void | Promise<void>) => {
    if (creating.current || offline) return;
    creating.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      creating.current = false;
      setBusy(false);
    }
  };

  return (
    <ScreenSheet
      visible={visible}
      onClose={reset}
      onDismissReason={(reason) => { if (!busy) markClose(reason); }}
      dismissAccessibilityLabel="Закрыть создание диалога"
      sheetStyle={styles.card}
    >
        <View accessibilityViewIsModal>
          <Text style={styles.title}>{variant === 'ai' ? 'Новый AI-чат' : 'Новый диалог'}</Text>
          {offline ? (
            <Text accessibilityLiveRegion="polite" style={styles.busy}>
              {variant === 'ai' ? 'Для создания чата нужна сеть.' : 'Без сети можно сохранить черновик группы. Для создания диалога нужна сеть.'}
            </Text>
          ) : null}
          {variant === 'ai' ? (
            <>
              <Text style={styles.aiHint}>
                Выберите помощника. Для каждого нового чата создаётся отдельная история.
              </Text>
              <ScrollView style={styles.list}>
                {onGeneralAi ? (
                  <Pressable
                    disabled={busy || offline}
                    onPress={() => { void runCreate(onGeneralAi); }}
                    style={[styles.userRow, (busy || offline) && styles.disabled]}
                    accessibilityRole="button"
                    accessibilityLabel="Открыть HUB Ассистент"
                    accessibilityState={{ disabled: busy || offline }}
                  >
                    <Text style={styles.userName}>HUB Ассистент</Text>
                    <Text style={styles.userMeta}>Общение, база знаний, файлы и документы</Text>
                  </Pressable>
                ) : null}
                {bots.map((bot) => (
                  <Pressable
                    key={bot.id}
                    disabled={busy || offline}
                    onPress={() => { void runCreate(() => onBot(bot.id)); }}
                    style={[styles.userRow, (busy || offline) && styles.disabled]}
                    accessibilityRole="button"
                    accessibilityLabel={`Открыть диалог с ботом ${bot.name}`}
                    accessibilityState={{ disabled: busy || offline }}
                  >
                    <Text style={styles.userName}>{bot.name}</Text>
                    <Text style={styles.userMeta}>Корпоративный помощник HUB</Text>
                  </Pressable>
                ))}
                {!bots.length ? (
                  <Text style={styles.empty}>Корпоративные помощники пока недоступны.</Text>
                ) : null}
              </ScrollView>
              {busy ? <Text accessibilityLiveRegion="polite" style={styles.busy}>Открываем диалог…</Text> : null}
              <Button disabled={busy} onPress={() => closeBy('button')}>Закрыть</Button>
            </>
          ) : (
            <>
          <View style={styles.modeRow}>
            {(['direct', 'group'] as const).map((m) => (
              <Pressable
                key={m}
                disabled={busy}
                onPress={() => setMode(m)}
                style={[styles.modeBtn, mode === m && styles.modeBtnActive, busy && styles.disabled]}
                accessibilityRole="button"
                accessibilityState={{ selected: mode === m, disabled: busy }}
                accessibilityLabel={m === 'direct' ? 'Личный диалог' : 'Групповой диалог'}
              >
                <Text style={mode === m ? styles.modeTextActive : styles.modeText}>
                  {m === 'direct' ? 'Личный' : 'Группа'}
                </Text>
              </Pressable>
            ))}
          </View>
          <TextInput
            placeholder="Поиск по имени, логину или почте"
            value={query}
            onChangeText={setQuery}
            editable={!busy}
            style={styles.search}
            placeholderTextColor={chatTokens.textSecondary}
            accessibilityLabel="Поиск пользователей"
          />
          {searchingUsers ? (
            <Text accessibilityLiveRegion="polite" style={styles.busy}>Ищем в каталоге…</Text>
          ) : null}
          {userSearchError ? (
            <Text accessibilityLiveRegion="polite" style={styles.searchError}>{userSearchError}</Text>
          ) : null}
          <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
            {draft.error ? <Text accessibilityRole="alert" style={styles.searchError}>{draft.error}</Text> : null}
            {draft.error && !draft.ready ? <Button onPress={draft.retryRead}>Повторить чтение</Button> : null}
            {mode === 'group' ? (
              <TextInput
                placeholder="Название группы"
                value={groupTitle}
                onChangeText={title => draft.edit({ title, members })}
                editable={!busy && draft.ready}
                style={styles.search}
                accessibilityLabel="Название группы"
                placeholderTextColor={chatTokens.textSecondary}
              />
            ) : null}
            {filtered.map((user) => {
              const label = user.full_name || user.username;
              const picked = selected.includes(user.id);
              const disabled = busy || (mode === 'direct' ? offline : !draft.ready);
              return (
                <Pressable
                  key={user.id}
                  disabled={disabled}
                  onPress={() => {
                    if (mode === 'direct') void runCreate(() => onDirect(user.id));
                    else toggle(user);
                  }}
                  style={[styles.userRow, picked && styles.userRowSelected, disabled && styles.disabled]}
                  accessibilityRole="button"
                  accessibilityLabel={
                    mode === 'direct'
                      ? `Открыть диалог с ${label}`
                      : `${picked ? 'Убрать' : 'Добавить'} ${label}`
                  }
                  accessibilityState={{
                    selected: mode === 'group' ? picked : undefined,
                    disabled,
                  }}
                >
                  <Text style={styles.userName}>
                    {label}
                  </Text>
                  {mode === 'group' && picked ? (
                    <MaterialCommunityIcons name="check" size={18} color={chatTokens.accentText} style={styles.pickedIcon} />
                  ) : null}
                  <Text style={styles.userMeta}>@{user.username}</Text>
                </Pressable>
              );
            })}
            {!filtered.length && !searchingUsers ? <Text style={styles.empty}>Пользователи не найдены</Text> : null}
          </ScrollView>
          {mode === 'group' ? (
            <Button
              mode="contained"
              disabled={busy || offline || !draft.ready || !groupTitle.trim() || selected.length === 0}
              onPress={() => {
                if (draft.ready && groupTitle.trim() && selected.length) {
                  draft.flush();
                  void runCreate(() => onGroup(groupTitle.trim(), selected, draft.clearSubmitted));
                }
              }}
              style={styles.footerBtn}
            >
              {busy ? 'Создаём группу…' : `Создать группу (${selected.length})`}
            </Button>
          ) : null}
          {busy && mode === 'direct' ? (
            <Text accessibilityLiveRegion="polite" style={styles.busy}>Создаём диалог…</Text>
          ) : null}
          <Button disabled={busy} onPress={() => closeBy('button')}>Закрыть</Button>
            </>
          )}
        </View>
    </ScreenSheet>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  card: {
    padding: 16,
    maxHeight: '88%',
  },
  title: { fontSize: 20, fontWeight: '700', color: chatTokens.textPrimary, marginBottom: 12 },
  aiHint: { color: chatTokens.textSecondary, fontSize: 14, lineHeight: 20, marginBottom: 10 },
  modeRow: { flexDirection: 'row', gap: 8, marginBottom: 10 },
  modeBtn: {
    flex: 1,
    minHeight: 44,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
    backgroundColor: chatTokens.sidebarSearchBg,
  },
  modeBtnActive: { backgroundColor: chatTokens.composerActionBg },
  modeText: { color: chatTokens.textPrimary },
  modeTextActive: { color: '#fff', fontWeight: '700' },
  search: {
    borderWidth: 1,
    borderColor: chatTokens.borderSoft,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 8,
    color: chatTokens.textPrimary,
    backgroundColor: chatTokens.composerInputBg,
  },
  list: { maxHeight: 360 },
  userRow: {
    minHeight: 48,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: chatTokens.sidebarDivider,
  },
  userRowSelected: { backgroundColor: chatTokens.sidebarRowSoftActive },
  disabled: { opacity: 0.55 },
  busy: { color: chatTokens.textSecondary, paddingVertical: 8, textAlign: 'center' },
  searchError: { color: chatTokens.dangerText, paddingVertical: 8, textAlign: 'center' },
  userName: { fontSize: 16, fontWeight: '600', color: chatTokens.textPrimary },
  pickedIcon: { position: 'absolute', right: 10, top: 4 },
  userMeta: { fontSize: 13, color: chatTokens.textSecondary, marginTop: 2 },
  empty: { color: chatTokens.textSecondary, paddingVertical: 12, textAlign: 'center' },
  footerBtn: { marginVertical: 8 },
});

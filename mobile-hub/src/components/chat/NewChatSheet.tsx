import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Button } from 'react-native-paper';
import type { ChatUserSummary } from '../../api/types';
import { useNewGroupDraft } from '../../chat/useNewGroupDraft';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ScreenSheet } from './ScreenSheet';
import { PresenceAvatar } from './PresenceAvatar';
import { type SheetCloseReason, useSheetDeviceLog } from './sheetDeviceLog';

export function NewChatSheet({
  visible,
  ownerId,
  offline = false,
  users,
  onClose,
  onDirect,
  onSearchUsers,
  onGroup,
}: {
  visible: boolean;
  ownerId: number;
  offline?: boolean;
  users: ChatUserSummary[];
  onClose: () => void;
  onDirect: (userId: number) => void | Promise<void>;
  onSearchUsers?: (query: string) => Promise<ChatUserSummary[]>;
  onGroup: (title: string, memberIds: number[], clearSubmitted: () => Promise<void>) => Promise<void>;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const [mode, setMode] = useState<'direct' | 'group'>('direct');
  const [query, setQuery] = useState('');
  const restoreGroup = useCallback(() => setMode('group'), []);
  const draft = useNewGroupDraft(visible ? ownerId : 0, restoreGroup);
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
    if (visible && !wasVisible.current && offline) setMode('group');
    wasVisible.current = visible;
    if (visible) return;
    setMode('direct');
    setQuery('');
    setBusy(false);
    setRemoteUsers(null);
    setSearchingUsers(false);
    setUserSearchError('');
  }, [visible, offline]);

  useEffect(() => {
    const normalizedQuery = query.trim();
    if (!visible || offline || !normalizedQuery || !onSearchUsers) {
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
  }, [offline, onSearchUsers, query, visible]);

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
      contentStyle={{ flexShrink: 1 }}
    >
        <View accessibilityViewIsModal style={{ flexShrink: 1 }}>
          <Text style={styles.title}>{mode === 'direct' ? 'Новый диалог' : offline ? 'Черновик группы' : 'Новая группа'}</Text>
          {offline ? <Text accessibilityLiveRegion="polite" style={styles.busy}>Без сети можно сохранить черновик группы. Для создания диалога нужна сеть.</Text> : null}
          <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
          {mode === 'group' ? <>
            {!offline ? <Pressable accessibilityRole="button" accessibilityLabel="Личный диалог" disabled={busy}
              onPress={() => setMode('direct')} style={styles.modeBtn}>
              <MaterialCommunityIcons name="arrow-left" size={22} color={chatTokens.accentText} />
              <Text style={styles.modeText}>Личный диалог</Text>
            </Pressable> : null}
            <TextInput placeholder="Название группы" value={groupTitle}
              onChangeText={title => draft.edit({ title, members })} editable={!busy && draft.ready}
              style={styles.search} accessibilityLabel="Название группы" placeholderTextColor={chatTokens.textSecondary} />
            {members.length ? <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={styles.chips}>
              {members.map(person => {
                const label = person.full_name || person.username;
                return <Pressable key={person.id} accessibilityRole="button" accessibilityLabel={`Исключить из группы: ${label}`}
                  disabled={busy || !draft.ready} style={styles.chip}
                  onPress={() => draft.edit({ title: groupTitle, members: members.filter(item => item.id !== person.id) })}>
                  <PresenceAvatar label={label} size={32} />
                  <Text numberOfLines={1} style={styles.modeText}>{label.split(' ')[0]}</Text>
                  <MaterialCommunityIcons name="close" color={chatTokens.accentText} size={17} />
                </Pressable>;
              })}
            </ScrollView> : null}
          </> : null}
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
          {mode === 'direct' ? <Pressable accessibilityRole="button" accessibilityLabel="Групповой диалог" disabled={busy}
            onPress={() => setMode('group')} style={styles.modeBtn}>
            <MaterialCommunityIcons name="account-multiple-plus-outline" size={24} color={chatTokens.accentText} />
            <Text style={styles.modeText}>Создать группу</Text>
          </Pressable> : null}
            {draft.error ? <Text accessibilityRole="alert" style={styles.searchError}>{draft.error}</Text> : null}
            {draft.error && !draft.ready ? <Button onPress={draft.retryRead}>Повторить чтение</Button> : null}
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
                  <PresenceAvatar label={label} avatarUrl={user.avatar_url} size={42} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.userName} numberOfLines={2}>{label}</Text>
                    <Text style={styles.userMeta} numberOfLines={1}>@{user.username}</Text>
                  </View>
                  {mode === 'group' ? (
                    <MaterialCommunityIcons name={picked ? 'check-circle' : 'circle-outline'} size={23} color={picked ? chatTokens.accentText : chatTokens.textSecondary} />
                  ) : null}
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
  chips: { gap: 8, paddingVertical: 6 },
  chip: { minHeight: 44, flexDirection: 'row', gap: 6, alignItems: 'center', paddingHorizontal: 8, borderRadius: 22, backgroundColor: chatTokens.sidebarRowSoftActive },
  modeBtn: {
    flexDirection: 'row',
    gap: 12,
    minHeight: 48,
    paddingVertical: 10,
    alignItems: 'center',
  },
  modeText: { color: chatTokens.accentText, fontWeight: '600', fontSize: 15 },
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
  list: { flexShrink: 1, maxHeight: 540 },
  userRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    minHeight: 62, borderRadius: 14, padding: 8,
  },
  userRowSelected: { backgroundColor: chatTokens.sidebarRowSoftActive },
  disabled: { opacity: 0.55 },
  busy: { color: chatTokens.textSecondary, paddingVertical: 8, textAlign: 'center' },
  searchError: { color: chatTokens.dangerText, paddingVertical: 8, textAlign: 'center' },
  userName: { fontSize: 16, fontWeight: '600', color: chatTokens.textPrimary },
  userMeta: { fontSize: 13, color: chatTokens.textSecondary, marginTop: 2 },
  empty: { color: chatTokens.textSecondary, paddingVertical: 12, textAlign: 'center' },
  footerBtn: { marginVertical: 8 },
});

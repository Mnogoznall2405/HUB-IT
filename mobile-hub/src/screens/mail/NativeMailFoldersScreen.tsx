import { NativeModal as Modal } from '../../components/ui/NativeModal';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { formatApiError } from '../../api/formatError';
import {
  createMailFolder,
  deleteMailFolder,
  getMailFolderTree,
  renameMailFolder,
  setMailFolderFavorite,
  type MailFolderNode,
} from '../../api/mailApi';
import { listMailboxes, type MailMailbox } from '../../api/mailMailboxesApi';
import { useAuth } from '../../auth/AuthContext';
import { buildNativeMailFolderOptions } from '../../mail/nativeMailFolders';
import { applyPendingUnreadToFolderTree } from '../../mail/nativeMailUnreadPending';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useFluentTokens } from '../../theme/fluentTokens';
import { AccountScreenScaffold, AccountSectionCard } from '../account/AccountChrome';
import { goBackOrReplace } from '../account/accountBack';

type FolderDialogState = {
  mode: 'create' | 'rename';
  targetId: string;
  parentFolderId: string;
  scope: 'mailbox' | 'archive';
  contextLabel: string;
};

const CLOSED_DIALOG: FolderDialogState = {
  mode: 'create',
  targetId: '',
  parentFolderId: '',
  scope: 'mailbox',
  contextLabel: '',
};

function first(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value || '').trim();
}

function folderId(node: MailFolderNode): string {
  return String(node.id || node.folder_id || node.key || '').trim();
}

function folderLabel(node: MailFolderNode): string {
  return String(node.label || node.display_name || node.name || '').trim() || 'Папка';
}

export function NativeMailFoldersScreen() {
  const params = useLocalSearchParams<{ mailboxId?: string | string[] }>();
  const { user, hasPermission } = useAuth();
  return <MailFoldersContent
    key={JSON.stringify([user?.id, hasPermission('mail.access'), first(params.mailboxId)])}
    initialMailboxId={first(params.mailboxId)}
  />;
}

function MailFoldersContent({ initialMailboxId }: { initialMailboxId: string }) {
  const { hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useFluentTokens(preferences.theme_mode);
  const { width, fontScale } = useWindowDimensions();
  const stacked = width / fontScale < 480;
  const createStacked = width / fontScale < 380;
  const allowed = hasPermission('mail.access');
  const accent = tokens.scheme === 'dark' ? tokens.primaryLight : tokens.primary;
  const requestRef = useRef(0);
  const resolvedMailboxes = useRef<MailMailbox[] | null>(null);
  const mutating = useRef(false);
  const mounted = useRef(false);
  const online = useRef(!offlineMode);
  online.current = !offlineMode;
  const [mailboxId, setMailboxId] = useState(initialMailboxId);
  const [mailboxes, setMailboxes] = useState<MailMailbox[]>([]);
  const [folderTree, setFolderTree] = useState<MailFolderNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyFolder, setBusyFolder] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialog, setDialog] = useState<FolderDialogState>(CLOSED_DIALOG);
  const [folderName, setFolderName] = useState('');

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestRef.current += 1;
    };
  }, []);

  const options = useMemo(() => buildNativeMailFolderOptions(folderTree), [folderTree]);
  const customRows = useMemo(() => options.flatMap((option) => {
    const node = folderTree.find((item) => folderId(item) === option.id);
    if (!node || node.well_known_key) return [];
    return [{ option, node }];
  }), [folderTree, options]);

  const load = useCallback(async () => {
    const lease = ++requestRef.current;
    if (!mounted.current) return;
    if (!online.current || offlineMode || !allowed) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    let resolvingInitialMailbox = false;
    try {
      const known = resolvedMailboxes.current;
      resolvedMailboxes.current = null;
      const treePromise = mailboxId
        ? getMailFolderTree(mailboxId).then(
          (tree) => ({ tree }),
          (cause) => ({ cause }),
        )
        : Promise.resolve<{ tree?: Awaited<ReturnType<typeof getMailFolderTree>>; cause?: unknown } | null>(null);
      const [mailboxItems, tree] = await Promise.all([
        known ? Promise.resolve(known) : listMailboxes(false),
        treePromise,
      ]);
      if (!mounted.current || !online.current || lease !== requestRef.current) return;
      const active = mailboxItems.filter((item) => item.is_active !== false);
      setMailboxes(active);
      if (!mailboxId) {
        const selected = active.find((item) => item.is_primary) || active[0];
        if (selected?.id) {
          resolvingInitialMailbox = true;
          resolvedMailboxes.current = active;
          setMailboxId(String(selected.id));
          setLoading(true);
          return;
        }
        setFolderTree([]);
        setError('Нет доступных почтовых ящиков.');
        return;
      }
      if (!active.some((item) => String(item.id) === mailboxId)) {
        setFolderTree([]);
        setError('Почтовый ящик недоступен.');
        return;
      }
      if (!tree) return;
      if ('cause' in tree) throw tree.cause;
      if (!tree.tree) return;
      setFolderTree(applyPendingUnreadToFolderTree(mailboxId, tree.tree.items));
    } catch (cause) {
      if (!mounted.current || !online.current || lease !== requestRef.current) return;
      setError(formatApiError(cause, 'Не удалось загрузить папки почты.'));
    } finally {
      if (!resolvingInitialMailbox && mounted.current && lease === requestRef.current) setLoading(false);
    }
  }, [allowed, mailboxId, offlineMode]);

  useEffect(() => {
    void load();
    return () => { requestRef.current += 1; };
  }, [load]);

  const openCreate = useCallback((scope: 'mailbox' | 'archive', parent?: { id: string; label: string }) => {
    setDialog({
      mode: 'create',
      targetId: '',
      parentFolderId: parent?.id || '',
      scope,
      contextLabel: parent?.label || (scope === 'archive' ? 'Корень архива' : 'Корень ящика'),
    });
    setFolderName('');
    setError('');
    setDialogOpen(true);
  }, []);

  const openRename = useCallback((node: MailFolderNode) => {
    const id = folderId(node);
    if (!id || node.well_known_key || node.can_rename === false) return;
    setDialog({
      mode: 'rename',
      targetId: id,
      parentFolderId: '',
      scope: node.scope === 'archive' ? 'archive' : 'mailbox',
      contextLabel: folderLabel(node),
    });
    setFolderName(folderLabel(node));
    setError('');
    setDialogOpen(true);
  }, []);

  const saveFolder = useCallback(async () => {
    const name = folderName.trim();
    if (!name || busyFolder || mutating.current || offlineMode || !mounted.current || !online.current) return;
    mutating.current = true;
    const busyId = dialog.mode === 'rename' ? dialog.targetId : 'create';
    setBusyFolder(busyId);
    setError('');
    setStatus('');
    try {
      if (dialog.mode === 'rename') {
        await renameMailFolder(dialog.targetId, mailboxId, name);
        if (!mounted.current || !online.current) return;
        setStatus('Папка переименована.');
      } else {
        await createMailFolder({
          mailboxId,
          name,
          parentFolderId: dialog.parentFolderId,
          scope: dialog.scope,
        });
        if (!mounted.current || !online.current) return;
        setStatus('Папка создана.');
      }
      setDialogOpen(false);
      setFolderName('');
      await load();
    } catch (cause) {
      if (mounted.current) setError(formatApiError(cause, 'Не удалось сохранить папку.'));
    } finally {
      mutating.current = false;
      if (mounted.current) setBusyFolder('');
    }
  }, [busyFolder, dialog, folderName, load, mailboxId, offlineMode]);

  const toggleFavorite = useCallback(async (node: MailFolderNode) => {
    const id = folderId(node);
    if (!id || busyFolder || mutating.current || offlineMode || !mounted.current || !online.current) return;
    mutating.current = true;
    setBusyFolder(id);
    setError('');
    setStatus('');
    try {
      await setMailFolderFavorite(id, !node.is_favorite, mailboxId);
      if (!mounted.current || !online.current) return;
      setStatus(node.is_favorite ? 'Папка удалена из избранного.' : 'Папка добавлена в избранное.');
      await load();
    } catch (cause) {
      if (mounted.current) setError(formatApiError(cause, 'Не удалось изменить избранные папки.'));
    } finally {
      mutating.current = false;
      if (mounted.current) setBusyFolder('');
    }
  }, [busyFolder, load, mailboxId, offlineMode]);

  const confirmDelete = useCallback((node: MailFolderNode) => {
    const id = folderId(node);
    if (!id || node.well_known_key || node.can_delete === false || busyFolder || mutating.current || offlineMode || !mounted.current || !online.current) return;
    const label = folderLabel(node);
    const confirmationLease = requestRef.current;
    Alert.alert(
      `Удалить папку «${label}»?`,
      'Папка и находящиеся в ней письма будут удалены на почтовом сервере. Это действие нельзя отменить в приложении.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Удалить',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              if (!mounted.current || !online.current || confirmationLease !== requestRef.current || mutating.current) return;
              mutating.current = true;
              setBusyFolder(id);
              setError('');
              setStatus('');
              try {
                await deleteMailFolder(id, mailboxId);
                if (!mounted.current || !online.current) return;
                setStatus('Папка удалена.');
                await load();
              } catch (cause) {
                if (mounted.current) setError(formatApiError(cause, 'Не удалось удалить папку.'));
              } finally {
                mutating.current = false;
                if (mounted.current) setBusyFolder('');
              }
            })();
          },
        },
      ],
    );
  }, [busyFolder, load, mailboxId, offlineMode]);

  if (!allowed) {
    return <AccountScreenScaffold title="Папки почты" tokens={tokens} onBack={() => goBackOrReplace('/(shell)/mail/settings')}><AccountSectionCard tokens={tokens} title="Нет доступа" description="Для почты нужно право mail.access.">{null}</AccountSectionCard></AccountScreenScaffold>;
  }

  return (
    <AccountScreenScaffold title="Папки почты" tokens={tokens} onBack={() => goBackOrReplace('/(shell)/mail/settings')} refreshing={loading} onRefresh={() => { void load(); }}>
      {mailboxes.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.mailboxRow}>
          {mailboxes.map((mailbox) => (
            <Pressable
              key={mailbox.id}
              testID={`native-mail-folders-mailbox-${mailbox.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected: mailboxId === String(mailbox.id), disabled: Boolean(busyFolder) || mutating.current || offlineMode }}
              disabled={Boolean(busyFolder) || mutating.current || offlineMode}
              onPress={() => {
                if (String(mailbox.id) === mailboxId || busyFolder || mutating.current || offlineMode) return;
                requestRef.current += 1;
                setFolderTree([]);
                setLoading(true);
                setError('');
                setStatus('');
                setDialogOpen(false);
                setFolderName('');
                setMailboxId(String(mailbox.id));
              }}
              style={[styles.mailboxChip, {
                backgroundColor: mailboxId === String(mailbox.id) ? tokens.selected : tokens.panelSolid,
                borderColor: mailboxId === String(mailbox.id) ? tokens.selectedBorder : tokens.borderSoft,
                opacity: Boolean(busyFolder) || mutating.current || offlineMode ? 0.5 : 1,
              }]}
            >
              <Text style={[styles.mailboxText, { color: mailboxId === String(mailbox.id) ? accent : tokens.textSecondary }]}>{mailbox.label || mailbox.mailbox_email || 'Ящик'}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
      {offlineMode ? <Text accessibilityRole="alert" style={[styles.warning, { color: tokens.warning }]}>Автономный режим: управление папками недоступно.</Text> : null}
      {error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
      {!offlineMode && error && !folderTree.length ? <Pressable accessibilityRole="button" accessibilityLabel="Повторить загрузку" onPress={() => { void load(); }} style={styles.retryButton}><Text style={[styles.retryText, { color: accent }]}>Повторить загрузку</Text></Pressable> : null}
      {status ? <Text accessibilityLiveRegion="polite" style={[styles.success, { color: tokens.success }]}>{status}</Text> : null}
      <View style={[styles.createActions, createStacked ? styles.createActionsStacked : null]}>
        <CreateButton testID="native-mail-folder-create" label="Новая папка" disabled={Boolean(busyFolder) || offlineMode || loading || !mailboxId || !mailboxes.some((item) => String(item.id) === mailboxId)} tokens={tokens} onPress={() => openCreate('mailbox')} />
        <CreateButton testID="native-mail-archive-folder-create" label="Новая папка в архиве" disabled={Boolean(busyFolder) || offlineMode || loading || !mailboxId || !mailboxes.some((item) => String(item.id) === mailboxId)} tokens={tokens} onPress={() => openCreate('archive')} />
      </View>
      {loading && !folderTree.length ? <View style={styles.loading}><ActivityIndicator color={tokens.primary} /></View> : null}
      {!error && !offlineMode && !loading && !customRows.length ? (
        <AccountSectionCard tokens={tokens} title="Пользовательских папок нет" description="Создайте папку в ящике или архиве.">{null}</AccountSectionCard>
      ) : (
        <View style={styles.folderRows}>
          {customRows.map(({ option, node }) => {
            const id = option.id;
            const busy = busyFolder === id;
            const disabled = Boolean(busyFolder) || offlineMode;
            return (
              <View key={id} testID={`native-mail-managed-folder-${id}`} style={[styles.folderRow, stacked ? styles.folderRowStacked : null, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
                <View style={[styles.folderHeading, stacked ? styles.folderHeadingStacked : null]}>
                  <MaterialCommunityIcons name={node.is_favorite ? 'folder-star' : 'folder-outline'} size={24} color={node.is_favorite ? accent : tokens.iconMuted} />
                  <View style={styles.folderText}>
                    <Text numberOfLines={2} style={[styles.folderTitle, { color: tokens.textPrimary }]}>{option.pathLabel}</Text>
                    <Text style={[styles.folderMeta, { color: tokens.textSecondary }]}>{option.unread} непрочитанных · {node.scope === 'archive' ? 'Архив' : 'Ящик'}</Text>
                  </View>
                </View>
                {busy ? <ActivityIndicator color={tokens.primary} /> : (
                  <View style={[styles.folderActions, stacked ? [styles.folderActionsStacked, { borderTopColor: tokens.borderSoft }] : null]}>
                    <FolderAction testID={`native-mail-folder-favorite-${id}`} icon={node.is_favorite ? 'star' : 'star-outline'} label={node.is_favorite ? 'Убрать из избранного' : 'Добавить в избранное'} folderName={option.pathLabel} disabled={disabled} tokens={tokens} onPress={() => { void toggleFavorite(node); }} />
                    <FolderAction testID={`native-mail-folder-child-${id}`} icon="folder-plus-outline" label="Создать вложенную папку" folderName={option.pathLabel} disabled={disabled} tokens={tokens} onPress={() => openCreate(node.scope === 'archive' ? 'archive' : 'mailbox', { id, label: option.pathLabel })} />
                    {node.can_rename !== false ? <FolderAction testID={`native-mail-folder-rename-${id}`} icon="pencil-outline" label="Переименовать папку" folderName={option.pathLabel} disabled={disabled} tokens={tokens} onPress={() => openRename(node)} /> : null}
                    {node.can_delete !== false ? <FolderAction testID={`native-mail-folder-delete-${id}`} icon="trash-can-outline" label="Удалить папку" folderName={option.pathLabel} danger disabled={disabled} tokens={tokens} onPress={() => confirmDelete(node)} /> : null}
                  </View>
                )}
              </View>
            );
          })}
        </View>
      )}
      <Modal visible={dialogOpen} transparent animationType="fade" onRequestClose={() => { if (!busyFolder) setDialogOpen(false); }}>
        <View style={styles.dialogBackdrop}>
          <Pressable style={StyleSheet.absoluteFill} accessibilityRole="button" accessibilityLabel="Закрыть редактор папки" onPress={() => { if (!busyFolder) setDialogOpen(false); }} />
          <View testID="native-mail-folder-dialog" style={[styles.dialogCard, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
            <ScrollView keyboardShouldPersistTaps="handled">
              <Text style={[styles.dialogTitle, { color: tokens.textPrimary }]}>{dialog.mode === 'rename' ? 'Переименовать папку' : 'Новая папка'}</Text>
              <Text style={[styles.dialogContext, { color: tokens.textSecondary }]}>{dialog.mode === 'rename' ? dialog.contextLabel : `Расположение: ${dialog.contextLabel}`}</Text>
              {error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
              <TextInput
                testID="native-mail-folder-name"
                value={folderName}
                onChangeText={setFolderName}
                editable={!busyFolder}
                maxLength={255}
                autoFocus
                selectTextOnFocus={dialog.mode === 'rename'}
                placeholder="Название папки"
                placeholderTextColor={tokens.textTertiary}
                accessibilityLabel="Название папки"
                returnKeyType="done"
                onSubmitEditing={() => { void saveFolder(); }}
                style={[styles.dialogInput, { color: tokens.textPrimary, borderColor: tokens.borderSoft, backgroundColor: tokens.panelInset }]}
              />
              <View style={styles.dialogActions}>
                <Pressable accessibilityRole="button" disabled={Boolean(busyFolder)} onPress={() => setDialogOpen(false)} style={styles.dialogButton}>
                  <Text style={[styles.dialogButtonText, { color: tokens.textSecondary }]}>Отмена</Text>
                </Pressable>
                <Pressable
                  testID="native-mail-folder-save"
                  accessibilityRole="button"
                  accessibilityLabel="Сохранить папку"
                  accessibilityState={{ disabled: !folderName.trim() || Boolean(busyFolder) || offlineMode, busy: Boolean(busyFolder) }}
                  disabled={!folderName.trim() || Boolean(busyFolder) || offlineMode}
                  onPress={() => { void saveFolder(); }}
                  style={[styles.dialogButton, styles.dialogPrimary, { backgroundColor: tokens.primary, opacity: !folderName.trim() || busyFolder || offlineMode ? 0.5 : 1 }]}
                >
                  {busyFolder ? <ActivityIndicator color="#fff" /> : <Text style={[styles.dialogButtonText, { color: '#fff' }]}>Сохранить</Text>}
                </Pressable>
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </AccountScreenScaffold>
  );
}

function CreateButton({ testID, label, disabled, tokens, onPress }: { testID: string; label: string; disabled: boolean; tokens: ReturnType<typeof useFluentTokens>; onPress: () => void }) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[styles.createButton, { backgroundColor: tokens.primary, opacity: disabled ? 0.5 : 1 }]}><MaterialCommunityIcons name="folder-plus-outline" size={20} color="#fff" /><Text style={styles.createButtonText}>{label}</Text></Pressable>;
}

function FolderAction({ testID, icon, label, folderName, danger, disabled, tokens, onPress }: { testID: string; icon: React.ComponentProps<typeof MaterialCommunityIcons>['name']; label: string; folderName: string; danger?: boolean; disabled: boolean; tokens: ReturnType<typeof useFluentTokens>; onPress: () => void }) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={`${label}: ${folderName}`} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[styles.folderAction, { opacity: disabled ? 0.45 : 1 }]}><MaterialCommunityIcons name={icon} size={20} color={danger ? tokens.error : tokens.iconMuted} /></Pressable>;
}

const styles = StyleSheet.create({
  mailboxRow: { gap: 8, paddingBottom: 10 },
  mailboxChip: { minHeight: 44, borderWidth: 1, borderRadius: 22, paddingHorizontal: 13, alignItems: 'center', justifyContent: 'center' },
  mailboxText: { fontSize: 12, fontWeight: '800' },
  warning: { marginBottom: 8, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  error: { marginBottom: 8, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  success: { marginBottom: 8, fontSize: 12, lineHeight: 17, fontWeight: '800' },
  retryButton: { minHeight: 44, alignSelf: 'flex-start', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
  retryText: { fontSize: 13, lineHeight: 18, fontWeight: '800' },
  createActions: { flexDirection: 'row', gap: 8, marginBottom: 10 },
  createActionsStacked: { flexDirection: 'column' },
  createButton: { flexGrow: 1, flexBasis: 'auto', minHeight: 48, borderRadius: 13, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, paddingHorizontal: 8 },
  createButtonText: { flexShrink: 1, color: '#fff', fontSize: 12, fontWeight: '900' },
  loading: { minHeight: 200, alignItems: 'center', justifyContent: 'center' },
  folderRows: { gap: 8 },
  folderRow: { minHeight: 70, borderWidth: 1, borderRadius: 14, paddingLeft: 12, paddingRight: 4, flexDirection: 'row', alignItems: 'center', gap: 10 },
  folderRowStacked: { flexDirection: 'column', alignItems: 'stretch', paddingHorizontal: 12, paddingVertical: 8, gap: 0 },
  folderHeading: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 10 },
  folderHeadingStacked: { flex: 0, alignSelf: 'stretch' },
  folderText: { flex: 1, minWidth: 0, paddingVertical: 10 },
  folderTitle: { fontSize: 13, lineHeight: 18, fontWeight: '900' },
  folderMeta: { marginTop: 3, fontSize: 11, lineHeight: 15 },
  folderActions: { flexDirection: 'row', alignItems: 'center' },
  folderActionsStacked: { alignSelf: 'stretch', justifyContent: 'space-around', borderTopWidth: StyleSheet.hairlineWidth },
  folderAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  dialogBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  dialogCard: { width: '100%', maxWidth: 440, maxHeight: '94%', borderWidth: 1, borderRadius: 18, padding: 16 },
  dialogTitle: { fontSize: 19, lineHeight: 25, fontWeight: '900' },
  dialogContext: { marginTop: 4, fontSize: 12, lineHeight: 17 },
  dialogInput: { minHeight: 50, marginTop: 14, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, fontSize: 15 },
  dialogActions: { marginTop: 14, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 },
  dialogButton: { minWidth: 100, minHeight: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14 },
  dialogPrimary: { minWidth: 120 },
  dialogButtonText: { fontSize: 13, fontWeight: '900' },
});

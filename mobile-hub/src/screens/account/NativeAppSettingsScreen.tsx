import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { router } from 'expo-router';
import { ActivityIndicator, Alert, Platform, StyleSheet, Text, View } from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { NATIVE_CHAT_ENABLED } from '../../chat/nativeChatFeature';
import { IconBlock } from '../../components/ui/WorkspaceVisuals';
import type { DiagnosticSummary } from '../../diagnostics/diagnosticSummary';
import { useNativeCommands } from '../../native/useNativeCommands';
import type { OfflinePreparationProgressEvent } from '../../offline/nativeOfflinePreparation';
import { usePreferences } from '../../preferences/PreferencesContext';
import { heading, ink, useWorkspaceTokens } from '../../theme/workspaceTokens';
import { hasPendingMobileUpdate } from '../../updates/useMobileUpdater';
import { accountNavTone } from '../../account/accountNavigation';
import {
  AccountNavGroup,
  AccountNavRow,
  AccountPrimaryButton,
  AccountScreenScaffold,
  AccountSubpage,
  AccountSecondaryButton,
  AccountSectionCard,
  AccountStatusText,
} from './AccountChrome';
import { goBackOrReplace } from './accountBack';
import { OfflineCenter } from './OfflineCenter';
import { OfflineQueueCard } from './OfflineQueueCard';
import {
  PREPARATION_SCOPES,
  formatBytes,
  type ModuleKey,
  type OfflinePreparationDisplayState,
} from './offlineCenterModel';

type CommandState = Record<string, unknown>;
type StateGroup = 'update' | 'offline' | 'diagnostics' | 'network';
const STATE_LABELS: Record<StateGroup, string> = {
  update: 'Обновления', offline: 'Офлайн-данные', diagnostics: 'Диагностика', network: 'Сеть',
};
export const SETTINGS_STATE_TIMEOUT_MS = 15_000;

const SECTION_TO_GROUP: Record<string, StateGroup> = {
  updates: 'update',
  offline: 'offline',
  diagnostics: 'diagnostics',
};

type AppSettingsProps = { initialSection?: 'offline' | 'network' };

export function NativeAppSettingsScreen({ initialSection }: AppSettingsProps = {}) {
  const { user } = useAuth();
  return <AppSettingsContent key={user?.id} initialSection={initialSection} />;
}

function AppSettingsContent({ initialSection }: AppSettingsProps) {
  const { user, hasPermission, offlineMode, connectivityOffline, sessionNetworkRestricted, checkServerNow } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const { execute, updater } = useNativeCommands();
  const { width: screenWidth, fontScale: screenFontScale } = useWindowLayout();
  const compactTitles = screenWidth / Math.max(screenFontScale, 1) < 260;
  const [activeSection, setActiveSection] = useState<'updates' | 'offline' | 'diagnostics' | 'network' | null>(initialSection ?? null);
  const [updateState, setUpdateState] = useState<CommandState | null>(null);
  const [offlineState, setOfflineState] = useState<CommandState | null>(null);
  const [diagnosticsState, setDiagnosticsState] = useState<CommandState | null>(null);
  const [offlinePreparation, setOfflinePreparation] = useState<OfflinePreparationDisplayState | null>(null);
  const [busyCommands, setBusyCommands] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<Partial<Record<StateGroup, { error: string; message: string }>>>({});
  const [stateErrors, setStateErrors] = useState<Partial<Record<StateGroup, string>>>({});
  const [loadingStates, setLoadingStates] = useState<Partial<Record<StateGroup, boolean>>>({});
  const stateRequests = useRef(new Map<string, symbol>());
  const commands = useRef(new Map<string, symbol>());
  const mounted = useRef(true);

  const setStatusFor = useCallback((group: StateGroup, value: { error: string; message: string }) => {
    setStatuses((current) => ({ ...current, [group]: value }));
  }, []);

  const applyState = useCallback((group: string, result: CommandState) => {
    if (group === 'update') setUpdateState(current => ({ ...(current || {}), ...result }));
    if (group === 'offline') setOfflineState(result);
    if (group === 'diagnostics') setDiagnosticsState(result);
  }, []);

  const loadState = useCallback(async (group: StateGroup) => {
    const lease = Symbol(group);
    stateRequests.current.set(group, lease);
    const current = () => mounted.current && stateRequests.current.get(group) === lease;
    setLoadingStates(value => ({ ...value, [group]: true }));
    setStateErrors(value => ({ ...value, [group]: '' }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        execute(`${group}.getState`),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Проверка заняла слишком много времени. Действия доступны, состояние можно проверить повторно.')), SETTINGS_STATE_TIMEOUT_MS);
        }),
      ]);
      if (current()) applyState(group, result as CommandState);
    } catch (error) {
      if (current()) setStateErrors(value => ({ ...value, [group]: formatApiError(error, 'Не удалось получить состояние.') }));
    } finally {
      if (timer) clearTimeout(timer);
      if (current()) setLoadingStates(value => ({ ...value, [group]: false }));
    }
  }, [applyState, execute]);

  const setCommandBusy = useCallback((command: string, active: boolean) => {
    setBusyCommands((current) => {
      if (active) return current.includes(command) ? current : [...current, command];
      return current.filter((item) => item !== command);
    });
  }, []);

  const run = useCallback(async (
    command: Parameters<typeof execute>[0],
    payload: Record<string, unknown> = {},
    executionOptions: Parameters<typeof execute>[2] = {},
  ) => {
    if (commands.current.has(command) || (command.startsWith('offline.')
      && [...commands.current.keys()].some(key => key.startsWith('offline.')))) return null;
    const lease = Symbol(command);
    commands.current.set(command, lease);
    const group = command.split('.')[0] as StateGroup;
    stateRequests.current.set(group, lease);
    const current = () => mounted.current && stateRequests.current.get(group) === lease;
    setLoadingStates(value => ({ ...value, [group]: false }));
    setStateErrors(value => ({ ...value, [group]: '' }));
    setCommandBusy(command, true);
    setStatusFor(group, { error: '', message: '' });
    const progress = executionOptions?.onOfflinePreparationProgress as
      | ((event: OfflinePreparationProgressEvent) => void) | undefined;
    const guardedOptions = progress
      ? { ...executionOptions, onOfflinePreparationProgress: (event: OfflinePreparationProgressEvent) => { if (current()) progress(event); } }
      : executionOptions;
    try {
      const result = await execute(command, payload, guardedOptions) as CommandState;
      if (!current()) return null;
      applyState(group, result);
      // A completed update command may only have queued the actual transfer.
      if (group === 'update') return result;
      if (result && typeof result === 'object' && (result as { status?: unknown }).status === 'error') {
        setStatusFor(group, { error: String((result as { message?: unknown }).message || 'Действие завершилось с ошибкой.'), message: '' });
      } else if (command === 'offline.retryQueues') {
        const left = Number(result.pendingReplies) + Number(result.pendingCommands);
        setStatusFor(group, { error: '', message: left > 0 ? `В очереди ответов и отметок осталось: ${left}.`
          : 'Проверка ответов и отметок завершена.' });
      } else if (command !== 'offline.prepareNative' && !command.startsWith('system.')) {
        setStatusFor(group, { error: '', message: 'Готово.' });
      }
      return result;
    } catch (error) {
      if (current()) setStatusFor(group, { error: formatApiError(error, 'Не удалось выполнить действие.'), message: '' });
      return null;
    } finally {
      if (commands.current.get(command) === lease) {
        commands.current.delete(command);
        if (stateRequests.current.get(group) === lease) stateRequests.current.delete(group);
        if (mounted.current) setCommandBusy(command, false);
      }
    }
  }, [applyState, execute, setCommandBusy, setStatusFor]);

  // Manual network check: read local connectivity and probe the server in
  // parallel. Online/offline ownership stays in useAuth; here we only surface
  // the honest probe result and never claim success from a cached snapshot.
  const checkNetworkNow = useCallback(async () => {
    if (commands.current.has('network.getState')) return;
    const lease = Symbol('network.getState');
    commands.current.set('network.getState', lease);
    stateRequests.current.set('network', lease);
    const current = () => mounted.current && stateRequests.current.get('network') === lease;
    setCommandBusy('network.getState', true);
    setLoadingStates(value => ({ ...value, network: false }));
    setStateErrors(value => ({ ...value, network: '' }));
    setStatusFor('network', { error: '', message: '' });
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const [, reachable] = await Promise.race([
        Promise.all([execute('network.getState'), Promise.resolve(checkServerNow()).catch(() => false)]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Сервер не ответил вовремя. Повторите проверку.')), SETTINGS_STATE_TIMEOUT_MS);
        }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
      if (!current()) return;
      setStatusFor('network', reachable
        ? { error: '', message: 'Связь с HUB-IT есть.' }
        : { error: 'Сервер пока недоступен.', message: '' });
    } catch (error) {
      if (current()) setStatusFor('network', { error: formatApiError(error, 'Не удалось проверить сеть.'), message: '' });
    } finally {
      if (commands.current.get('network.getState') === lease) {
        commands.current.delete('network.getState');
        if (mounted.current) setCommandBusy('network.getState', false);
      }
    }
  }, [checkServerNow, execute, setCommandBusy, setStatusFor]);

  useEffect(() => {
    mounted.current = true;
    setBusyCommands([]);
    for (const group of Object.keys(STATE_LABELS) as StateGroup[]) {
      if (group === 'update' && Platform.OS !== 'android') continue;
      // Direct offline entry must not pull unrelated diagnostics/update reads.
      if (initialSection && (group === 'update' || group === 'diagnostics')) continue;
      void loadState(group);
    }
    return () => { mounted.current = false; stateRequests.current.clear(); commands.current.clear(); };
  }, [initialSection, loadState, user?.id]);

  useEffect(() => {
    if (!activeSection || activeSection === 'offline') return;
    const group = SECTION_TO_GROUP[activeSection];
    if (!group) return;
    const hasState = group === 'update' ? updateState : diagnosticsState;
    if (!hasState && !loadingStates[group]) void loadState(group);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSection]);

  useEffect(() => {
    if (updater?.state) setUpdateState(updater.state as unknown as CommandState);
  }, [updater?.state]);

  useEffect(() => {
    setStatusFor('network', { error: '', message: '' });
  }, [offlineMode, connectivityOffline, sessionNetworkRestricted, setStatusFor]);

  const updateStatus = String(updateState?.status || 'idle');
  const updateAvailable = Boolean(updater?.state && hasPendingMobileUpdate(updater.state))
    && !updateState?.checkFailed && !updateState?.canOpenInstallerSettings
    && ['available', 'paused', 'ready', 'error'].includes(updateStatus);
  const updateBusy = ['checking', 'downloading', 'verifying', 'installing'].includes(updateStatus);
  const feed = updateState?.feed as { version?: string; sizeBytes?: number; changelog?: string[] } | undefined;
  const updateActionLabel = updateStatus === 'paused' ? 'Продолжить'
    : updateStatus === 'ready' ? 'Установить'
    : updateStatus === 'error' ? 'Повторить загрузку' : `Скачать ${feed?.version || ''}`;
  const updateTitle = updateStatus === 'checking' ? 'Ищем обновления…'
    : updateStatus === 'downloading' ? (updateState?.backgroundState === 'queued' ? 'Ожидание загрузки' : 'Загрузка обновления')
    : updateStatus === 'verifying' ? 'Проверка APK'
    : updateStatus === 'installing' ? 'Установка обновления'
    : updateStatus === 'paused' ? 'Загрузка приостановлена'
    : updateStatus === 'ready' ? 'Можно установить'
    : updateStatus === 'error' ? 'Ошибка обновления'
    : updateStatus === 'current' ? 'Обновлений нет' : 'HUB-IT для Android';
  const updatePercent = Math.min(100, Math.max(0, Math.floor(Number(updateState?.progress || 0) * 100)));
  const releaseHealth = diagnosticsState?.releaseHealth as {
    queueDepth?: { total?: number };
  } | undefined;
  const diagnosticSections = Array.isArray(
    (diagnosticsState?.summary as Partial<DiagnosticSummary> | undefined)?.sections,
  )
    ? (diagnosticsState?.summary as DiagnosticSummary).sections
    : [];
  const canPrepareFeed = hasPermission('announcements.read');
  const canPrepareDashboard = hasPermission('dashboard.read');
  const canPrepareTasks = hasPermission('tasks.read');
  const canPrepareChat = hasPermission('chat.read');
  const canPrepareMail = hasPermission('mail.access');
  const canPrepareDocflow = hasPermission('docflow.read');
  const canPrepareAddressBook = hasPermission('address_book.read');
  const canPrepareDatabase = hasPermission('database.read');
  const canPrepareMyFiles = hasPermission('my_files.read');
  const canPrepareCompanyStructure = hasPermission('company_structure.read');
  const canPrepareNotifications = canPrepareDashboard || canPrepareTasks || canPrepareChat || canPrepareMail;
  const canPrepareAnything = canPrepareFeed || canPrepareDashboard || canPrepareTasks || canPrepareChat || canPrepareMail || canPrepareDocflow || canPrepareAddressBook || canPrepareDatabase || canPrepareMyFiles || canPrepareCompanyStructure;
  const allowedModules: Record<ModuleKey, boolean> = {
    dashboard: canPrepareDashboard,
    feed: canPrepareFeed,
    tasks: canPrepareTasks,
    chat: NATIVE_CHAT_ENABLED && canPrepareChat,
    notifications: canPrepareNotifications,
    mail: canPrepareMail,
    docflow: canPrepareDocflow,
    addressBook: canPrepareAddressBook,
    database: canPrepareDatabase,
    myFiles: canPrepareMyFiles,
    companyStructure: canPrepareCompanyStructure,
  };
  const commandBusy = (command: string) => busyCommands.includes(command);
  const offlineBusy = busyCommands.some(command => command.startsWith('offline.'));
  const stateStatus = (group: StateGroup) => <>
    {loadingStates[group] ? <Text style={{ color: tokens.textSecondary }}>Проверяется состояние: {STATE_LABELS[group]}. Действия доступны.</Text> : null}
    {stateErrors[group] ? <>
      <Text accessibilityRole="alert" style={{ color: tokens.error }}>{STATE_LABELS[group]}: {stateErrors[group]}</Text>
      <AccountSecondaryButton tokens={tokens} label={`Повторить проверку: ${STATE_LABELS[group]}`} onPress={() => { void loadState(group); }} />
    </> : null}
  </>;
  const retryableModules = offlinePreparation?.items.filter((item) => item.status === 'failed' || item.complete === false) || [];
  const offlinePreparationPercent = offlinePreparation?.totalModules
    ? Math.round(((offlinePreparation.items.filter((item) => item.status === 'completed' && item.complete !== false).length) / offlinePreparation.totalModules) * 100)
    : 0;

  const handleOfflinePreparationProgress = useCallback((event: OfflinePreparationProgressEvent) => {
    setOfflinePreparation((current) => {
      const items = current?.items ? [...current.items] : [];
      const existingIndex = items.findIndex((item) => item.key === event.key);
      if (existingIndex >= 0) items[existingIndex] = event;
      else items.push(event);
      return {
        completedModules: items.filter((item) => item.status !== 'loading').length,
        totalModules: Math.max(current?.totalModules || 0, event.totalModules),
        items,
      };
    });
  }, []);

  const prepareOffline = useCallback(async (retryOnly = false) => {
    if (offlineMode || [...commands.current.keys()].some((key) => key.startsWith('offline.')) || !canPrepareAnything) return;
    const retryKeys = new Set(offlinePreparation?.items
      .filter((item) => item.status === 'failed' || item.complete === false).map((item) => item.key));
    const requested = (key: ModuleKey, allowed: boolean) => allowed && (!retryOnly || retryKeys.has(key));
    if (retryOnly && !retryKeys.size) return;
    setOfflinePreparation((current) => retryOnly && current ? {
      ...current,
      completedModules: current.items.filter((item) => !retryKeys.has(item.key) && item.status !== 'loading').length,
      items: current.items.map((item) => retryKeys.has(item.key) ? { ...item, status: 'loading', complete: undefined } : item),
    } : { completedModules: 0, totalModules: 0, items: [] });
    const problemKeys = new Set<string>();
    const trackProgress = (event: OfflinePreparationProgressEvent) => {
      if (event.status === 'failed' || event.complete === false) problemKeys.add(event.key);
      else if (event.status === 'completed') problemKeys.delete(event.key);
      handleOfflinePreparationProgress(event);
    };
    const result = await run('offline.prepareNative', {
      dashboard: requested('dashboard', canPrepareDashboard),
      feed: requested('feed', canPrepareFeed),
      tasks: requested('tasks', canPrepareTasks),
      chat: requested('chat', NATIVE_CHAT_ENABLED && canPrepareChat),
      notifications: requested('notifications', canPrepareNotifications),
      mail: requested('mail', canPrepareMail),
      docflow: requested('docflow', canPrepareDocflow),
      addressBook: requested('addressBook', canPrepareAddressBook),
      database: requested('database', canPrepareDatabase),
      myFiles: requested('myFiles', canPrepareMyFiles),
      companyStructure: requested('companyStructure', canPrepareCompanyStructure),
      tasksManageAll: String(user?.role || '').trim().toLowerCase() === 'admin' || hasPermission('tasks.manage_all'),
    }, {
      onOfflinePreparationProgress: trackProgress,
    });
    if (!result) {
      setOfflinePreparation((current) => current ? {
        ...current,
        items: current.items.map((item) => item.status === 'loading'
          ? { ...item, status: 'failed' as const, complete: false, errorMessage: 'Подготовка прервалась. Сохранённые копии не затронуты, повторите позже.' }
          : item),
      } : current);
      return;
    }
    const missingScopes = new Set(Array.isArray(result.snapshotMissingScopes) ? result.snapshotMissingScopes.map(String) : []);
    if (result.snapshotReady === false && missingScopes.size) {
      setOfflinePreparation((current) => current ? {
        ...current,
        items: current.items.map((item) => item.status === 'completed' && PREPARATION_SCOPES[item.key].some((scope) => missingScopes.has(scope))
          ? { ...item, status: 'failed', complete: false, errorMessage: 'Копия не прошла итоговую проверку. Повторите подготовку.' }
          : item),
      } : current);
    }
    const failed = Array.isArray(result.failedModules) ? result.failedModules.map(String) : [];
    const missingCount = Array.isArray(result.snapshotMissingScopes) ? result.snapshotMissingScopes.length : 0;
    const hasProblems = result.snapshotReady === false || failed.length > 0 || missingCount > 0 || problemKeys.size > 0;
    setStatusFor('offline', hasProblems
      ? { error: 'Часть разделов не готова. Проверьте список ниже.', message: '' }
      : { error: '', message: 'Списки обновлены.' });
  }, [canPrepareAddressBook, canPrepareAnything, canPrepareChat, canPrepareCompanyStructure, canPrepareDashboard, canPrepareFeed, canPrepareDatabase, canPrepareDocflow, canPrepareMail, canPrepareMyFiles, canPrepareNotifications, canPrepareTasks, handleOfflinePreparationProgress, hasPermission, offlineMode, offlinePreparation, run, setStatusFor, user?.role]);

  const confirmClearFileCache = useCallback(() => {
    if (offlineBusy || commands.current.has('offline.clearFileCache')) return;
    Alert.alert(
      'Очистить кэш файлов?',
      'Без сети скачанные файлы могут стать недоступны. Чтобы открыть их снова, понадобится интернет.',
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Очистить', style: 'destructive', onPress: () => { if (mounted.current) void run('offline.clearFileCache'); } },
      ],
    );
  }, [offlineBusy, run]);

  const offlineFeedback = statuses.offline || { error: '', message: '' };
  const networkFeedback = statuses.network || { error: '', message: '' };
  const checking = commandBusy('network.getState');
  const connection: { icon: ComponentProps<typeof IconBlock>['icon']; title: string; body: string; color: string } = checking
    ? { icon: 'sync', title: 'Проверяем связь…', body: 'Ждём ответа HUB-IT.', color: ink.blue }
    : sessionNetworkRestricted
      ? { icon: 'shield-lock-outline', title: 'Доступ из этой сети запрещён', body: 'Подключитесь к разрешённой сети. Сохранённый вход не удалён.', color: ink.orange }
      : connectivityOffline
        ? { icon: 'wifi-off', title: 'Нет сети', body: 'Сохранённые данные доступны для чтения. Повторим проверку, когда сеть вернётся.', color: ink.blue }
        : networkFeedback.error
          ? { icon: 'cloud-alert-outline', title: 'Не удалось подтвердить связь', body: networkFeedback.error, color: ink.orange }
          : offlineMode
            ? { icon: 'cloud-off-outline', title: 'Офлайн-режим', body: 'Пока доступны только сохранённые данные.', color: ink.slate }
            : { icon: 'cloud-check-outline', title: networkFeedback.message ? 'Связь подтверждена' : 'На связи с HUB-IT', body: 'Можно работать с данными сервера.', color: ink.mint };
  const offlineSubtitle = offlineMode ? 'Что можно открыть без сети' : 'Подготовка к работе без сети';
  const closeSection = (section: string) => {
    if (initialSection === 'network' && section === 'offline') {
      setActiveSection('network');
      return;
    }
    if (section === initialSection) {
      goBackOrReplace('/(shell)/menu/settings');
      return;
    }
    setActiveSection(null);
  };

  return (
    <AccountScreenScaffold
      title="Приложение"
      tokens={tokens}
      onBack={() => goBackOrReplace('/(shell)/menu/settings')}
    >
      <AccountNavGroup title="Приложение" tokens={tokens}>
        <AccountNavRow
          tokens={tokens}
          icon="cloud-download-outline"
          iconColor={tokens.accentText}
          iconBackground={tokens.accentSoft}
          label="Офлайн-данные"
          subtitle={offlineSubtitle}
          testID="native-settings-app-offline"
          onPress={() => setActiveSection('offline')}
        />
        <AccountNavRow tokens={tokens} icon="access-point" label="Подключение" subtitle={connection.title}
          testID="native-settings-app-network" onPress={() => setActiveSection('network')} />
        {Platform.OS === 'android' ? (
          <AccountNavRow
            tokens={tokens}
            icon="cellphone-arrow-down"
            iconColor={accountNavTone('app').foreground}
            iconBackground={accountNavTone('app').background}
            label="Обновления APK"
            subtitle={`Версия ${updateState?.currentVersion || '—'} · ${updateState?.message || 'Проверка обновлений'}`}
            testID="native-settings-app-updates"
            onPress={() => setActiveSection('updates')}
          />
        ) : null}
        <AccountNavRow
          tokens={tokens}
          icon="stethoscope"
          iconColor={accountNavTone('about').foreground}
          iconBackground={accountNavTone('about').background}
          label="Диагностика"
          subtitle="Отчёт о работе приложения"
          testID="native-settings-app-diagnostics"
          onPress={() => setActiveSection('diagnostics')}
        />
      </AccountNavGroup>
      <AccountSubpage visible={activeSection === 'updates'} title="Обновления APK" tokens={tokens} onClose={() => closeSection('updates')}>
        {stateStatus('update')}
        <AccountStatusText tokens={tokens} error={statuses.update?.error || ''} message="" />
        <AccountSectionCard
          tokens={tokens}
          title={updateTitle}
          icon={updateStatus === 'current' || updateStatus === 'ready' ? 'check-circle-outline' : 'cellphone-arrow-down'}
          description={`Установлена версия ${String(updateState?.currentVersion || '—')} (${String(updateState?.currentBuild || '—')})`}
        >
          {feed?.version && !updateState?.checkFailed && !['checking', 'current'].includes(updateStatus) ? (
            <Text style={{ color: tokens.textPrimary, marginBottom: 8, fontWeight: '600' }}>
              {`HUB-IT ${feed.version} · ${formatBytes(feed.sizeBytes)}`}
            </Text>
          ) : null}
          {updateStatus !== 'checking' ? (
            <Text accessibilityLiveRegion="polite" style={{ color: updateStatus === 'error' ? tokens.error : tokens.textSecondary, marginBottom: 12 }}>
              {String(updateState?.message || 'Нажмите «Проверить обновление».')}
            </Text>
          ) : null}
          {['downloading', 'paused', 'verifying'].includes(updateStatus) ? (
            <View
              testID="native-app-update-progress"
              accessible
              accessibilityRole="progressbar"
              accessibilityLabel={updateStatus === 'verifying' ? 'Проверка APK' : 'Загрузка обновления'}
              accessibilityValue={{ min: 0, max: 100, now: updatePercent }}
              style={styles.updateProgress}
            >
              <View style={[styles.updateTrack, { backgroundColor: tokens.actionBg }]}>
                <View style={[styles.updateValue, { backgroundColor: tokens.primary, width: `${updatePercent}%` }]} />
              </View>
              <Text style={{ color: tokens.textSecondary, fontSize: 13, textAlign: 'right', fontVariant: ['tabular-nums'] }}>
                {updatePercent}% · {formatBytes(updateState?.bytesWritten)} из {formatBytes(updateState?.totalBytes)}
              </Text>
            </View>
          ) : null}
          {['checking', 'installing'].includes(updateStatus) ? <ActivityIndicator color={tokens.primary} accessibilityLabel={updateTitle} /> : null}
          {updateStatus === 'available' && feed?.changelog?.length ? (
            <View style={{ gap: 6, marginBottom: 16 }}>
              <Text style={{ color: tokens.textPrimary, fontWeight: '600' }}>Что нового</Text>
              {feed.changelog.map((item, index) => <Text key={index} style={{ color: tokens.textSecondary }}>• {item}</Text>)}
            </View>
          ) : null}
          {!updateBusy ? (
            <View style={styles.actions}>
              {updateAvailable ? (
                <AccountPrimaryButton
                  tokens={tokens}
                  loading={commandBusy('update.install')}
                  label={updateActionLabel}
                  onPress={() => { void run('update.install'); }}
                />
              ) : null}
              {updateState?.canOpenInstallerSettings ? (
                <AccountSecondaryButton
                  tokens={tokens}
                  loading={commandBusy('update.openInstallerSettings')}
                  label="Разрешить установку APK"
                  onPress={() => { void run('update.openInstallerSettings'); }}
                />
              ) : null}
              <AccountSecondaryButton
                tokens={tokens}
                testID="native-app-check-update"
                loading={commandBusy('update.check')}
                label="Проверить обновление"
                onPress={() => { void run('update.check'); }}
              />
            </View>
          ) : null}
        </AccountSectionCard>
      </AccountSubpage>
      <AccountSubpage visible={activeSection === 'network'} title="Подключение" tokens={tokens} onClose={() => closeSection('network')}>
        <View style={{ alignItems: 'center', gap: 12, paddingVertical: 24 }}>
          <IconBlock icon={connection.icon} size={78} color={connection.color} />
          <View accessible accessibilityLiveRegion="polite" style={{ gap: 8 }}>
            <Text style={[heading, { fontSize: 23, textAlign: 'center', color: tokens.textPrimary }]}>{connection.title}</Text>
            <Text style={{ fontSize: 15, lineHeight: 22, textAlign: 'center', color: tokens.textSecondary }}>{connection.body}</Text>
          </View>
        </View>
        <AccountPrimaryButton tokens={tokens} label="Проверить снова" loading={checking}
          onPress={() => { void checkNetworkNow(); }} />
        <AccountSecondaryButton tokens={tokens} label="Сохранённые разделы" onPress={() => setActiveSection('offline')} />
      </AccountSubpage>
      <AccountSubpage visible={activeSection === 'offline'} title={compactTitles ? 'Офлайн' : 'Офлайн-данные'} tokens={tokens} onClose={() => closeSection('offline')}>
        <OfflineCenter
          tokens={tokens}
          offline={offlineMode}
          state={offlineState}
          preparation={offlinePreparation}
          percent={offlinePreparationPercent}
          allowed={allowedModules}
          canPrepare={canPrepareAnything}
          preparing={commandBusy('offline.prepareNative')}
          busy={offlineBusy}
          checking={commandBusy('network.getState')}
          readLoading={Boolean(loadingStates.offline)}
          readError={stateErrors.offline || ''}
          probeFailed={Boolean(networkFeedback.error)}
          statusSlot={<>
            {stateStatus('offline')}{stateStatus('network')}
            <AccountStatusText tokens={tokens} error={offlineFeedback.error} message={offlineFeedback.message} />
            <AccountStatusText tokens={tokens} error={networkFeedback.error} message={networkFeedback.message} />
          </>}
          showRetryIncomplete={retryableModules.length > 0}
          onPrepare={() => { void prepareOffline(); }}
          onRetryIncomplete={() => { void prepareOffline(true); }}
          onCheck={() => { void checkNetworkNow(); }}
        >
          <OfflineQueueCard
            userId={Number(user?.id || 0)}
            tokens={tokens}
            offline={offlineMode}
            canReadChat={NATIVE_CHAT_ENABLED && canPrepareChat}
            busy={offlineBusy}
            retrying={commandBusy('offline.retryQueues')}
            fileCacheBytes={typeof offlineState?.fileCacheBytes === 'number' ? offlineState.fileCacheBytes : null}
            batteryBusy={commandBusy('system.openBackgroundSettings')}
            clearing={commandBusy('offline.clearFileCache')}
            onRetry={() => { if (!offlineMode) void run('offline.retryQueues'); }}
            onOpenChat={() => { setActiveSection(null); router.push('/(shell)/chat/outbox'); }}
            onBattery={() => { void run('system.openBackgroundSettings'); }}
            onClear={confirmClearFileCache}
          />
        </OfflineCenter>
      </AccountSubpage>
      <AccountSubpage visible={activeSection === 'diagnostics'} title="Диагностика" tokens={tokens} onClose={() => closeSection('diagnostics')}>
        {stateStatus('diagnostics')}
        <AccountStatusText tokens={tokens} error={statuses.diagnostics?.error || ''} message={statuses.diagnostics?.message || ''} />


      <AccountSectionCard tokens={tokens} icon="pulse" title="Отчёт" description="Только обезличенные технические данные; периоды измерений указаны ниже.">
        <View style={[styles.actions, { marginBottom: 14 }]}>
          <AccountSecondaryButton tokens={tokens} loading={commandBusy('diagnostics.share')} label="Поделиться отчётом" onPress={() => { void run('diagnostics.share'); }} />
          <AccountSecondaryButton tokens={tokens} loading={Boolean(loadingStates.diagnostics)} label="Обновить сводку" onPress={() => { void loadState('diagnostics'); }} />
        </View>
        {diagnosticSections.length ? (
          <View style={styles.diagnosticSections}>
            {diagnosticSections.map((section) => (
              <View key={section.id} testID={`diagnostic-summary-${section.id}`}>
                <Text accessibilityRole="header" style={[styles.diagnosticTitle, { color: tokens.textPrimary }]}>{section.title}</Text>
                {section.lines.map((line, index) => (
                  <Text key={`${section.id}-${index}`} style={[styles.diagnosticLine, { color: tokens.textSecondary }]}>{line}</Text>
                ))}
              </View>
            ))}
          </View>
        ) : (
          <Text style={{ color: tokens.textSecondary }}>Сводка появится после загрузки данных.</Text>
        )}
        {releaseHealth?.queueDepth ? (
          <Text style={{ color: tokens.textSecondary, marginTop: 12 }}>
            {`В очереди офлайн-действий: ${releaseHealth.queueDepth.total}.`}
          </Text>
        ) : null}
        <View style={{ marginTop: 12 }}>
          <AccountSecondaryButton tokens={tokens} danger loading={commandBusy('diagnostics.clear')} label="Очистить диагностику" onPress={() => { void run('diagnostics.clear'); }} />
        </View>
      </AccountSectionCard>
      </AccountSubpage>
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  actions: { gap: 8 },
  diagnosticSections: { gap: 18, marginTop: 16 },
  diagnosticTitle: { fontSize: 14, lineHeight: 20, fontWeight: '800' },
  diagnosticLine: { fontSize: 13, lineHeight: 19, marginTop: 5, flexShrink: 1 },
  updateProgress: { gap: 6, marginBottom: 12 },
  updateTrack: { height: 5, borderRadius: 3, overflow: 'hidden' },
  updateValue: { height: 5, borderRadius: 3 },
});

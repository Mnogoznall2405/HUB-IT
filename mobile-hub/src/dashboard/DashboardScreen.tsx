import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { router } from 'expo-router';
import type { ComponentProps, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useWindowLayout } from '../components/layout/useWindowLayout';
import { SafeAreaView } from 'react-native-safe-area-context';
import { resolveAvatarUrl } from '../account/accountFormat';
import * as docflowApi from '../api/docflowApi';
import type { DocflowInboxSummary } from '../api/docflowApi';
import * as hubApi from '../api/hubApi';
import type { HubDashboard, HubDashboardTask } from '../api/hubApi';
import { formatApiError } from '../api/formatError';
import { useAuth } from '../auth/AuthContext';
import { formatNativeSnapshotSavedAt, readNativeSnapshot, writeNativeSnapshot } from '../cache/nativeSnapshotCache';
import { NativeDocflowAbsencesSection } from '../components/docflow/NativeDocflowAbsencesSection';
import { DepthPressable } from '../components/ui/DepthPressable';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { useDisclosureMotion } from '../components/ui/useDisclosureMotion';
import { DashboardMotion, MetricBar, MetricValue, useDashboardMotion, useDashboardPulse } from './DashboardMetrics';
import { Cover } from '../components/ui/WorkspaceVisuals';
import { NATIVE_CHAT_ENABLED } from '../chat/nativeChatFeature';
import { NATIVE_DATABASE_ENABLED } from '../database/nativeDatabaseFeature';
import { openNativeNotifications, openPortalPath } from '../navigation/moduleRegistry';
import { useNativeBottomNavInset } from '../navigation/useNativeBottomNavInset';
import { getNativeUnreadSnapshot } from '../notifications/nativeUnreadSnapshot';
import { usePreferences } from '../preferences/PreferencesContext';
import {
  normalizeDashboardLayoutSections,
  type DashboardSectionKey,
} from '../preferences/preferenceNormalizers';
import { heading, identityColor, ink, raised, useWorkspaceTokens, type FluentTokens } from '../theme/workspaceTokens';
import { radius, type as typeScale } from '../theme/typography';
import { hubRealtimeSocket } from '../realtime/hubRealtimeSocket';
import { useFocusedRealtimeRefresh } from '../realtime/useFocusedRealtimeRefresh';
import { DashboardCustomizeSheet, SECTION_META } from './DashboardCustomizeSheet';
import { DashboardAbsences, DashboardAbsenceList } from './DashboardAbsences';
import { DashboardLocalSearch } from './DashboardLocalSearch';
import { HomePins, HomePinsStatus } from './HomePins';
import {
  absenceInitials,
  formatDueLabel,
  formatShortDateTime,
  formatTodayLabel,
  getFirstName,
  getAccountDisplayName,
  getAccountInitials,
  getGreeting,
} from './dashboardFormat';
import {
  attentionSecondary,
  buildAttentionItems,
  latestNews,
  listDashboardAbsences,
  listDashboardAnnouncements,
  listDashboardTasks,
  nearestOpenTasks,
} from './dashboardModel';

const EMPTY_DASHBOARD: HubDashboard = {
  announcements: { items: [], total: 0 },
  my_tasks: { items: [], total: 0 },
  unread_counts: {},
  summary: {},
  absences_today: { count: 0, items: [] },
};

type DashboardSnapshot = {
  payload: HubDashboard;
  communicationCounts: { chat: number; mail: number };
  docflowSummary?: DocflowInboxSummary;
};

export function DashboardScreen() {
  const { user } = useAuth();
  return <DashboardContent key={Number(user?.id || 0)} />;
}

function DashboardContent() {
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences, loading: preferencesLoading, savePreferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const bottomInset = useNativeBottomNavInset();
  const [payload, setPayload] = useState<HubDashboard>(EMPTY_DASHBOARD);
  const [communicationCounts, setCommunicationCounts] = useState({ chat: 0, mail: 0 });
  const [docflowSummary, setDocflowSummary] = useState<DocflowInboxSummary>({
    status: 'loading',
    count: null,
    truncated: false,
  });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [error, setError] = useState('');
  const [absencesOpen, setAbsencesOpen] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [customizeSaving, setCustomizeSaving] = useState(false);
  const [customizeError, setCustomizeError] = useState('');
  const hasSnapshotRef = useRef(false);
  const dashboardRequestRef = useRef(0);
  const savedDashboardRequest = useRef<number | null>(null);
  const docflowRequestRef = useRef(0);
  const payloadRef = useRef<HubDashboard>(EMPTY_DASHBOARD);
  const communicationCountsRef = useRef({ chat: 0, mail: 0 });
  const docflowSummaryRef = useRef<DocflowInboxSummary>({
    status: 'loading',
    count: null,
    truncated: false,
  });

  const canReadTasks = hasPermission('tasks.read');
  const canCreateTasks = hasPermission('tasks.create') || hasPermission('tasks.write');
  const canReadMail = hasPermission('mail.access');
  const canReadChat = NATIVE_CHAT_ENABLED && hasPermission('chat.read');
  const canReadAbsences = hasPermission('dashboard.read');
  const canReadNews = hasPermission('announcements.read');
  const canReadDocflow = hasPermission('docflow.read');
  const canScanInventoryQr = NATIVE_DATABASE_ENABLED && hasPermission('database.read');

  const persistDashboardSnapshot = useCallback((nextDocflow = docflowSummaryRef.current) => {
    const userId = Number(user?.id || 0);
    if (!userId) return;
    void writeNativeSnapshot<DashboardSnapshot>('dashboard', userId, {
      payload: payloadRef.current,
      communicationCounts: communicationCountsRef.current,
      docflowSummary: nextDocflow,
    });
  }, [user?.id]);

  const sections = useMemo(() => {
    const normalized = normalizeDashboardLayoutSections(
      preferences.dashboard_sections,
      preferences.dashboard_mobile_sections,
    );
    return normalized.filter((key) => {
      if (key === 'tasks') return canReadTasks;
      if (key === 'absences') return canReadAbsences;
      if (key === 'communication') {
        return canReadMail || canReadChat || hasPermission('notifications.read');
      }
      if (key === 'news') return canReadNews;
      return true;
    });
  }, [
    canReadChat,
    canReadMail,
    canReadNews,
    canReadAbsences,
    canReadTasks,
    hasPermission,
    preferences.dashboard_mobile_sections,
    preferences.dashboard_sections,
  ]);

  const loadDashboard = useCallback(async (mode: 'initial' | 'refresh' | 'background' = 'initial') => {
    const request = ++dashboardRequestRef.current;
    const current = () => request === dashboardRequestRef.current;
    if (mode === 'refresh') setRefreshing(true);
    else if (mode === 'initial' && !hasSnapshotRef.current) setLoading(true);
    setError('');
    const userId = Number(user?.id || 0);
    let receivedChat = false;
    let receivedMail = false;
    // Race disk and network. Restore only fields that have not already
    // arrived from this request, never an older dashboard over a live one.
    const restore = userId && !hasSnapshotRef.current
      ? readNativeSnapshot<DashboardSnapshot>('dashboard', userId).then(snapshot => {
        if (!current() || !snapshot) return;
        let restoredDetails = false;
        if (!hasSnapshotRef.current) {
          hasSnapshotRef.current = true;
          setUpdatedAt(snapshot.savedAt);
          payloadRef.current = snapshot.data.payload;
          setPayload(snapshot.data.payload);
          setLoading(false);
        }
        if ((!receivedChat || !receivedMail) && snapshot.data.communicationCounts) {
          const saved = snapshot.data.communicationCounts;
          const counts = {
            chat: receivedChat ? communicationCountsRef.current.chat : saved.chat,
            mail: receivedMail ? communicationCountsRef.current.mail : saved.mail,
          };
          communicationCountsRef.current = counts;
          setCommunicationCounts(counts);
          restoredDetails = true;
        }
        if (snapshot.data.docflowSummary && docflowSummaryRef.current.status === 'loading') {
          docflowSummaryRef.current = snapshot.data.docflowSummary;
          setDocflowSummary(snapshot.data.docflowSummary);
          restoredDetails = true;
        }
        if (restoredDetails && savedDashboardRequest.current === request) persistDashboardSnapshot();
      }).catch(() => undefined)
      : null;
    if (offlineMode) {
      await restore;
      if (!current()) return;
      setLoading(false);
      setRefreshing(false);
      return;
    }
    void getNativeUnreadSnapshot({ canReadChat, canReadMail, force: mode === 'refresh' }).then(unread => {
      if (!current() || !unread.successful_sources) return;
      receivedChat = !unread.missing_chat;
      receivedMail = !unread.missing_mail;
      const counts = {
        chat: receivedChat ? Number(unread.chat_messages_unread_total || 0) : communicationCountsRef.current.chat,
        mail: receivedMail ? Number(unread.mail_unread || 0) : communicationCountsRef.current.mail,
      };
      communicationCountsRef.current = counts;
      setCommunicationCounts(counts);
      if (savedDashboardRequest.current === request) persistDashboardSnapshot();
    }).catch(() => { /* Keep the saved counters. */ });
    try {
      const nextPayload = await hubApi.getHubDashboard() || EMPTY_DASHBOARD;
      if (!current()) return;
      setUpdatedAt(Date.now());
      payloadRef.current = nextPayload;
      setPayload(nextPayload);
      hasSnapshotRef.current = true;
      setLoading(false);
      setRefreshing(false);
      // Queue the live copy before a disconnect can invalidate this request.
      savedDashboardRequest.current = request;
      persistDashboardSnapshot();
    } catch (cause) {
      await restore;
      if (!current()) return;
      setError(hasSnapshotRef.current
        ? 'Нет подключения. Показаны сохранённые данные.'
        : formatApiError(cause, 'Не удалось загрузить главную страницу.'));
      setLoading(false);
      setRefreshing(false);
    }
  }, [canReadChat, canReadMail, offlineMode, persistDashboardSnapshot, user?.id]);

  const refreshDocflowSummary = useCallback(async () => {
    const request = ++docflowRequestRef.current;
    if (!canReadDocflow || offlineMode) return;
    try {
      const result = await docflowApi.getInboxSummary();
      if (request !== docflowRequestRef.current) return;
      docflowSummaryRef.current = result;
      setDocflowSummary(result);
      // A partial response must not create a blank dashboard or re-date a stale copy.
      if (savedDashboardRequest.current === dashboardRequestRef.current) persistDashboardSnapshot(result);
    } catch {
      if (request !== docflowRequestRef.current) return;
      const unavailable: DocflowInboxSummary = {
        status: 'unavailable', count: null, truncated: false,
      };
      docflowSummaryRef.current = unavailable;
      setDocflowSummary(unavailable);
    }
  }, [canReadDocflow, offlineMode, persistDashboardSnapshot]);

  useEffect(() => {
    void loadDashboard();
    return () => {
      dashboardRequestRef.current += 1;
    };
  }, [loadDashboard]);

  useFocusedRealtimeRefresh({
    enabled: !offlineMode,
    delayMs: 180,
    refresh: () => { void loadDashboard('background'); },
    subscribe: useCallback((refresh: () => void) => [
      hubRealtimeSocket.on('hub.notification.created', refresh),
      hubRealtimeSocket.onTaskChanged(refresh),
      hubRealtimeSocket.onMailChanged(refresh),
      hubRealtimeSocket.onDocflowChanged(refresh),
      hubRealtimeSocket.on('dashboard.invalidate', refresh),
    ], []),
  });
  useFocusedRealtimeRefresh({
    enabled: canReadDocflow && !offlineMode,
    delayMs: 0,
    refresh: refreshDocflowSummary,
    subscribe: useCallback((refresh: () => void) => [hubRealtimeSocket.onDocflowChanged(refresh)], []),
  });

  useEffect(() => {
    if (!canReadDocflow) return undefined;
    if (offlineMode) {
      if (docflowSummaryRef.current.status === 'loading') {
        setDocflowSummary({ status: 'unavailable', count: null, truncated: false });
      }
      return undefined;
    }
    setDocflowSummary(docflowSummaryRef.current);
    void refreshDocflowSummary();
    return () => { docflowRequestRef.current += 1; };
  }, [canReadDocflow, offlineMode, refreshDocflowSummary]);

  // A restored snapshot or a still-mounted screen must not leak section data
  // after the matching permission was revoked — filter at the source.
  const taskItems = useMemo(
    () => (canReadTasks ? listDashboardTasks(payload) : []),
    [canReadTasks, payload],
  );
  const announcementItems = useMemo(
    () => (canReadNews ? listDashboardAnnouncements(payload) : []),
    [canReadNews, payload],
  );
  const attentionItems = useMemo(
    () => buildAttentionItems(taskItems, announcementItems, user),
    [announcementItems, taskItems, user],
  );
  const highlightedIds = useMemo(() => new Set(
    attentionItems.filter(entry => entry.type === 'task').map(entry => entry.id),
  ), [attentionItems]);
  const nearestTasks = useMemo(
    () => nearestOpenTasks(taskItems.filter(task => !highlightedIds.has(String(task.id)))),
    [highlightedIds, taskItems],
  );
  const newsItems = useMemo(() => latestNews(announcementItems), [announcementItems]);
  const absences = useMemo(
    () => (canReadAbsences ? listDashboardAbsences(payload) : { count: 0, items: [] }),
    [canReadAbsences, payload],
  );
  const unreadCounts = payload.unread_counts || {};

  const handleSaveSections = async (nextSections: DashboardSectionKey[]) => {
    setCustomizeSaving(true);
    setCustomizeError('');
    try {
      await savePreferences({ dashboard_sections: nextSections });
      setCustomizeOpen(false);
    } catch {
      setCustomizeError('Не удалось сохранить настройки. Попробуйте ещё раз.');
    } finally {
      setCustomizeSaving(false);
    }
  };

  const tasksVisible = sections.includes('tasks');
  const showSummary = loading || updatedAt > 0;
  const showAbsences = sections.includes('absences') && showSummary && !loading && absences.count > 0;
  useEffect(() => {
    if (!showAbsences) setAbsencesOpen(false);
  }, [showAbsences]);
  const openAbsences = () => setAbsencesOpen(true);
  const showAttention = attentionItems.length > 0 || (!offlineMode && !error && showSummary);
  const secondaryKeys = sections.filter((key) => (
    key === 'absences' || key === 'communication' || key === 'news'
  ));

  return (
    <DashboardMotion loading={loading}>
    <SafeAreaView style={[styles.safe, { backgroundColor: tokens.pageBg, paddingBottom: bottomInset }]} edges={['top', 'left', 'right']}>
      <ScrollView
        testID="native-dashboard-scroll"
        contentContainerStyle={styles.scroll}
        refreshControl={offlineMode ? undefined : (
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => { void loadDashboard('refresh'); }}
            tintColor={tokens.primary}
          />
        )}
      >
        <TodayHeader
          tokens={tokens}
          greeting={`${getGreeting()}, ${getFirstName(user)}`}
          summary={showSummary && !loading ? [
            tasksVisible && canReadTasks && `Задачи: ${unreadCounts.tasks_open_total ?? unreadCounts.tasks_open ?? payload.my_tasks?.total ?? nearestTasks.length + highlightedIds.size}`,
            canReadMail && `Почта: ${communicationCounts.mail}`,
          ].filter(Boolean).join('  ·  ') : ''}
          todayLabel={formatTodayLabel()}
          absenceCount={showAbsences ? absences.count : 0}
          onAbsences={openAbsences}
          offline={offlineMode}
          onRefresh={() => { void loadDashboard(); }}
          customizeDisabled={preferencesLoading}
          onCustomize={() => { setCustomizeError(''); setCustomizeOpen(true); }}
        />

        {offlineMode ? <OfflineSummary tokens={tokens} updatedAt={updatedAt} loading={loading} /> : null}

        <QuickActions
          tokens={tokens}
          offline={offlineMode}
          showTasks={offlineMode ? canReadTasks : canCreateTasks}
          canReadChat={canReadChat}
          canReadMail={canReadMail}
          canScanQr={canScanInventoryQr}
          onScanQr={() => openPortalPath('/database?scan=1')}
        />

        <HomePinsStatus tokens={tokens} />
        <HomePins tokens={tokens} />

        {error ? (
          <View style={[styles.errorBox, { backgroundColor: tokens.errorSoft }]}>
            <Text style={[styles.errorText, { color: tokens.error }]}>{error}</Text>
          </View>
        ) : null}

        {showAttention ? <AttentionBlock
          tokens={tokens}
          loading={loading}
          items={attentionItems}
        /> : null}

        {tasksVisible && showSummary ? (
          <TasksSection
            tokens={tokens}
            loading={loading}
            canReadDocflow={canReadDocflow}
            docflowSummary={docflowSummary}
            tasks={nearestTasks}
            hasHighlightedTasks={highlightedIds.size > 0}
          />
        ) : null}

        {secondaryKeys.map((key) => {
          if (key === 'absences') {
            if (!showSummary) return <NativeDocflowAbsencesSection key={key} tokens={tokens} />;
            return (
              <SectionCard
                key="absences"
                tokens={tokens}
                sectionKey="absences"
                headerRight={absences.count > 0 ? <CountChip tokens={tokens} value={absences.count} tone="muted" /> : null}
              >
                {loading ? <SkeletonCard tokens={tokens} height={56} /> : (
                  <DashboardAbsences tokens={tokens} items={absences.items} count={absences.count} onOpen={openAbsences} />
                )}
                <NativeDocflowAbsencesSection tokens={tokens} />
              </SectionCard>
            );
          }
          if (!showSummary) return null;
          if (key === 'communication') {
            return (
              <CommunicationSection
                key="communication"
                tokens={tokens}
                canReadMail={canReadMail}
                canReadChat={canReadChat}
                mailCount={communicationCounts.mail}
                chatCount={communicationCounts.chat}
                notificationCount={Number(unreadCounts.notifications_unread_total || 0)}
              />
            );
          }
          return (
            <NewsSection
              key="news"
              tokens={tokens}
              loading={loading}
              items={newsItems}
            />
          );
        })}
      </ScrollView>

      {absencesOpen && showAbsences ? (
        <DashboardAbsenceList
          key={payload.absences_today?.on}
          tokens={tokens}
          {...absences}
          on={payload.absences_today?.on}
          offline={offlineMode}
          close={() => setAbsencesOpen(false)}
        />
      ) : null}
      {customizeOpen ? (
        <DashboardCustomizeSheet
          open={customizeOpen}
          sections={normalizeDashboardLayoutSections(
            preferences.dashboard_sections,
            preferences.dashboard_mobile_sections,
          )}
          saving={customizeSaving}
          error={customizeError}
          themeMode={preferences.theme_mode}
          onClose={() => { if (!customizeSaving) setCustomizeOpen(false); }}
          onSave={(next) => { void handleSaveSections(next); }}
        />
      ) : null}
    </SafeAreaView>
    </DashboardMotion>
  );
}

function OfflineSummary({ tokens, updatedAt, loading }: { tokens: FluentTokens; updatedAt: number; loading: boolean }) {
  const { checkServerNow, sessionNetworkRestricted } = useAuth();
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);
  async function retry() {
    if (inFlight.current) return;
    inFlight.current = true;
    setChecking(true);
    try {
      setFailed(!await checkServerNow());
    } finally {
      inFlight.current = false;
      setChecking(false);
    }
  }
  const title = sessionNetworkRestricted ? 'Доступ из этой сети запрещён'
    : checking ? 'Проверяем связь…' : failed ? 'Сервер пока не отвечает' : 'Офлайн';
  return (
    <View style={[styles.card, { backgroundColor: tokens.panelSolid }]}>
      <View style={styles.offlineTop}>
        <MaterialCommunityIcons name="cloud-off-outline" size={22} color={tokens.textSecondary} />
        <View style={styles.headerText} accessibilityLiveRegion="polite" accessible>
          <Text style={[typeScale.body, { color: tokens.textPrimary }]}>{title}</Text>
          <Text style={[typeScale.caption, { color: tokens.textSecondary, marginTop: 2 }]}>
            {updatedAt ? `Сводка от ${formatNativeSnapshotSavedAt(updatedAt)}` : loading ? 'Открываем данные…' : 'Нет сохранённой сводки'}
          </Text>
        </View>
        <RoundButton tokens={tokens} icon="refresh" label="Проверить связь с сервером" loading={checking} onPress={() => { void retry(); }} />
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Офлайн-данные и очередь отправки"
        onPress={() => router.push({ pathname: '/(shell)/menu/settings/app', params: { section: 'offline' } } as never)}
        style={({ pressed }) => [styles.offlineLink, pressed && { opacity: 0.7 }]}
      >
        <Text style={[styles.offlineLinkText, { color: tokens.accentText }]}>
          Офлайн-данные и очередь
        </Text>
        <MaterialCommunityIcons name="chevron-right" size={20} color={tokens.iconMuted} />
      </Pressable>
    </View>
  );
}

function TodayHeader({
  tokens,
  greeting,
  summary,
  todayLabel,
  absenceCount,
  onAbsences,
  offline,
  onRefresh,
  customizeDisabled = false,
  onCustomize,
}: {
  tokens: FluentTokens;
  greeting: string;
  summary: string;
  todayLabel: string;
  absenceCount: number;
  onAbsences: () => void;
  offline: boolean;
  onRefresh: () => void;
  customizeDisabled?: boolean;
  onCustomize: () => void;
}) {
  const { user } = useAuth();
  const avatar = resolveAvatarUrl(user?.avatar_url);
  const [failedAvatar, setFailedAvatar] = useState<string | null>(null);
  const name = getAccountDisplayName(user);
  const department = user?.department?.trim() || user?.job_title?.trim();
  const { width, fontScale } = useWindowLayout();
  const stacked = width / fontScale < 355;
  return (
    <View testID="dashboard-today-header" style={{ gap: 6 }}>
      <View style={styles.headerRow}>
        <Pressable accessibilityRole="button" accessibilityLabel="Мой профиль" onPress={() => router.push('/(shell)/menu/profile' as never)}
          accessibilityHint={[name, department].filter(Boolean).join(', ')}
          style={({ pressed }) => [styles.profileLink, pressed && styles.pressed]}>
          <View style={[styles.roundButton, { backgroundColor: tokens.primary, borderRadius: 22 }]}>
            {avatar && avatar !== failedAvatar
              ? <Image source={{ uri: avatar }} onError={() => setFailedAvatar(avatar)} style={styles.profilePhoto} />
              : <Text maxFontSizeMultiplier={1.3} style={{ color: tokens.onPrimary, fontWeight: '800' }}>{getAccountInitials(user)}</Text>}
          </View>
          <View style={styles.headerText}>
            <Text numberOfLines={stacked ? 2 : 1} style={[heading, { fontSize: 16, color: tokens.textPrimary }]}>{name.split(/\s+/).slice(0, 2).join(' ')}</Text>
            {department ? <Text numberOfLines={1} style={[typeScale.meta, { color: tokens.textSecondary }]}>{department}</Text> : null}
          </View>
        </Pressable>
        <DashboardLocalSearch tokens={tokens} compact />
        <RoundButton tokens={tokens} icon="bell-outline" label="Центр уведомлений" onPress={openNativeNotifications} />
        {!stacked ? <RoundButton tokens={tokens} icon="tune-variant" label="Настроить главную" loading={customizeDisabled} onPress={onCustomize} /> : null}
      </View>
      <View style={styles.greeting}>
        <Cover />
        <View
          testID="dashboard-greeting-block"
          style={[styles.greetingText, stacked && { marginRight: 42 }]}
          accessible
          accessibilityActions={offline ? undefined : [{ name: 'refresh', label: 'Обновить главную' }]}
          onAccessibilityAction={(event) => {
            if (!offline && event.nativeEvent.actionName === 'refresh') onRefresh();
          }}
        >
          <Text style={[typeScale.meta, { color: '#e3efff' }]}>{todayLabel}</Text>
          <Text style={styles.welcome}>{greeting}</Text>
        </View>
        {summary || absenceCount ? (
          <View style={styles.summaryRow}>
            {summary ? <Text style={styles.summary}>{summary}</Text> : null}
            {absenceCount > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Отсутствуют сегодня: ${absenceCount}`}
                onPress={onAbsences}
                style={({ pressed }) => [styles.absenceAction, pressed && styles.pressed]}
              >
                <View style={styles.absenceBadge}>
                  <Text style={styles.absenceLabel}>Отсутствуют: {absenceCount}</Text>
                  <MaterialCommunityIcons name="chevron-right" size={16} color="#fff" />
                </View>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {stacked ? <View style={[styles.compactCustomize, { backgroundColor: tokens.panelSolid }]}>
          <RoundButton tokens={tokens} icon="tune-variant" label="Настроить главную" loading={customizeDisabled} onPress={onCustomize} />
        </View> : null}
      </View>
    </View>
  );
}

function QuickActions({
  tokens,
  offline,
  showTasks,
  canReadChat,
  canReadMail,
  canScanQr,
  onScanQr,
}: {
  tokens: FluentTokens;
  offline: boolean;
  showTasks: boolean;
  canReadChat: boolean;
  canReadMail: boolean;
  canScanQr?: boolean;
  onScanQr?: () => void;
}) {
  const { width, fontScale } = useWindowLayout();
  const twoColumns = (width - 24) / fontScale < 320;
  const actions: Array<{
    key: string;
    label: string;
    accessibilityLabel: string;
    icon: ComponentProps<typeof MaterialCommunityIcons>['name'];
    main?: boolean;
    onPress: () => void;
  }> = [];
  if (showTasks) {
    actions.push({
      key: 'tasks',
      label: offline ? 'Задачи' : 'Задача',
      accessibilityLabel: offline ? 'Открыть задачи' : 'Создать задачу',
      icon: offline ? 'clipboard-list-outline' : 'clipboard-plus-outline',
      main: true,
      onPress: () => openPortalPath(offline ? '/tasks' : '/tasks?create=1'),
    });
  }
  if (canReadMail) {
    actions.push({
      key: 'mail',
      label: offline ? 'Почта' : 'Письмо',
      accessibilityLabel: offline ? 'Открыть почту' : 'Написать письмо',
      icon: offline ? 'email-outline' : 'pencil-outline',
      onPress: () => openPortalPath(offline ? '/mail' : '/mail?compose=new'),
    });
  }
  if (canReadChat) {
    actions.push({
      key: 'chat',
      label: 'Чат',
      accessibilityLabel: 'Открыть чат',
      icon: 'forum-outline',
      onPress: () => openPortalPath('/chat'),
    });
  }
  if (canScanQr && onScanQr) {
    actions.push({
      key: 'scan',
      label: 'Сканер',
      accessibilityLabel: 'Сканировать QR',
      icon: 'qrcode-scan',
      onPress: onScanQr,
    });
  }
  if (!actions.length) return null;
  return (
    <View style={styles.quickRow}>
      {actions.map((action) => (
        <DepthPressable
          key={action.key}
          testID={action.main ? 'dashboard-primary-action' : undefined}
          accessibilityRole="button"
          accessibilityLabel={action.accessibilityLabel}
          onPress={action.onPress}
          style={[styles.quickTile, twoColumns ? styles.quickTileHalf : styles.quickTileQuarter]}
        >
          <View style={[
            styles.quickIconBox,
            { backgroundColor: action.key === 'mail' ? ink.mint : action.key === 'chat' ? ink.coral : action.key === 'scan' ? ink.iris : tokens.primary },
          ]}
          >
            <View pointerEvents="none" style={styles.quickShine} />
            <MaterialCommunityIcons
              name={action.icon}
              size={24}
              color={tokens.onPrimary}
            />
          </View>
          <Text numberOfLines={1} style={[styles.quickLabel, { color: tokens.textPrimary }]}>{action.label}</Text>
        </DepthPressable>
      ))}
    </View>
  );
}

type TileTone = 'accent' | 'error' | 'warning' | 'muted';

function IconTile({ tokens, icon, tone = 'accent' }: {
  tokens: FluentTokens;
  icon: ComponentProps<typeof MaterialCommunityIcons>['name'];
  tone?: TileTone;
}) {
  const colors: Record<TileTone, [string, string]> = {
    accent: [tokens.accentSoft, tokens.accentText],
    error: [tokens.errorSoft, tokens.error],
    warning: [tokens.warningSoft, tokens.warning],
    muted: [tokens.panelInset, tokens.textSecondary],
  };
  const [bg, fg] = colors[tone];
  return (
    <View style={[styles.rowTile, { backgroundColor: bg }]}>
      <MaterialCommunityIcons name={icon} size={20} color={fg} />
    </View>
  );
}

function CountChip({ tokens, value, tone = 'accent' }: { tokens: FluentTokens; value: ReactNode; tone?: TileTone }) {
  const colors: Record<TileTone, [string, string]> = {
    accent: [tokens.accentSoft, tokens.accentText],
    error: [tokens.errorSoft, tokens.error],
    warning: [tokens.warningSoft, tokens.warning],
    muted: [tokens.panelInset, tokens.textSecondary],
  };
  const [bg, fg] = colors[tone];
  return (
    <View style={[styles.countChip, { backgroundColor: bg }]}>
      <MetricValue style={[typeScale.caption, { color: fg, fontWeight: '600' }]} value={value} />
    </View>
  );
}

function PendingActs({ acts, tokens }: {
  acts: ReturnType<typeof buildAttentionItems>;
  tokens: FluentTokens;
}) {
  const active = useDashboardMotion();
  const { expanded, toggle, arrow, visible, clipProps, bodyProps } = useDisclosureMotion(active);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Акты перемещения, задач: ${acts.length}`}
        accessibilityState={{ expanded }}
        onPress={toggle}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <IconTile tokens={tokens} icon="file-sign" />
        <View style={styles.rowText}>
          <Text style={[typeScale.body, { color: tokens.textPrimary }]}>Акты перемещения</Text>
          <Text style={[typeScale.caption, { color: tokens.textSecondary }]}>Нужны подписанные акты</Text>
        </View>
        <CountChip tokens={tokens} value={acts.length} />
        <Animated.View pointerEvents="none" style={arrow}>
          <MaterialCommunityIcons name="chevron-down" size={22} color={tokens.iconMuted} />
        </Animated.View>
      </Pressable>
      {visible && (
        <Animated.View {...clipProps}>
          <View testID="dashboard-acts-content" {...bodyProps}>
            {acts.map(({ item, id }) => {
              const task = item as HubDashboardTask;
              const author = task.created_by_full_name?.trim() || task.created_by_username?.trim();
              return (
                <Pressable
                  key={id}
                  testID="dashboard-task-row"
                  accessibilityRole="button"
                  onPress={() => openPortalPath(`/tasks?task=${encodeURIComponent(id)}`)}
                  style={({ pressed }) => [styles.actRow, { borderTopColor: tokens.borderSoft }, pressed && styles.pressed]}
                >
                  <View style={styles.rowText}>
                    <Text style={[typeScale.caption, { color: tokens.accentText }]}>
                      {[id.length > 12 ? `#${id.slice(0, 8)}` : `№ ${id}`, author].filter(Boolean).join(' · ')}
                    </Text>
                    <Text numberOfLines={2} style={[typeScale.caption, { color: tokens.textPrimary }]}>
                      {task.title || 'Загрузить подписанный акт'}
                    </Text>
                  </View>
                  <MaterialCommunityIcons name="chevron-right" size={18} color={tokens.iconMuted} />
                </Pressable>
              );
            })}
          </View>
        </Animated.View>
      )}
    </View>
  );
}

function AttentionBlock({
  tokens,
  loading,
  items,
}: {
  tokens: FluentTokens;
  loading: boolean;
  items: ReturnType<typeof buildAttentionItems>;
}) {
  if (loading) {
    return <SkeletonCard tokens={tokens} height={96} />;
  }
  if (!items.length) {
    return (
      <View
        testID="dashboard-section-attention"
        style={[styles.calm, { backgroundColor: tokens.panelSolid }]}
      >
        <MaterialCommunityIcons name="check-circle" size={21} color={tokens.success} />
        <Text style={[styles.calmText, { color: tokens.success }]}>Всё спокойно</Text>
      </View>
    );
  }
  const acts = items.filter(entry => entry.kind === 'signature');
  return (
    <SectionCard
      tokens={tokens}
      sectionKey="attention"
      headerRight={<CountChip tokens={tokens} value={items.length} tone="error" />}
    >
      {items.map((entry, index) => {
        if (acts.length > 1 && entry.kind === 'signature') {
          return entry === acts[0] ? <PendingActs key="acts" acts={acts} tokens={tokens} /> : null;
        }
        if (index === 0 && entry.type === 'task') {
          const task = entry.item as HubDashboardTask;
          const author = task.created_by_full_name?.trim() || task.created_by_username?.trim();
          const tint = entry.kind === 'overdue' ? tokens.error : entry.kind === 'comments' ? tokens.accentText : tokens.warning;
          return (
            <Pressable key={`task-${entry.id}`} testID="dashboard-task-row" accessibilityRole="button"
              onPress={() => openPortalPath(`/tasks?task=${encodeURIComponent(entry.id)}`)}
              style={({ pressed }) => [
                styles.featuredTask,
                items.length > 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: tokens.borderSoft },
                pressed && styles.pressed,
              ]}>
              <View style={[styles.reason, { backgroundColor: `${tint}15` }]}>
                <MaterialCommunityIcons name={entry.kind === 'signature' ? 'file-sign' : entry.kind === 'overdue' ? 'clock-alert-outline' : 'clipboard-text-outline'} size={17} color={tint} />
                <Text style={{ color: tint, flexShrink: 1, fontWeight: '700', fontSize: 13 }}>{attentionSecondary(entry)}</Text>
              </View>
              <Text numberOfLines={3} style={[typeScale.body, { color: tokens.textPrimary, fontWeight: '700' }]}>{task.title || 'Задача'}</Text>
              <View style={styles.featuredFooter}>
                {author ? <View style={styles.taskAuthor}>
                  <View style={[styles.authorAvatar, { backgroundColor: identityColor(author) }]}>
                    <Text accessible={false} maxFontSizeMultiplier={1.25} style={{ color: '#fff', fontWeight: '800', fontSize: 12 }}>{absenceInitials(author)}</Text>
                  </View>
                  <View style={styles.headerText}>
                    <Text numberOfLines={2} style={{ color: tokens.textPrimary, fontWeight: '700' }}>{author}</Text>
                    <Text style={[typeScale.meta, { color: tokens.textSecondary }]}>Постановщик</Text>
                  </View>
                </View> : null}
                <View style={[styles.openTask, { backgroundColor: tokens.primary }]}>
                  <Text style={{ color: tokens.onPrimary, fontWeight: '700', flexShrink: 1 }}>Открыть</Text>
                  <MaterialCommunityIcons name="arrow-right" color={tokens.onPrimary} size={18} />
                </View>
              </View>
            </Pressable>
          );
        }
        const tone: TileTone = entry.kind === 'overdue' ? 'error' : entry.kind === 'review' || entry.kind === 'ack' ? 'warning' : 'accent';
        const icon: ComponentProps<typeof MaterialCommunityIcons>['name'] = entry.type === 'announcement'
          ? 'bullhorn-outline'
          : entry.kind === 'signature' ? 'file-sign' : entry.kind === 'overdue' ? 'clock-alert-outline' : entry.kind === 'review' ? 'clipboard-check-outline' : 'comment-outline';
        return (
          <Pressable
            key={`${entry.type}-${entry.id}`}
            testID="dashboard-task-row"
            accessibilityRole="button"
            onPress={() => openPortalPath(
              entry.type === 'announcement'
                ? `/feed?post=${encodeURIComponent(entry.id)}`
                : `/tasks?task=${encodeURIComponent(entry.id)}`,
            )}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <IconTile tokens={tokens} icon={icon} tone={tone} />
            <View style={styles.rowText}>
              <Text numberOfLines={2} style={[typeScale.body, { color: tokens.textPrimary }]}>
                {entry.type === 'announcement'
                  ? (entry.item as { title?: string }).title || 'Обязательное объявление'
                  : (entry.item as { title?: string }).title || 'Задача'}
              </Text>
              <Text numberOfLines={1} style={[typeScale.caption, { color: entry.kind === 'overdue' ? tokens.error : tokens.textSecondary, marginTop: 2 }]}>
                {attentionSecondary(entry)}
              </Text>
            </View>
          </Pressable>
        );
      })}
    </SectionCard>
  );
}

function TasksSection({
  tokens,
  loading,
  canReadDocflow,
  docflowSummary,
  tasks,
  hasHighlightedTasks,
}: {
  tokens: FluentTokens;
  loading: boolean;
  canReadDocflow: boolean;
  docflowSummary: DocflowInboxSummary;
  tasks: ReturnType<typeof nearestOpenTasks>;
  hasHighlightedTasks: boolean;
}) {
  return (
    <SectionCard
      tokens={tokens}
      sectionKey="tasks"
      actionLabel="Все"
      onAction={() => openPortalPath('/tasks')}
    >
      {canReadDocflow ? (
        <Pressable accessibilityRole="button" onPress={() => openPortalPath('/docflow')} style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
          <IconTile tokens={tokens} icon="file-document-outline" />
          <View style={styles.rowText}>
            <Text style={[typeScale.body, { color: tokens.textPrimary }]}>Задания 1С</Text>
            <Text style={[typeScale.caption, { color: tokens.textSecondary, marginTop: 2 }]}>
              {docflowSummary.status === 'loading'
                ? 'Подключаем документооборот…'
                : docflowSummary.status === 'available'
                  ? 'Персональные согласования и поручения'
                  : docflowSummary.status === 'not_configured'
                    ? 'Требуется подключить учётную запись 1С'
                    : 'Данные 1С временно недоступны'}
            </Text>
          </View>
          {docflowSummary.status === 'loading' ? (
            <ActivityIndicator size="small" color={tokens.accentText} />
          ) : (
            <CountChip
              tokens={tokens}
              tone={docflowSummary.status === 'available' ? 'accent' : 'muted'}
              value={docflowSummary.status === 'available'
                ? `${docflowSummary.truncated ? '100+' : Number(docflowSummary.count || 0)}`
                : '—'}
            />
          )}
        </Pressable>
      ) : null}
      {loading ? <SkeletonCard tokens={tokens} height={56} /> : tasks.length ? tasks.map((task) => {
        const overdue = Boolean(task.is_overdue);
        const inReview = String(task.status || '').toLowerCase() === 'review';
        const tone: TileTone = overdue ? 'error' : inReview ? 'warning' : 'muted';
        const icon: ComponentProps<typeof MaterialCommunityIcons>['name'] = overdue
          ? 'clock-alert-outline'
          : inReview ? 'clipboard-check-outline' : 'check-circle-outline';
        const due = task.due_at ? formatDueLabel(task.due_at) : '';
        const caption = inReview
          ? [due, 'ожидает проверки'].filter(Boolean).join(' · ') || 'Ожидает проверки'
          : due || 'Открытая задача';
        return (
          <Pressable
            key={String(task.id)}
            accessibilityRole="button"
            onPress={() => openPortalPath(`/tasks?task=${encodeURIComponent(String(task.id))}`)}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <IconTile tokens={tokens} icon={icon} tone={tone} />
            <View style={styles.rowText}>
              <Text numberOfLines={2} style={[typeScale.body, { color: tokens.textPrimary }]}>
                {task.title || 'Задача'}
              </Text>
              <Text numberOfLines={1} style={[typeScale.caption, { color: overdue ? tokens.error : tokens.textSecondary, marginTop: 2 }]}>
                {caption}
              </Text>
            </View>
          </Pressable>
        );
      }) : hasHighlightedTasks ? (
        <Text style={[typeScale.caption, styles.sectionNote, { color: tokens.textSecondary }]}>Задачи, требующие внимания, показаны выше</Text>
      ) : (
        <EmptyState tokens={tokens} title="Открытых задач нет" text="Новые задачи появятся здесь автоматически." />
      )}
    </SectionCard>
  );
}

function CommunicationSection({
  tokens,
  canReadMail,
  canReadChat,
  mailCount,
  chatCount,
  notificationCount,
}: {
  tokens: FluentTokens;
  canReadMail: boolean;
  canReadChat: boolean;
  mailCount: number;
  chatCount: number;
  notificationCount: number;
}) {
  const { fontScale } = useWindowLayout();
  const rows = [
    canReadMail ? {
      key: 'mail',
      title: 'Почта',
      count: mailCount,
      onPress: () => openPortalPath('/mail'),
    } : null,
    canReadChat ? {
      key: 'chat',
      title: 'Чат',
      count: chatCount,
      onPress: () => openPortalPath('/chat'),
    } : null,
    {
      key: 'notifications',
      title: 'Уведомления',
      count: notificationCount,
      onPress: () => openNativeNotifications(),
    },
  ].filter(Boolean) as Array<{
    key: string;
    title: string;
    count: number;
    onPress: () => void;
  }>;

  // Relative to the busiest visible channel, never a sum of overlapping sources.
  const maximum = Math.max(0, ...rows.map(row => row.count));
  return (
    <SectionCard tokens={tokens} sectionKey="communication">
      <View style={styles.statsRow}>
        {rows.map((row) => {
          const hasUnread = row.count > 0;
          const color = row.key === 'chat' ? (tokens.scheme === 'dark' ? '#58d8bf' : ink.mint)
            : row.key === 'notifications' ? (tokens.scheme === 'dark' ? '#bcb1ff' : ink.iris) : tokens.accentText;
          return (
            <DepthPressable
              key={row.key}
              accessibilityRole="button"
              accessibilityLabel={`${row.title}: ${hasUnread ? `${row.count} непрочитанных` : 'нет непрочитанных'}`}
              onPress={row.onPress}
              style={({ pressed }) => [
                styles.statTile,
                { backgroundColor: tokens.panelInset, borderColor: tokens.borderSoft, minWidth: (row.key === 'notifications' ? 100 : 48) * fontScale + 20 },
                pressed && styles.pressed,
              ]}
            >
              <MetricValue value={row.count} style={[typeScale.title, { color: hasUnread ? color : tokens.textSecondary, fontWeight: hasUnread ? '700' : '500' }]} />
              <Text style={[typeScale.caption, { color: tokens.textSecondary }]}>{row.title}</Text>
              <MetricBar count={row.count} maximum={maximum} color={color} track={tokens.border} />
            </DepthPressable>
          );
        })}
      </View>
    </SectionCard>
  );
}

function NewsSection({
  tokens,
  loading,
  items,
}: {
  tokens: FluentTokens;
  loading: boolean;
  items: ReturnType<typeof latestNews>;
}) {
  return (
    <SectionCard tokens={tokens} sectionKey="news" actionLabel="Все" onAction={() => openPortalPath('/feed')}>
      {loading ? <SkeletonCard tokens={tokens} height={56} /> : items.length ? items.map((item) => (
        <Pressable
          key={String(item.id)}
          accessibilityRole="button"
          onPress={() => openPortalPath(`/feed?post=${encodeURIComponent(String(item.id))}`)}
          style={({ pressed }) => [styles.newsRow, pressed && styles.pressed]}
        >
          <View style={styles.newsMeta}>
            <Text style={[typeScale.meta, { color: tokens.textSecondary, flex: 1 }]}>
              {formatShortDateTime(item.updated_at || item.published_at || item.created_at)}
            </Text>
            {item.is_ack_pending ? (
              <Text style={[typeScale.meta, { color: tokens.warning, fontWeight: '600' }]}>Важно</Text>
            ) : null}
          </View>
          <Text numberOfLines={2} style={[typeScale.body, { color: tokens.textPrimary }]}>
            {item.title || 'Объявление'}
          </Text>
          {item.preview ? (
            <Text numberOfLines={2} style={[typeScale.caption, { color: tokens.textSecondary, marginTop: 2 }]}>
              {item.preview}
            </Text>
          ) : null}
        </Pressable>
      )) : (
        <EmptyState tokens={tokens} title="Новых объявлений нет" text="Последние сообщения компании появятся здесь." />
      )}
    </SectionCard>
  );
}

function SectionCard({
  tokens,
  sectionKey,
  actionLabel,
  onAction,
  headerRight,
  children,
}: {
  tokens: FluentTokens;
  sectionKey: DashboardSectionKey;
  actionLabel?: string;
  onAction?: () => void;
  headerRight?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View testID={`dashboard-section-${sectionKey}`} style={[styles.card, { backgroundColor: tokens.panelSolid }]}>
      <View style={styles.sectionHead}>
        <Text numberOfLines={2} style={[typeScale.section, styles.sectionTitleFlexible, { color: tokens.textPrimary }]}>
          {SECTION_META[sectionKey].title}
        </Text>
        {headerRight}
        {actionLabel && onAction ? (
          <Pressable accessibilityRole="button" onPress={onAction} style={styles.sectionAction}>
            <Text style={[typeScale.caption, { color: tokens.accentText, fontWeight: '600' }]}>{actionLabel}</Text>
          </Pressable>
        ) : null}
      </View>
      {children}
    </View>
  );
}

function EmptyState({ tokens, title, text }: { tokens: FluentTokens; title: string; text: string }) {
  return (
    <View style={styles.empty}>
      <Text style={[typeScale.body, { color: tokens.textPrimary }]}>{title}</Text>
      <Text style={[typeScale.caption, { color: tokens.textSecondary, marginTop: 2 }]}>{text}</Text>
    </View>
  );
}

function SkeletonCard({ tokens, height }: { tokens: FluentTokens; height: number }) {
  const pulse = useDashboardPulse();
  const motion = useAnimatedStyle(() => ({ opacity: pulse?.value ?? 1 }));
  return <Animated.View pointerEvents="none" style={[styles.skeleton, { height, backgroundColor: tokens.actionBg }, motion]} />;
}

function RoundButton({
  tokens,
  icon,
  label,
  onPress,
  loading,
}: {
  tokens: FluentTokens;
  icon?: ComponentProps<typeof MaterialCommunityIcons>['name'];
  label: string;
  onPress: () => void;
  loading?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityLabel={label}
      accessibilityRole="button"
      disabled={loading}
      accessibilityState={{ busy: loading, disabled: loading }}
      style={({ pressed }) => [styles.roundButton, pressed && { backgroundColor: tokens.actionHover }]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={tokens.accentText} />
      ) : (
        <MaterialCommunityIcons name={icon || 'refresh'} size={22} color={tokens.textPrimary} />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  scroll: { paddingHorizontal: 10, paddingTop: 6, paddingBottom: 12, gap: 8 },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingTop: 2,
    paddingLeft: 4,
  },
  headerText: { flex: 1, minWidth: 0 },
  profileLink: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 9 },
  profilePhoto: { width: 44, height: 44, borderRadius: 22 },
  compactCustomize: { position: 'absolute', top: 8, right: 8, borderRadius: 22 },
  featuredTask: { gap: 6, marginHorizontal: 16, paddingTop: 2, paddingBottom: 10 },
  actRow: { minHeight: 48, flexDirection: 'row', alignItems: 'center', marginHorizontal: 16, gap: 8, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth },
  sectionNote: { paddingHorizontal: 16, paddingBottom: 8 },
  reason: { alignSelf: 'flex-start', maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: 5, paddingVertical: 5, paddingHorizontal: 9, borderRadius: 12 },
  featuredFooter: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10 },
  taskAuthor: { flexDirection: 'row', alignItems: 'center', flexGrow: 1, flexBasis: 145, gap: 8 },
  authorAvatar: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  openTask: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, minHeight: 44, borderRadius: 14, maxWidth: '100%' },
  greeting: { borderRadius: 20, overflow: 'hidden', paddingHorizontal: 14, paddingTop: 10, paddingBottom: 4 },
  greetingText: { gap: 2 },
  summaryRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 6, minHeight: 44 },
  absenceAction: { minHeight: 44, justifyContent: 'center', maxWidth: '100%' },
  absenceBadge: { flexDirection: 'row', alignItems: 'center', paddingLeft: 9, paddingRight: 4, paddingVertical: 5, borderRadius: 10, backgroundColor: '#0a284def' },
  absenceLabel: { color: '#fff', fontSize: 13, lineHeight: 18, fontWeight: '700', flexShrink: 1 },
  welcome: { ...heading, fontSize: 20, lineHeight: 26, color: '#fff', textShadowColor: '#122b49', textShadowRadius: 5 },
  summary: { backgroundColor: '#071f42bb', color: '#fff', fontSize: 13, lineHeight: 18, paddingVertical: 5, paddingHorizontal: 9, borderRadius: 10, fontWeight: '700' },
  roundButton: {
    width: 44,
    height: 44,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  quickTile: { alignItems: 'center', gap: 3, minWidth: 0 },
  quickTileQuarter: { flexBasis: '23%', flexGrow: 1 },
  quickTileHalf: { flexBasis: '47%', flexGrow: 1 },
  quickShine: { position: 'absolute', top: 1, left: 3, right: 3, height: 17, borderRadius: 13, backgroundColor: '#ffffff19' },
  quickIconBox: {
    borderTopWidth: 1,
    borderTopColor: '#ffffff55',
    borderBottomWidth: 3,
    borderBottomColor: '#06143442',
    width: 44,
    height: 44,
    borderRadius: 15,
    elevation: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickLabel: { fontFamily: 'Manrope', fontSize: 13, lineHeight: 19, fontWeight: '700' },
  card: {
    ...raised,
    overflow: 'hidden',
    paddingBottom: 6,
  },
  sectionHead: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    marginTop: 4,
  },
  sectionTitleFlexible: { flex: 1, minWidth: 0 },
  sectionAction: { minHeight: 44, minWidth: 44, alignItems: 'flex-end', justifyContent: 'center', flexShrink: 0 },
  row: {
    minHeight: 54,
    paddingVertical: 6,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowTile: {
    width: 40,
    height: 40,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowText: { flex: 1, minWidth: 0 },
  countChip: {
    minWidth: 28,
    minHeight: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  calm: {
    minHeight: 48,
    borderRadius: radius.card,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  calmText: { fontWeight: '600', fontSize: 14 },
  statsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    paddingBottom: 6,
  },
  statTile: {
    borderWidth: 1,
    borderBottomWidth: 2,
    elevation: 2,
    shadowColor: '#081a30',
    flexBasis: 0,
    flexGrow: 1,
    maxWidth: '100%',
    borderRadius: radius.control,
    paddingVertical: 8,
    paddingHorizontal: 10,
  },
  offlineTop: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 8 },
  offlineLink: { flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 6, paddingHorizontal: 12 },
  offlineLinkText: { fontSize: 14, flex: 1, fontWeight: '600' },
  errorBox: { borderRadius: radius.control, padding: 10 },
  errorText: { fontWeight: '600' },
  newsRow: { paddingVertical: 8, paddingHorizontal: 16, gap: 2 },
  newsMeta: { flexDirection: 'row', alignItems: 'center', marginBottom: 2, gap: 8 },
  empty: { padding: 16, gap: 2 },
  skeleton: { borderRadius: radius.control, marginHorizontal: 16, marginVertical: 8 },
  pressed: { opacity: 0.76 },
});

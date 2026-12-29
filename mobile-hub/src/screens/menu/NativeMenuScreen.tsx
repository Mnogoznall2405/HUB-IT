import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { router } from 'expo-router';
import { memo, useMemo, useState } from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import { SafeAreaView } from 'react-native-safe-area-context';
import { HUB_WEB_ORIGIN } from '../../api/config';
import { useAuth } from '../../auth/AuthContext';
import { HubConnectionInline } from '../../components/layout/HubConnectionHeader';
import { Cover, IconBlock } from '../../components/ui/WorkspaceVisuals';
import {
  getAccountDisplayName,
  getAccountInitials,
  getAccountSubtitle,
} from '../../dashboard/dashboardFormat';
import { HomePinsStatus } from '../../dashboard/HomePins';
import {
  assistantTab,
  canAccessAdminArea,
  canAccessNavigationItem,
  getVisibleNavigationItems,
  type MobileNavItem,
  type NavIconName,
} from '../../navigation/mobileNavItems';
import { openNativeNotifications, openPortalPath } from '../../navigation/moduleRegistry';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { usePreferences } from '../../preferences/PreferencesContext';
import { heading, ink, raised, useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import { formatMobileUpdateSize } from '../../updates/mobileUpdate';
import {
  hasPendingMobileUpdate,
  useMobileUpdater,
  type MobileUpdaterState,
} from '../../updates/useMobileUpdater';

type MenuRowProps = {
  testID: string;
  label: string;
  accessibilityLabel?: string;
  icon: NavIconName;
  iconColor: string;
  iconBackground: string;
  tokens: FluentTokens;
  onPress: () => void;
  danger?: boolean;
  hasTrailingAction?: boolean;
};

const MENU_ICON_TONES = [
  { foreground: '#4aa3ff', background: 'rgba(74, 163, 255, 0.18)' },
  { foreground: '#ff9f1a', background: 'rgba(255, 159, 26, 0.18)' },
  { foreground: '#7f6df2', background: 'rgba(127, 109, 242, 0.18)' },
  { foreground: '#36b37e', background: 'rgba(54, 179, 126, 0.18)' },
  { foreground: '#ef5b70', background: 'rgba(239, 91, 112, 0.18)' },
  { foreground: '#22a6c7', background: 'rgba(34, 166, 199, 0.18)' },
] as const;

function resolveAvatarUrl(value: string | null | undefined): string | null {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('/')) return `${HUB_WEB_ORIGIN}${raw}`;
  return raw;
}

function toneForPath(path: string) {
  let hash = 0;
  for (let index = 0; index < path.length; index += 1) hash += path.charCodeAt(index);
  return MENU_ICON_TONES[hash % MENU_ICON_TONES.length];
}

export function NativeMenuScreen() {
  const { user, hasPermission, logout, offlineMode } = useAuth();
  const [search, setSearch] = useState('');
  const query = search.trim().toLocaleLowerCase('ru');
  const { preferences, homePins } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const bottomInset = useNativeBottomNavInset();
  const sections = useMemo(() => {
    const visible = getVisibleNavigationItems({ user, hasPermission });
    const main = visible.filter(item => item.group === 'main');
    const tools = visible.filter(item => item.group === 'tools')
      .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    return { visible, main, tools };
  }, [user, hasPermission]);
  const matches = (item: MobileNavItem) => (
    `${item.label} ${item.shortLabel}${item.path === '/my-files' ? ' мой диск' : ''}`.toLocaleLowerCase('ru').includes(query)
  );
  const showAssistant = query && matches(assistantTab) && canAccessNavigationItem(assistantTab, { user, hasPermission });
  const showProfile = !query || 'профиль'.includes(query);
  const showLogout = !query || 'выйти из аккаунта'.includes(query);
  const workItems = query ? sections.main.filter(matches) : sections.main;
  const toolItems = query ? sections.tools.filter(matches) : sections.tools;
  const { width: menuWidth, fontScale: menuFontScale } = useWindowLayout();
  const offlineCompact = menuWidth / Math.max(menuFontScale, 1) < 260;
  const canPin = Boolean(homePins) && hasPermission('dashboard.read');
  const showAdminArea = canAccessAdminArea({ user, hasPermission });
  const avatarUrl = resolveAvatarUrl(user?.avatar_url);
  const showOffline = !query || 'офлайн-данные автономная работа очередь отправки без сети синхронизация кэш'.includes(query);
  const showSettings = !query || 'настройки'.includes(query);
  const showEvents = (!query || 'события уведомления'.includes(query))
    && ['dashboard.read', 'tasks.read', 'chat.read', 'mail.access'].some((key) => hasPermission(key));
  const showAdmin = showAdminArea && (!query || 'администрирование'.includes(query));
  const noResults = !showProfile && !showLogout && !showAssistant && !showEvents && !showOffline && !showSettings && !showAdmin && !workItems.length && !toolItems.length;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: tokens.pageBg }]} edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingBottom: bottomInset + 18 }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {showProfile ? <Pressable
          testID="mobile-menu-profile-card"
          onPress={() => router.push('/(shell)/menu/profile' as never)}
          accessibilityRole="button"
          accessibilityLabel={`Открыть профиль: ${getAccountDisplayName(user)}`}
          accessibilityHint="Открывает данные учётной записи и фотографию профиля"
          style={({ pressed }) => [styles.profileHero, pressed && styles.pressed]}
        >
          <Cover />
          <View style={[StyleSheet.absoluteFill, { backgroundColor: '#09244159' }]} />
          <View style={[styles.avatarShell, { borderColor: '#ffffff99' }]}>
            {avatarUrl ? (
              <Image source={{ uri: avatarUrl }} style={styles.avatarImage} />
            ) : (
              <View style={[styles.avatar, { backgroundColor: tokens.primary }]}>
                <Text allowFontScaling={false} accessible={false} style={styles.avatarText}>{getAccountInitials(user)}</Text>
              </View>
            )}
            <View style={[styles.cameraBadge, { backgroundColor: tokens.primary, borderColor: tokens.pageBg }]}>
              <MaterialCommunityIcons name="camera-outline" size={19} color="#fff" />
            </View>
          </View>
          <View style={styles.profileDetails}>
            <Text style={[styles.profileName, { color: '#fff' }]}>
              {getAccountDisplayName(user)}
            </Text>
            <Text style={[styles.profileUsername, { color: '#e5f1ff' }]}>
              @{String(user?.username || 'hub').replace(/^@/, '')}
            </Text>
            <Text style={[styles.profileSub, { color: '#fff' }]}>
              {getAccountSubtitle(user)}
            </Text>
            <HubConnectionInline showHub style={[styles.connectionStatus, { backgroundColor: tokens.panelSolid }]} />
          </View>
        </Pressable> : null}

        <View style={styles.find}>
          <View style={[styles.search, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}>
            <MaterialCommunityIcons name="magnify" size={22} color={tokens.iconMuted} />
            <TextInput
              value={search}
              onChangeText={setSearch}
              placeholder="Поиск по меню"
              placeholderTextColor={tokens.textSecondary}
              accessibilityLabel="Поиск по меню"
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
              style={[styles.searchInput, { color: tokens.textPrimary }]}
            />
            {search ? (
              <Pressable accessibilityRole="button" accessibilityLabel="Очистить поиск" onPress={() => setSearch('')} style={styles.clear}>
                <MaterialCommunityIcons name="close-circle" size={21} color={tokens.iconMuted} />
              </Pressable>
            ) : null}
          </View>
          {!query || showEvents ? (
            <View style={styles.shortcuts}>
              {showEvents ? <Pressable accessibilityRole="button" accessibilityLabel="Центр уведомлений" onPress={openNativeNotifications} style={[styles.shortcut, { backgroundColor: tokens.panelSolid }]}>
                <IconBlock icon="bell-outline" color={ink.coral} />
                <Text style={[styles.shortLabel, { color: tokens.textPrimary }]}>События</Text>
              </Pressable> : null}
              {!query && sections.visible.some(item => item.path === '/my-files') ? (
                <Pressable accessibilityRole="button" onPress={() => openPortalPath('/my-files')} style={[styles.shortcut, { backgroundColor: tokens.panelSolid }]}>
                  <IconBlock icon="folder-open-outline" color={ink.blue} />
                  <Text style={[styles.shortLabel, { color: tokens.textPrimary }]}>Мой диск</Text>
                </Pressable>
              ) : null}
              {!query ? <Pressable accessibilityRole="button" accessibilityLabel="Быстрый переход к настройкам" onPress={() => router.push('/(shell)/menu/settings' as never)} style={[styles.shortcut, { backgroundColor: tokens.panelSolid }]}>
                <IconBlock icon="cog-outline" color={ink.slate} />
                <Text style={[styles.shortLabel, { color: tokens.textPrimary }]}>Настройки</Text>
              </Pressable> : null}
            </View>
          ) : null}
          <HomePinsStatus tokens={tokens} />
          {showOffline ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Офлайн-данные и очередь отправки"
              onPress={() => router.push({ pathname: '/(shell)/menu/settings/app', params: { section: 'offline' } } as never)}
              style={({ pressed }) => [styles.offline, { backgroundColor: tokens.panelSolid, borderColor: tokens.selectedBorder }, pressed && styles.pressed]}
            >
              <View style={[styles.offlineTile, { backgroundColor: tokens.accentSoft }]}>
                <MaterialCommunityIcons name={offlineMode ? 'cloud-off-outline' : 'cloud-download-outline'} color={tokens.accentText} size={22} />
              </View>
              <View style={styles.profileDetails}>
                <Text style={[styles.offlineTitle, { color: tokens.textPrimary }]}>Офлайн-данные</Text>
                <Text style={[styles.profileSub, { color: tokens.textSecondary }]}>
                  {offlineMode ? 'Сохранённые разделы и очередь' : 'Подготовить для работы без сети'}
                </Text>
              </View>
              {!offlineCompact ? <MaterialCommunityIcons name="chevron-right" size={21} color={tokens.iconMuted} /> : null}
            </Pressable>
          ) : null}
          {!query && canPin && sections.visible.some((item) => item.path !== '/dashboard') ? (
            <Text style={[styles.pinHint, { color: tokens.textSecondary }]}>Звезда закрепляет раздел на главной.</Text>
          ) : null}
          {noResults ? <Text accessibilityLiveRegion="polite" style={[styles.profileSub, { color: tokens.textSecondary }]}>Раздел не найден. Попробуйте другое название.</Text> : null}
        </View>
        {workItems.length || showAssistant ? (
          <MenuSection title="Работа" tokens={tokens}>
            {showAssistant ? <ModuleRow item={assistantTab} tokens={tokens} canPin={false} /> : null}
            {workItems.map((item) => <ModuleRow key={item.path} item={item} tokens={tokens} canPin={canPin} />)}
          </MenuSection>
        ) : null}

        {toolItems.length ? (
          <MenuSection title="Инструменты" tokens={tokens}>
            {toolItems.map((item) => <ModuleRow key={item.path} item={item} tokens={tokens} canPin={canPin} />)}
          </MenuSection>
        ) : null}

        {showSettings || showAdmin ? <MenuSection title="Аккаунт" tokens={tokens}>
          {showSettings ? <MenuRow
            testID="mobile-menu-action-settings"
            label="Настройки"
            accessibilityLabel="Открыть настройки"
            icon="cog-outline"
            iconColor="#ff9f1a"
            iconBackground="rgba(255, 159, 26, 0.18)"
            tokens={tokens}
            onPress={() => router.push('/(shell)/menu/settings' as never)}
          /> : null}
          {showAdmin ? (
            <MenuRow
              testID="mobile-menu-action-admin"
              label="Администрирование"
              accessibilityLabel="Открыть администрирование"
              icon="shield-account-outline"
              iconColor="#7f6df2"
              iconBackground="rgba(127, 109, 242, 0.18)"
              tokens={tokens}
              onPress={() => router.push('/(shell)/menu/admin' as never)}
            />
          ) : null}
        </MenuSection> : null}

        {showLogout ? <MenuSection title="Система" tokens={tokens}>
          {!query ? <MenuUpdateStatus tokens={tokens} /> : null}
          <MenuRow
            testID="mobile-menu-action-logout"
            label="Выйти из аккаунта"
            accessibilityLabel="Выйти из аккаунта"
            icon="logout"
            iconColor={tokens.error}
            iconBackground={tokens.scheme === 'dark' ? 'rgba(255, 153, 164, 0.14)' : 'rgba(197, 15, 31, 0.10)'}
            tokens={tokens}
            danger
            onPress={() => {
              void logout().finally(() => router.replace('/(auth)/login'));
            }}
          />
        </MenuSection> : null}
      </ScrollView>
    </SafeAreaView>
  );
}

function MenuUpdateStatus({ tokens }: { tokens: FluentTokens }) {
  const updater = useMobileUpdater();
  return <MobileUpdateMenuRow updater={updater} tokens={tokens} />;
}

export function MobileUpdateMenuRow({
  updater,
  tokens,
}: {
  updater: ReturnType<typeof useMobileUpdater>;
  tokens: FluentTokens;
}) {
  const { state } = updater;
  const { width, fontScale } = useWindowLayout();
  const narrow = width / Math.max(1, fontScale) < 340;
  const visible = hasPendingMobileUpdate(state) && [
    'available',
    'downloading',
    'paused',
    'verifying',
    'ready',
    'installing',
    'error',
  ].includes(state.status);
  if (!visible || !state.feed) return null;

  const busy = state.status === 'downloading' || state.status === 'verifying' || state.status === 'installing';
  const action = state.canOpenInstallerSettings
    ? 'Разрешить'
    : state.status === 'paused'
      ? 'Продолжить'
      : state.status === 'ready' ? 'Установить' : state.status === 'error' ? 'Повторить' : 'Обновить';
  const subtitle = updateMenuSubtitle(state);
  const showProgress = state.status === 'downloading' || state.status === 'paused' || state.status === 'verifying';

  return (
    <Pressable
      testID="mobile-menu-update"
      accessibilityRole="button"
      accessibilityLabel={`${action}. HUB-IT ${state.feed.version}. ${subtitle}`}
      accessibilityState={{ busy, disabled: busy }}
      disabled={busy}
      onPress={() => {
        if (state.canOpenInstallerSettings) void updater.openInstallerSettings();
        // "Повторить" after a failed check must re-fetch the feed: installing
        // `state.feed` here would deploy the stale cached version.
        else if (state.status === 'error') void updater.checkForUpdate();
        else void updater.installUpdate();
      }}
      style={({ pressed }) => [
        styles.updateRow,
        narrow && styles.updateRowNarrow,
        pressed && { backgroundColor: tokens.actionHover },
      ]}
    >
      <View style={[styles.updateMain, !narrow && styles.updateMainFill]}>
        <View style={[styles.rowIcon, { backgroundColor: tokens.accentSoft }]}>
          <MaterialCommunityIcons name="cellphone-arrow-down" size={23} color={tokens.accentText} />
        </View>
        <View style={styles.updateBody}>
          <Text style={[styles.updateTitle, { color: tokens.textPrimary }]}>Обновление HUB-IT</Text>
          <Text style={[styles.updateSubtitle, { color: tokens.textSecondary }]}>{subtitle}</Text>
          {showProgress ? (
            <View
              testID="mobile-menu-update-progress"
              accessibilityLabel={state.status === 'verifying' ? 'Проверка APK' : 'Загрузка обновления'}
              accessible
              accessibilityRole="progressbar"
              accessibilityValue={{ min: 0, max: 100, now: Math.floor(state.progress * 100) }}
              style={[styles.updateTrack, { backgroundColor: tokens.actionBg }]}
            >
              <View style={[styles.updateValue, { backgroundColor: tokens.primary, width: `${Math.floor(state.progress * 100)}%` }]} />
            </View>
          ) : null}
        </View>
      </View>
      {busy ? (
        <View style={styles.updateBusySlot}>
          <ActivityIndicator testID="mobile-menu-update-spinner" size="small" color={tokens.accentText} />
        </View>
      ) : (
        <View style={[styles.updateAction, { backgroundColor: tokens.accentSoft }]}>
          <Text style={[styles.updateActionText, { color: tokens.accentText }]}>{action}</Text>
        </View>
      )}
    </Pressable>
  );
}

function updateMenuSubtitle(state: MobileUpdaterState): string {
  if (!state.feed) return state.message;
  if (state.status === 'downloading' || state.status === 'paused' || state.status === 'verifying') {
    const written = formatMobileUpdateSize(state.bytesWritten) || '0 МБ';
    const total = formatMobileUpdateSize(state.totalBytes || state.feed.sizeBytes);
    const base = `${Math.floor(state.progress * 100)}% · ${written} из ${total}`;
    if (state.status === 'verifying') return `Проверка APK · ${base}`;
    if (state.backgroundState === 'queued') return `В очереди Android · ${base}`;
    if (state.backgroundState === 'running') return `Фоновая загрузка · ${base}`;
    return base;
  }
  if (state.status === 'installing') return 'Открываем системный установщик Android';
  if (state.status === 'ready') return `Версия ${state.feed.version} уже скачана`;
  if (state.status === 'error') return state.message;
  return `Версия ${state.feed.version} · ${formatMobileUpdateSize(state.feed.sizeBytes)}`;
}

const ModuleRow = memo(function ModuleRow({ item, tokens, canPin }: { item: MobileNavItem; tokens: FluentTokens; canPin: boolean }) {
  const tone = toneForPath(item.path);
  const { homePins: pins } = usePreferences();
  const pinnable = item.path !== '/dashboard' && canPin;
  const row = (
    <MenuRow
      testID={`mobile-menu-item-${item.path.replace(/^\//, '')}`}
      label={item.label}
      accessibilityLabel={`Открыть ${item.label}`}
      icon={item.icon}
      iconColor={tone.foreground}
      iconBackground={tone.background}
      tokens={tokens}
      onPress={() => openPortalPath(item.path)}
      hasTrailingAction={pinnable}
    />
  );
  if (!pinnable || !pins) return row;
  const checked = pins.paths.includes(item.path);
  const disabled = pins.status !== 'ready';
  return (
    <View style={styles.moduleRow}>
      {row}
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={`На главной: ${item.label}`}
        accessibilityState={{ checked, disabled, busy: pins.status === 'saving' }}
        disabled={disabled}
        onPress={() => pins.save(checked ? pins.paths.filter((path) => path !== item.path) : [...pins.paths, item.path])}
        style={({ pressed }) => [styles.pinButton, { opacity: disabled ? 0.38 : 1 }, pressed && styles.pressed]}
      >
        <MaterialCommunityIcons
          name={checked ? 'star' : 'star-outline'}
          size={23}
          color={checked ? (tokens.accentText) : tokens.iconMuted}
        />
      </Pressable>
    </View>
  );
});

function MenuSection({
  title,
  tokens,
  children,
}: {
  title: string;
  tokens: FluentTokens;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={[styles.sectionTitle, { color: tokens.textSecondary }]}>{title}</Text>
      <View style={[styles.sectionCard, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
        {children}
      </View>
    </View>
  );
}

function MenuRow({
  testID,
  label,
  accessibilityLabel,
  icon,
  iconColor,
  iconBackground,
  tokens,
  onPress,
  danger = false,
  hasTrailingAction = false,
}: MenuRowProps) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel || label}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        hasTrailingAction && styles.rowFill,
        pressed && { backgroundColor: tokens.actionHover },
      ]}
    >
      <View style={[styles.rowIcon, { backgroundColor: iconBackground }]}>
        <MaterialCommunityIcons name={icon} size={23} color={iconColor} />
      </View>
      <Text style={[styles.rowLabel, { color: danger ? tokens.error : tokens.textPrimary }]}>
        {label}
      </Text>
      {!danger && !hasTrailingAction ? <MaterialCommunityIcons name="chevron-right" size={21} color={tokens.iconMuted} /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  scroll: { paddingHorizontal: 10, paddingTop: 8, gap: 10 },
  shortcuts: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  shortcut: { ...raised, flex: 1, minWidth: 82, paddingVertical: 8, paddingHorizontal: 3, alignItems: 'center', gap: 4 },
  shortLabel: { fontFamily: 'Manrope', fontWeight: '700', fontSize: 13, textAlign: 'center' },
  pressed: { opacity: 0.82 },
  find: { gap: 8 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 12, minHeight: 48, borderWidth: 1, borderRadius: 14 },
  searchInput: { flex: 1, minWidth: 0, minHeight: 46, paddingVertical: 8, fontSize: 16 },
  clear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  offline: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 18, borderWidth: 1 },
  offlineTile: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  offlineTitle: { fontSize: 16, lineHeight: 21, fontWeight: '800' },
  profileHero: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, overflow: 'hidden', borderRadius: 23 },
  profileDetails: { flex: 1, minWidth: 0 },
  avatarShell: {
    width: 58,
    height: 58,
    borderRadius: 29,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatar: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' },
  avatarImage: { width: 52, height: 52, borderRadius: 26 },
  avatarText: { color: '#fff', fontWeight: '900', fontSize: 19, marginBottom: 5 },
  cameraBadge: {
    position: 'absolute',
    right: -4,
    bottom: -4,
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileName: { ...heading, fontSize: 20, lineHeight: 26 },
  profileUsername: { marginTop: 3, fontSize: 14, lineHeight: 18, fontWeight: '600' },
  profileSub: { marginTop: 4, fontSize: 13, lineHeight: 18 },
  connectionStatus: { alignSelf: 'flex-start', marginTop: 7, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 12 },
  section: { gap: 4 },
  sectionTitle: {
    ...heading, paddingHorizontal: 2, fontSize: 17, lineHeight: 24,
  },
  sectionCard: { ...raised, overflow: 'hidden', paddingVertical: 5 },
  row: {
    minHeight: 52,
    paddingHorizontal: 12,
    paddingVertical: 7,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 13,
  },
  rowIcon: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  rowLabel: { flex: 1, minWidth: 0, fontSize: 16, lineHeight: 21, fontWeight: '700' },
  rowFill: { flex: 1, minWidth: 0 },
  moduleRow: { flexDirection: 'row', alignItems: 'center' },
  pinButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: 6 },
  pinHint: { paddingHorizontal: 8, fontSize: 12, lineHeight: 16 },
  updateRow: {
    minHeight: 68,
    paddingHorizontal: 14,
    paddingVertical: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 13,
  },
  updateRowNarrow: { flexDirection: 'column', alignItems: 'stretch' },
  updateMain: { flexDirection: 'row', alignItems: 'center', gap: 13, minWidth: 0 },
  updateMainFill: { flex: 1 },
  updateBusySlot: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  updatePressed: { transform: [{ scale: 0.96 }] },
  updateBody: { flex: 1, minWidth: 0, gap: 2 },
  updateTitle: { fontSize: 15, lineHeight: 20, fontWeight: '800' },
  updateSubtitle: { fontSize: 12, lineHeight: 16 },
  updateTrack: { height: 4, marginTop: 5, borderRadius: 2, overflow: 'hidden' },
  updateValue: { height: 4, borderRadius: 2 },
  updateAction: { minHeight: 44, borderRadius: 10, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  updateActionText: { fontSize: 12, fontWeight: '800' },
});

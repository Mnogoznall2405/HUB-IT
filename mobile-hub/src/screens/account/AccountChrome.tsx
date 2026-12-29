import { NativeModal as Modal } from '../../components/ui/NativeModal';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Children, useState, useContext, type ComponentProps, type ReactElement, type ReactNode, type Ref } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import { SafeAreaView, SafeAreaInsetsContext, initialWindowMetrics } from 'react-native-safe-area-context';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { useBottomNavHidden } from '../../navigation/bottomNavVisibility';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { heading, raised, type FluentTokens } from '../../theme/workspaceTokens';
import { IconBlock } from '../../components/ui/WorkspaceVisuals';
import { chatKeyboardAvoidingProps } from '../../chat/chatKeyboard';

export function AccountScreenScaffold({
  title,
  onBack,
  tokens,
  children,
  rightAction,
  refreshing = false,
  onRefresh,
  scroll = true,
  scrollRef,
  onScroll,
  fillViewport = false,
  footer,
  includeBottomNav,
  contentUnderNav = false,
  backTestID = 'account-header-back',
  subtitle,
  backIcon,
}: {
  title: string | ReactElement;
  onBack?: () => void;
  tokens: FluentTokens;
  children: ReactNode;
  rightAction?: ReactNode;
  refreshing?: boolean;
  onRefresh?: () => void;
  scroll?: boolean;
  scrollRef?: Ref<ScrollView>;
  onScroll?: ComponentProps<typeof ScrollView>['onScroll'];
  fillViewport?: boolean;
  footer?: ReactNode;
  includeBottomNav?: boolean;
  /** Lets inner content reach the screen edge beneath the floating bar —
      the owning list must reserve the nav inset itself. */
  contentUnderNav?: boolean;
  backTestID?: string;
  /** Optional status line under the title; other screens render unchanged. */
  subtitle?: string;
  /** Optional close (X) icon instead of the back arrow. */
  backIcon?: 'close';
}) {
  const navHidden = useBottomNavHidden();
  const navInset = useNativeBottomNavInset();
  const safeInsets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const reserveNav = includeBottomNav ?? !navHidden;
  const { isVisible: keyboardVisible } = useKeyboardState();
  const bottomInset = scroll && keyboardVisible ? 0 : reserveNav ? navInset : (safeInsets?.bottom || 0);
  // Full-height lists already include the system inset and floating bar in their scroll padding.
  const body = (
    <View style={[styles.body, contentUnderNav ? styles.listBody : { paddingBottom: bottomInset + 12 }]}>
      {children}
    </View>
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: tokens.pageBg }]} edges={['top', 'left', 'right']}>
      <View style={[styles.header, { borderBottomColor: tokens.borderSoft, backgroundColor: tokens.headerBandBg }]}>
        {onBack ? (
          <Pressable
            onPress={onBack}
            accessibilityRole="button"
            accessibilityLabel="Назад"
            style={styles.backButton}
            testID={backTestID}
          >
            <MaterialCommunityIcons name={backIcon === 'close' ? 'close' : 'arrow-left'} size={22} color={tokens.textPrimary} />
          </Pressable>
        ) : <View style={{ width: 12 }} />}
        <View style={styles.headerTitleWrap}>
          {typeof title === 'string' ? (
            <Text accessibilityRole="header" style={[styles.headerTitle, { color: tokens.textPrimary }]}>{title}</Text>
          ) : title}
          {subtitle ? <Text accessibilityLiveRegion="polite" style={[styles.headerSubtitle, { color: tokens.textSecondary }]}>{subtitle}</Text> : null}
        </View>
        {rightAction ? <View style={styles.headerRight}>{rightAction}</View> : null}
      </View>
      {scroll ? (
        <KeyboardAvoidingView
          testID="account-keyboard-avoiding-host"
          style={styles.flex}
          {...chatKeyboardAvoidingProps()}
        >
          <ScrollView
            ref={scrollRef}
            onScroll={onScroll}
            scrollEventThrottle={onScroll ? 100 : undefined}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={[styles.scroll, fillViewport && { flexGrow: 1 }, { paddingBottom: footer ? 12 : bottomInset + 12 }]}
            refreshControl={onRefresh ? (
              <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={tokens.primary} />
            ) : undefined}
          >
            {children}
          </ScrollView>
          {footer ? <View style={{ paddingHorizontal: 12, paddingTop: 8, paddingBottom: bottomInset + 8, backgroundColor: tokens.panelSolid }}>{footer}</View> : null}
        </KeyboardAvoidingView>
      ) : body}
    </SafeAreaView>
  );
}

export function AccountSubpage({ visible, title, tokens, onClose, children, footer, scroll = true }: {
  visible: boolean;
  scroll?: boolean;
  title: string;
  tokens: FluentTokens;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  if (!visible) return null;
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <AccountScreenScaffold title={title} tokens={tokens} onBack={onClose} footer={footer} scroll={scroll} includeBottomNav={false} backTestID="account-subpage-back">
        {children}
      </AccountScreenScaffold>
    </Modal>
  );
}

export function AccountSectionCard({ tokens, title, icon, description, children, collapsible = false, summary }: {
  tokens: FluentTokens;
  title?: string;
  icon?: ComponentProps<typeof MaterialCommunityIcons>['name'];
  description?: string;
  children: ReactNode;
  collapsible?: boolean;
  summary?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View style={[styles.card, collapsible && !expanded ? { paddingVertical: 2 } : undefined, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
      {collapsible ? (
        <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityHint={expanded ? undefined : summary} accessibilityState={{ expanded }} onPress={() => setExpanded(!expanded)} style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          {icon ? <IconBlock icon={icon} size={32} /> : null}
          <Text style={[styles.cardTitle, { flex: 1, color: tokens.textPrimary }]}>{title}</Text>
          {!expanded && summary ? (
            <Text numberOfLines={2} style={[styles.cardSummary, { color: tokens.textSecondary }]}>{summary}</Text>
          ) : null}
          <MaterialCommunityIcons name={expanded ? 'chevron-up' : 'chevron-down'} size={22} color={tokens.iconMuted} />
        </Pressable>
      ) : title ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          {icon ? <IconBlock icon={icon} size={36} /> : null}
          <Text accessibilityRole="header" style={[styles.cardTitle, { flex: 1, color: tokens.textPrimary }]}>{title}</Text>
        </View>
      ) : null}
      {!collapsible || expanded ? <>
        {description ? <Text style={[styles.cardDescription, { color: tokens.textSecondary }]}>{description}</Text> : null}
        <View style={title || description ? styles.cardBody : undefined}>{children}</View>
      </> : null}
    </View>
  );
}

export function AccountActionRow({
  tokens,
  icon,
  label,
  subtitle,
  onPress,
  danger,
  testID,
}: {
  tokens: FluentTokens;
  icon?: ComponentProps<typeof MaterialCommunityIcons>['name'];
  label: string;
  subtitle?: string;
  onPress: () => void;
  danger?: boolean;
  testID?: string;
}) {
  const color = danger ? tokens.error : tokens.textPrimary;
  return (
    <Pressable testID={testID} onPress={onPress} accessibilityRole="button" accessibilityLabel={label} style={styles.row}>
      {icon ? (
        <MaterialCommunityIcons name={icon} size={22} color={danger ? tokens.error : tokens.iconMuted} />
      ) : null}
      <View style={styles.rowText}>
        <Text style={[styles.rowLabel, { color }]}>{label}</Text>
        {subtitle ? <Text style={[styles.rowSub, { color: tokens.textSecondary }]}>{subtitle}</Text> : null}
      </View>
      <MaterialCommunityIcons name="chevron-right" size={20} color={tokens.iconMuted} />
    </Pressable>
  );
}

export function AccountNavGroup({ tokens, title, children }: {
  tokens: FluentTokens;
  title?: string;
  children: ReactNode;
}) {
  const { width, fontScale } = useWindowLayout();
  const items = Children.toArray(children);
  const twoColumns = items.length > 1 && width >= 760 * Math.max(1, fontScale);
  return (
    <View style={styles.navGroup}>
      {title ? (
        <Text accessibilityRole="header" style={[styles.navGroupTitle, { color: tokens.textPrimary }]}>{title}</Text>
      ) : null}
      <View style={[styles.navGroupCard, twoColumns && styles.columns, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
        {twoColumns ? Children.map(items, item => <View style={styles.column}>{item}</View>) : children}
      </View>
    </View>
  );
}

export function AccountNavRow({
  tokens,
  icon,
  iconColor,
  iconBackground,
  label,
  subtitle,
  onPress,
  danger,
  testID,
}: {
  tokens: FluentTokens;
  icon?: ComponentProps<typeof MaterialCommunityIcons>['name'];
  iconColor?: string;
  iconBackground?: string;
  label: string;
  subtitle?: string;
  onPress: () => void;
  danger?: boolean;
  testID?: string;
}) {
  const tint = danger ? tokens.error : iconColor || tokens.primary;
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.navRow, pressed && { backgroundColor: tokens.actionHover }]}
    >
      {icon ? (
        <View style={[styles.navRowIcon, { backgroundColor: iconBackground || tokens.accentSoft }]}>
          <MaterialCommunityIcons name={icon} size={22} color={tint} />
        </View>
      ) : null}
      <View style={styles.rowText}>
        <Text style={[styles.navRowLabel, { color: danger ? tokens.error : tokens.textPrimary }]}>{label}</Text>
        {subtitle ? <Text style={[styles.rowSub, { color: tokens.textSecondary }]}>{subtitle}</Text> : null}
      </View>
      <MaterialCommunityIcons name="chevron-right" size={21} color={tokens.iconMuted} />
    </Pressable>
  );
}

export function AccountField({
  tokens,
  label,
  value,
}: {
  tokens: FluentTokens;
  label: string;
  value: string;
}) {
  return (
    <View style={styles.field}>
      <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>{label}</Text>
      <Text style={[styles.fieldValue, { color: tokens.textPrimary }]}>{value || '—'}</Text>
    </View>
  );
}

export function AccountStatusText({
  tokens,
  error,
  message,
}: {
  tokens: FluentTokens;
  error?: string;
  message?: string;
}) {
  if (error) return <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={[styles.status, { color: tokens.error }]}>{error}</Text>;
  if (message) return <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={[styles.status, { color: tokens.success }]}>{message}</Text>;
  return null;
}

export function AccountPrimaryButton({
  tokens,
  label,
  onPress,
  disabled,
  loading = false,
  danger,
  testID,
}: {
  tokens: FluentTokens;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  loading?: boolean;
  danger?: boolean;
  testID?: string;
}) {
  const blocked = Boolean(disabled || loading);
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={blocked}
      accessibilityRole="button"
      accessibilityState={{ disabled: blocked, busy: loading }}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: danger ? tokens.error : tokens.primary,
          opacity: disabled && !loading ? 0.55 : pressed ? 0.88 : 1,
          transform: [{ scale: pressed && !blocked ? 0.96 : 1 }],
        },
      ]}
    >
      {loading ? <ActivityIndicator size="small" color={tokens.onPrimary} /> : <Text style={[styles.buttonLabel, { color: tokens.onPrimary }]}>{label}</Text>}
    </Pressable>
  );
}

export function AccountSecondaryButton({
  tokens,
  label,
  onPress,
  disabled,
  loading = false,
  danger,
  testID,
}: {
  tokens: FluentTokens;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  loading?: boolean;
  danger?: boolean;
  testID?: string;
}) {
  const blocked = Boolean(disabled || loading);
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={blocked}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: blocked, busy: loading }}
      style={({ pressed }) => [
        styles.button,
        styles.buttonSecondary,
        {
          borderColor: danger ? tokens.error : tokens.border,
          opacity: disabled && !loading ? 0.55 : pressed ? 0.88 : 1,
          transform: [{ scale: pressed && !blocked ? 0.96 : 1 }],
        },
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={danger ? tokens.error : tokens.textPrimary} />
      ) : (
        <Text style={[styles.buttonSecondaryLabel, { color: danger ? tokens.error : tokens.textPrimary }]}>{label}</Text>
      )}
    </Pressable>
  );
}

export function AccountLoading({ tokens }: { tokens: FluentTokens }) {
  return (
    <View style={styles.loading}>
      <ActivityIndicator color={tokens.accentText} />
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  header: {
    minHeight: 50,
    paddingVertical: 3,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 4,
  },
  backButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitleWrap: { flex: 1, minWidth: 0, paddingRight: 8 },
  headerTitle: {
    ...heading, fontSize: 21, lineHeight: 28,
  },
  headerSubtitle: {
    fontSize: 12,
    lineHeight: 16,
  },
  headerRight: {
    minWidth: 44,
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingRight: 8,
  },
  scroll: { paddingHorizontal: 10, paddingTop: 6, gap: 8 },
  body: { flex: 1, padding: 12 },
  listBody: { paddingHorizontal: 10, paddingTop: 4, paddingBottom: 0 },
  card: {
    ...raised,
    overflow: 'hidden',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  cardSummary: { maxWidth: '46%', flexShrink: 1, fontSize: 12, textAlign: 'right', fontWeight: '600' },
  cardTitle: { ...heading, fontSize: 17, lineHeight: 23 },
  cardDescription: { marginTop: 4, fontSize: 13, lineHeight: 18 },
  cardBody: { marginTop: 6 },
  row: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  navGroup: { gap: 4 },
  navGroupTitle: {
    ...heading, paddingHorizontal: 2, fontSize: 17, lineHeight: 24,
  },
  navGroupCard: { ...raised, overflow: 'hidden', paddingVertical: 2 },
  columns: { flexDirection: 'row', flexWrap: 'wrap' },
  column: { width: '50%' },
  navRow: {
    minHeight: 52,
    paddingHorizontal: 12,
    paddingVertical: 5,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  navRowIcon: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  navRowLabel: { fontFamily: 'Manrope', fontSize: 15, lineHeight: 21, fontWeight: '700' },
  rowText: { flex: 1, minWidth: 0 },
  rowLabel: { fontWeight: '700', fontSize: 15 },
  rowSub: { marginTop: 2, fontSize: 13, lineHeight: 18 },
  field: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 12, rowGap: 3, paddingVertical: 7 },
  fieldLabel: { flexGrow: 1, flexBasis: 92, fontSize: 13, fontWeight: '500' },
  fieldValue: { flexGrow: 2, flexBasis: 130, textAlign: 'right', fontSize: 14, fontWeight: '700' },
  status: { fontSize: 13, fontWeight: '600' },
  button: {
    minHeight: 44,
    borderRadius: 15,
    paddingVertical: 10,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  buttonLabel: { fontWeight: '800', fontSize: 14 },
  buttonSecondary: {
    backgroundColor: 'transparent',
    borderWidth: 1,
  },
  buttonSecondaryLabel: { fontWeight: '800', fontSize: 14 },
  loading: { paddingVertical: 24, alignItems: 'center' },
});

import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useContext, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { type SharedValue, useAnimatedStyle } from 'react-native-reanimated';
import type { NativeMailFolderOption as Folder } from '../../mail/nativeMailFolders';
import type { FluentTokens } from '../../theme/workspaceTokens';
import { FolderSwipeGestureContext, FolderSwipeHost } from '../chat/FolderSwipeHost';

type Direction = 'prev' | 'next';

type TitleProps = {
  folders: Folder[];
  index: number;
  enabled: boolean;
  tokens: FluentTokens;
  onChange: (folder: string) => void;
  onMenu: () => void;
};

function FolderTitle({ folders, index, enabled, tokens, onChange, onMenu }: TitleProps) {
  const swipe = useContext(FolderSwipeGestureContext);
  const current = folders[index];
  const arrow = (direction: Direction) => {
    const prev = direction === 'prev';
    const target = folders[index + (prev ? -1 : 1)];
    if (!enabled || !target) return null;
    return (
      <Pressable
        testID={`native-mail-folder-${direction}-button`}
        accessibilityRole="button"
        accessibilityLabel={`${prev ? 'Предыдущая' : 'Следующая'} папка: ${target.pathLabel}`}
        onPress={() => { if (!swipe?.suppressRowPress?.()) onChange(target.id); }}
        style={({ pressed }) => [styles.arrow, pressed && styles.pressed]}
      >
        <MaterialCommunityIcons name={prev ? 'chevron-left' : 'chevron-right'} size={22} color={tokens.iconMuted} />
      </Pressable>
    );
  };
  return (
    <View style={styles.row}>
      {arrow('prev')}
      <Pressable
        testID="native-mail-folder-title"
        accessibilityRole="button"
        accessibilityLabel={`Папка: ${current.pathLabel}`}
        accessibilityHint="Смахните по заголовку для смены папки или нажмите, чтобы открыть список папок"
        disabled={!enabled}
        onPress={() => { if (!swipe?.suppressRowPress?.()) onMenu(); }}
        style={({ pressed }) => [styles.title, pressed && styles.pressed]}
      >
        <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} maxFontSizeMultiplier={1.3}
          style={[styles.label, { color: tokens.textPrimary }]}>{current.label}</Text>
      </Pressable>
      {arrow('next')}
    </View>
  );
}

// Only the header owns a folder pan. Letter rows, filters and vertical scrolling
// are siblings of the gesture detector and never need to arbitrate against it.
export function NativeMailFolderPager({ position, onPrepare, ...titleProps }: TitleProps & {
  position: SharedValue<number>;
  onPrepare: (folder: string) => void;
}) {
  const { folders, index, enabled, onChange } = titleProps;
  const adjacent = (side: Direction) => index + (side === 'prev' ? -1 : 1);
  const title = (at: number) => <FolderTitle {...titleProps} index={at} />;
  return (
    <View style={styles.viewport}>
      <FolderSwipeHost
        folderKey={folders[index].id}
        pageIndex={index}
        pagePosition={position}
        prevKey={folders[index - 1]?.id ?? null}
        nextKey={folders[index + 1]?.id ?? null}
        enabled={enabled}
        renderNeighbor={side => title(adjacent(side))}
        onSwipeCommit={side => onPrepare(folders[adjacent(side)].id)}
        onSwipeFolder={side => onChange(folders[adjacent(side)].id)}
      >
        {title(index)}
      </FolderSwipeHost>
    </View>
  );
}

// The list is wider than the title. Drive both by the same fraction of a page.
// A single inert placeholder covers the incoming page until its own data arrives.
export function MailFolderContent({ index, count, position, placeholder, children }: {
  index: number;
  count: number;
  position: SharedValue<number>;
  placeholder: ReactNode;
  children: ReactNode;
}) {
  const active = useAnimatedStyle(() => ({
    transform: [{ translateX: `${index < 0 ? 0 : (index - position.value) * 100}%` as const }],
  }));
  const incoming = useAnimatedStyle(() => {
    const offset = index - position.value;
    const hasNeighbor = offset > 0 ? index > 0 : offset < 0 && index >= 0 && index + 1 < count;
    return {
      opacity: hasNeighbor ? 1 : 0,
      transform: [{ translateX: `${(offset - Math.sign(offset)) * 100}%` as const }],
    };
  });
  return (
    <View style={styles.content}>
      <Animated.View style={[StyleSheet.absoluteFill, incoming]} pointerEvents="none"
        accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {placeholder}
      </Animated.View>
      <Animated.View testID="native-mail-folder-content" style={[styles.fill, active]}>{children}</Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  viewport: { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, height: 44, alignItems: 'stretch' },
  row: { width: '100%', height: 44, flexDirection: 'row', alignItems: 'center' },
  arrow: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.6 },
  title: { flex: 1, minWidth: 0, height: 44, justifyContent: 'center' },
  label: { fontSize: 22, lineHeight: 28, fontWeight: '700' },
  content: { flex: 1, overflow: 'hidden' },
  fill: { flex: 1 },
});

import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { FluentTokens } from '../../theme/workspaceTokens';

const face = '#2b5084';
const side = '#19375f';

// Each rack is one filtered target. Placement conveys no network relationships.
export function MonitoringNode({ id, name, address, color, status, columns, tokens, onOpen }: {
  id: string; name: string; address?: string; color: string; status: string; columns: number;
  tokens: FluentTokens; onOpen: (id: string) => void;
}) {
  return (
    <Pressable
      testID={`monitoring-node-${id}`}
      accessibilityRole="button"
      accessibilityLabel={`Открыть ${name}. ${address || ''}. ${status}`}
      onPress={() => onOpen(id)}
      style={({ pressed }) => [
        styles.node,
        { flexBasis: `${100 / columns}%`, backgroundColor: pressed ? tokens.actionHover : tokens.panelSolid },
        pressed && { transform: [{ scale: 0.96 }] },
      ]}
    >
      <View style={styles.rack} pointerEvents="none" accessible={false}>
        <View style={[styles.plane, styles.shadow]}><View style={[styles.tile, { backgroundColor: color }]} /></View>
        {/* Android decomposes view transforms without preserving skew. */}
        <View style={styles.frontBase} />
        <View style={styles.sideBase} />
        <View style={styles.front}>
          <View style={styles.slot} />
          <View style={styles.slot} />
          <View style={[styles.lamp, { backgroundColor: color }]} />
        </View>
        <View style={styles.side} />
        <View style={styles.plane}>
          <View style={[styles.tile, styles.lid]}>
            <View style={[styles.inlay, { borderColor: color }]} />
          </View>
        </View>
      </View>
      <Text numberOfLines={2} style={[styles.name, { color: tokens.textPrimary }]}>{name}</Text>
      {address ? <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.address, { color: tokens.textSecondary }]}>{address}</Text> : null}
      <Text style={[styles.status, { color }]}>{status}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  node: { minWidth: 0, flexShrink: 1, alignItems: 'center', borderRadius: 16, gap: 3, paddingHorizontal: 5, paddingVertical: 9 },
  rack: { width: 56, height: 60 },
  plane: { position: 'absolute', top: -6, left: 8, transform: [{ scaleY: 0.5 }] },
  shadow: { top: 24, opacity: 0.3 },
  tile: { width: 40, height: 40, borderRadius: 4, transform: [{ rotate: '45deg' }] },
  lid: { backgroundColor: '#739acc', padding: 8, borderWidth: 1, borderColor: '#b3d6fd' },
  inlay: { flex: 1, borderRadius: 6, backgroundColor: '#25426d', borderWidth: 3 },
  frontBase: { position: 'absolute', left: 0, top: 39, borderTopWidth: 15, borderTopColor: face, borderLeftWidth: 28, borderLeftColor: 'transparent' },
  sideBase: { position: 'absolute', left: 28, top: 39, borderTopWidth: 15, borderTopColor: side, borderRightWidth: 28, borderRightColor: 'transparent' },
  front: { position: 'absolute', left: 0, top: 14, width: 28, height: 26, paddingHorizontal: 5, paddingTop: 12, gap: 3, backgroundColor: face },
  side: { position: 'absolute', left: 28, top: 14, width: 28, height: 26, backgroundColor: side },
  slot: { height: 2, backgroundColor: '#9ab9de', borderRadius: 1, transform: [{ rotate: '26.565deg' }] },
  lamp: { width: 5, height: 5, borderRadius: 3, marginTop: -3 },
  name: { fontWeight: '800', textAlign: 'center', fontSize: 13 },
  address: { fontSize: 11 },
  status: { textAlign: 'center', fontSize: 12, fontWeight: '700' },
});

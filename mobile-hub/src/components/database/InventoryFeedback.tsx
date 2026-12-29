import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo, useEffect, useRef, useState, type ComponentProps } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';
import { identityColor } from '../../theme/workspaceTokens';
import { useMotionActive } from '../ui/useMotionActive';

// Static bevel and glyph shadow: list rows need no animation nodes or listeners.
export const InventoryIcon = memo(function InventoryIcon({ icon, size = 40 }: {
  icon: ComponentProps<typeof MaterialCommunityIcons>['name']; size?: number;
}) {
  return (
    <View pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden
      style={[styles.block, { width: size, height: size, borderRadius: size * 0.32, backgroundColor: identityColor(icon) }]}>
      <View style={styles.reflection} />
      <MaterialCommunityIcons name={icon} size={Math.round(size * 0.57)} color="#fff" style={styles.glyph} />
    </View>
  );
});

export function WriteOffSuccess({ color }: { color: string }) {
  const active = useMotionActive();
  const played = useRef(false);
  const [progress] = useState(() => new Animated.Value(1));
  useEffect(() => {
    if (!active || played.current) { progress.setValue(1); return; }
    played.current = true;
    progress.setValue(0);
    const animation = Animated.timing(progress, {
      toValue: 1, duration: 420, easing: Easing.out(Easing.cubic), useNativeDriver: true, isInteraction: false,
    });
    animation.start();
    return () => animation.stop();
  }, [active, progress]);

  return (
    <View testID="native-write-off-success" pointerEvents="none" style={styles.success}>
      <Animated.View style={[styles.ring, {
        borderColor: color,
        opacity: progress.interpolate({ inputRange: [0, 1], outputRange: [0.85, 0] }),
        transform: [{ scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.65, 1.35] }) }],
      }]} />
      <Animated.View style={{ transform: [{ scale: progress.interpolate({ inputRange: [0, 0.72, 1], outputRange: [0.72, 1.12, 1] }) }] }}>
        <MaterialCommunityIcons name="check-circle" size={26} color={color} />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  block: {
    alignItems: 'center', justifyContent: 'center', borderTopWidth: 1, borderTopColor: '#ffffff66',
    borderBottomWidth: 3, borderBottomColor: '#06163755', elevation: 2, shadowColor: '#041124',
  },
  reflection: { position: 'absolute', top: 1, left: 3, right: 3, height: '45%', borderRadius: 12, backgroundColor: '#ffffff19' },
  glyph: { textShadowColor: '#08163680', textShadowRadius: 1.5, textShadowOffset: { width: 0, height: 1.5 } },
  success: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  ring: { ...StyleSheet.absoluteFill, borderRadius: 16, borderWidth: 1.5 },
});

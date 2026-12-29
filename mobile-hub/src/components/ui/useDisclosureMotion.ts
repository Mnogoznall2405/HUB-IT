import { useEffect, useState } from 'react';
import { StyleSheet, type LayoutChangeEvent, type ViewProps } from 'react-native';
import { Easing, runOnJS, useAnimatedStyle, useSharedValue, withTiming, type AnimatedProps } from 'react-native-reanimated';

// Keep closing rows mounted but immediately hide them from touch and accessibility.
export function useDisclosureMotion(active: boolean) {
  const [panel, setPanel] = useState({ expanded: false, height: 0 });
  const { expanded, height } = panel;
  const progress = useSharedValue(0);
  const toggle = () => setPanel(prev => ({ ...prev, expanded: !prev.expanded }));
  useEffect(() => {
    // A previous close can finish after a rapid second tap. Only retire its own rows.
    const retire = () => setPanel(prev => prev === panel ? { expanded: false, height: 0 } : prev);
    if (!active || !height) {
      progress.value = !active && expanded ? 1 : 0;
      if (!expanded && height) retire();
      return;
    }
    progress.value = withTiming(expanded ? 1 : 0, {
      duration: expanded ? 210 : 160, easing: Easing.out(Easing.cubic),
    }, finished => {
      if (finished && !expanded) runOnJS(retire)();
    });
  }, [active, expanded, height, panel, progress]);
  const arrow = useAnimatedStyle(() => ({ transform: [{ rotate: `${progress.value * 180}deg` }] }));
  const reveal = useAnimatedStyle(() => ({
    height: active ? height * progress.value : 'auto',
    opacity: active ? progress.value : 1,
  }));
  const clipProps = {
    style: [styles.clip, reveal],
    pointerEvents: expanded ? 'auto' : 'none',
    accessibilityElementsHidden: !expanded,
    importantForAccessibility: expanded ? 'auto' : 'no-hide-descendants',
  } satisfies AnimatedProps<ViewProps>;
  const bodyProps = {
    style: active ? styles.body : undefined,
    onLayout: (event: LayoutChangeEvent) => {
      const next = event.nativeEvent.layout.height;
      setPanel(prev => prev.expanded && prev.height !== next ? { ...prev, height: next } : prev);
    },
  };
  return { expanded, toggle, arrow, visible: expanded || (active && height > 0), clipProps, bodyProps };
}

const styles = StyleSheet.create({
  clip: { overflow: 'hidden' },
  body: { position: 'absolute', top: 0, left: 0, right: 0 },
});

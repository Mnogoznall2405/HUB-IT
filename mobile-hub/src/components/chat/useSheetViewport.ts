import { useCallback, useContext, useEffect, useState } from 'react';
import { Keyboard, Platform, useWindowDimensions, type KeyboardEvent, type LayoutChangeEvent } from 'react-native';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { initialWindowMetrics, SafeAreaInsetsContext } from 'react-native-safe-area-context';

// Both sheet hosts start at the top of the window. An Android host may
// already end at the IME, so reserve only the part that actually overlaps it.
export function sheetViewport(host: number, top: number, keyboard?: { screenY: number; height: number }) {
  const bottom = keyboard && keyboard.height > 0 && keyboard.screenY > top
    ? Math.min(host, keyboard.screenY) : host;
  return { height: Math.max(0, bottom - top - 8), overlap: host - bottom };
}

export function useSheetViewport(active: boolean) {
  const insets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const { height: windowHeight } = useWindowDimensions();
  const [measured, setMeasured] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => setMeasured(event.nativeEvent.layout.height), []);
  const [keyboard, setKeyboard] = useState(() => Keyboard.metrics());
  const ime = useKeyboardState();
  const android = Platform.OS === 'android';
  useEffect(() => {
    if (!active || !android) return;
    const show = Keyboard.addListener('keyboardDidShow', (event: KeyboardEvent) => setKeyboard(event.endCoordinates));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboard(undefined));
    setKeyboard(Keyboard.metrics());
    return () => { show.remove(); hide.remove(); };
  }, [active, android]);
  const host = measured || windowHeight;
  const frame = android ? keyboard : ime.isVisible ? { screenY: host - ime.height, height: ime.height } : undefined;
  const { height, overlap } = sheetViewport(host, insets?.top ?? 0, active ? frame : undefined);
  return {
    height, windowHeight, onLayout,
    // On iOS KeyboardStickyView already performs the translation.
    offset: android ? overlap : 0,
    sticky: !android && active && ime.isVisible,
    insetBottom: active && frame && frame.height > 0 ? 0 : Math.max(0, insets?.bottom ?? 0),
  };
}

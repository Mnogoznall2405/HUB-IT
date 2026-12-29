import { useSyncExternalStore } from 'react';
import { Dimensions, type ScaledSize } from 'react-native';

// One listener for visible list rows. Android can resize the window repeatedly
// while the keyboard moves, without changing text wrapping or navigation height.
type Listener = () => void;
const full = new Set<Listener>();
const text = new Set<Listener>();
const font = new Set<Listener>();
let subscription: ReturnType<typeof Dimensions.addEventListener> | undefined;

function subscribeTo(listeners: Set<Listener>) {
  return (notify: Listener) => {
    listeners.add(notify);
    if (!subscription) {
      let previous = readWindow();
      subscription = Dimensions.addEventListener('change', ({ window }) => {
        const fontChanged = window.fontScale !== previous.fontScale;
        const wrappingChanged = fontChanged || window.width !== previous.width;
        previous = window;
        full.forEach(update => update());
        if (wrappingChanged) text.forEach(update => update());
        if (fontChanged) font.forEach(update => update());
      });
    }
    return () => {
      listeners.delete(notify);
      if (full.size || text.size || font.size) return;
      subscription?.remove();
      subscription = undefined;
    };
  };
}

const readWindow = () => Dimensions.get('window');
const subscribeWindow = subscribeTo(full);
const subscribeText = subscribeTo(text);
const subscribeFont = subscribeTo(font);
const readFontScale = () => readWindow().fontScale;
type TextLayout = Pick<ScaledSize, 'width' | 'fontScale'> & { height?: number };
let textLayout: TextLayout | undefined;

function readTextLayout(): TextLayout {
  const { width, fontScale } = readWindow();
  if (!textLayout || textLayout.width !== width || textLayout.fontScale !== fontScale) {
    textLayout = { width, fontScale };
  }
  return textLayout;
}

export function useWindowLayout(includeHeight = false) {
  const snapshot = includeHeight ? readWindow : readTextLayout;
  return useSyncExternalStore(includeHeight ? subscribeWindow : subscribeText, snapshot, snapshot);
}

export function useWindowFontScale() {
  return useSyncExternalStore(subscribeFont, readFontScale, readFontScale);
}

import { useRef } from 'react';
import { MailReadingOrderContext, type MailReadingOrder } from '../../../src/mail/mailReadingOrder';
import { useReducedMotion } from '../../../src/accessibility/useReducedMotion';
import { Stack } from 'expo-router';
import { rowPosition, rowScreenLayout } from '../../../src/components/chat/RowReveal';
import { useAppFluentTokens } from '../../../src/theme/fluentTokens';

export default function MailLayout() {
  const readingOrder = useRef<MailReadingOrder | null>(null);
  const reduceMotion = useReducedMotion();
  const tokens = useAppFluentTokens();
  return (
    <MailReadingOrderContext.Provider value={readingOrder}>
      <Stack
        screenLayout={rowScreenLayout}
        screenOptions={({ route }) => ({
          headerShown: false,
          animation: reduceMotion ? 'none' : rowPosition(route) == null ? 'slide_from_right' : 'fade',
          contentStyle: { backgroundColor: !reduceMotion && rowPosition(route) != null ? 'transparent' : tokens.pageBg },
          freezeOnBlur: true,
        })}
      />
    </MailReadingOrderContext.Provider>
  );
}

import { useRef } from 'react';
import { MailReadingOrderContext, type MailReadingOrder } from '../../../src/mail/mailReadingOrder';
import { useReducedMotion } from '../../../src/accessibility/useReducedMotion';
import { Stack } from 'expo-router';
import { useAppFluentTokens } from '../../../src/theme/fluentTokens';

export default function MailLayout() {
  const readingOrder = useRef<MailReadingOrder | null>(null);
  const reduceMotion = useReducedMotion();
  const tokens = useAppFluentTokens();
  return (
    <MailReadingOrderContext.Provider value={readingOrder}>
      <Stack
        screenOptions={{
          headerShown: false,
          animation: reduceMotion ? 'none' : 'slide_from_right',
          contentStyle: { backgroundColor: tokens.pageBg },
          freezeOnBlur: true,
        }}
      />
    </MailReadingOrderContext.Provider>
  );
}

import { fireEvent, render } from '@testing-library/react-native';
import { Platform } from 'react-native';
import { NativeProfileScreen } from './NativeProfileScreen';

let mockMotion = true;
let mockSensors = 0;
jest.mock('../../components/ui/useMotionActive', () => ({
  useMotionActive: (enabled = true) => enabled && mockMotion,
}));
jest.mock('react-native-reanimated', () => {
  const reanimated = require('react-native-reanimated/mock');
  const React = require('react');
  return {
    ...reanimated,
    __esModule: true,
    useAnimatedSensor: () => {
      React.useEffect(() => {
        mockSensors++;
        return () => { mockSensors--; };
      }, []);
      return reanimated.useAnimatedSensor();
    },
  };
});
jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 8, full_name: 'Тестовый сотрудник', username: 'test' }, hasPermission: () => false }),
}));
jest.mock('../../api/databaseApi', () => ({ listAvailableDatabases: async () => [] }));
jest.mock('../../api/authApi', () => ({}));
jest.mock('../../api/mailMailboxesApi', () => ({}));
jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));

it.each(['android', 'ios'] as const)('on %s releases the tilt sensor when scrolled away or motion is disabled', async platform => {
  const os = Platform.OS;
  Platform.OS = platform;
  try {
    const screen = await render(<NativeProfileScreen />);
    const card = screen.getByTestId('profile-pass');
    await fireEvent(card, 'layout', { nativeEvent: { layout: { y: 8, height: 190 } } });
    expect(mockSensors).toBe(1);
    await fireEvent.scroll(card, { nativeEvent: { contentOffset: { y: 220, x: 0 } } });
    expect(mockSensors).toBe(0);
    await fireEvent.scroll(card, { nativeEvent: { contentOffset: { y: 0, x: 0 } } });
    expect(mockSensors).toBe(1);
    mockMotion = false;
    await screen.rerender(<NativeProfileScreen />);
    expect(mockSensors).toBe(0);
    expect(screen.getByText('Тестовый сотрудник')).toBeTruthy();
    expect(screen.getByText('Изменить фото')).toBeTruthy();
  } finally { Platform.OS = os; mockMotion = true; }
});

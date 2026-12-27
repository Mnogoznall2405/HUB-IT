import { useLocalSearchParams } from 'expo-router';
import { NativeAppSettingsScreen } from '../../../../src/screens/account/NativeAppSettingsScreen';

export default function ShellMenuSettingsAppRoute() {
  const { section } = useLocalSearchParams<{ section?: string }>();
  return <NativeAppSettingsScreen initialSection={section === 'offline' || section === 'network' ? section : undefined} />;
}

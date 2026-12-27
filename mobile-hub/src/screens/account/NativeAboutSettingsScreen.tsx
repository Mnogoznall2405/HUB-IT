import * as Application from 'expo-application';
import { Platform, Text } from 'react-native';
import { MOBILE_UPDATE_PACKAGE_NAME } from '../../updates/mobileUpdate';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens } from '../../theme/workspaceTokens';
import { AccountField, AccountScreenScaffold, AccountSectionCard } from './AccountChrome';
import { goBackOrReplace } from './accountBack';

export function NativeAboutSettingsScreen() {
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const version = String(Application.nativeApplicationVersion || '—');
  const build = String(Application.nativeBuildVersion || '—');
  const packageName = String(Application.applicationId || MOBILE_UPDATE_PACKAGE_NAME);

  return (
    <AccountScreenScaffold
      title="О HUB-IT"
      tokens={tokens}
      onBack={() => goBackOrReplace('/(shell)/menu/settings')}
    >
      <AccountSectionCard tokens={tokens} title="Мобильное приложение">
        <AccountField tokens={tokens} label="Версия" value={version} />
        <AccountField tokens={tokens} label="Сборка" value={build} />
        <AccountField tokens={tokens} label="Идентификатор" value={packageName} />
        <Text style={{ color: tokens.textSecondary, marginTop: 4, lineHeight: 18 }}>
          HUB-IT для {Platform.OS === 'ios' ? 'iOS' : 'Android'}
        </Text>
      </AccountSectionCard>
    </AccountScreenScaffold>
  );
}

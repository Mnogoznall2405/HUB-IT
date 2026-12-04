import { fireEvent, render } from '@testing-library/react-native';
import {
  HubVpnOfflineBannerView,
  resolveVpnOfflineBannerState,
} from './HubVpnOfflineBanner';
import { getFluentTokens } from '../../theme/fluentTokens';

describe('resolveVpnOfflineBannerState', () => {
  it('stays hidden while the server answers through the VPN tunnel', () => {
    expect(resolveVpnOfflineBannerState({
      vpnActive: true,
      offlineMode: false,
      networkRestricted: false,
    })).toBeNull();
  });

  it('stays hidden when the outage has no VPN transport behind it', () => {
    expect(resolveVpnOfflineBannerState({
      vpnActive: false,
      offlineMode: true,
      networkRestricted: false,
    })).toBeNull();
    expect(resolveVpnOfflineBannerState({
      vpnActive: false,
      offlineMode: true,
      networkRestricted: true,
    })).toBeNull();
  });

  it('flags the unreachable server only while VPN is the active transport', () => {
    expect(resolveVpnOfflineBannerState({
      vpnActive: true,
      offlineMode: true,
      networkRestricted: false,
    })).toBe('unreachable');
  });

  it('prefers the network-rejected wording over a plain outage', () => {
    expect(resolveVpnOfflineBannerState({
      vpnActive: true,
      offlineMode: true,
      networkRestricted: true,
    })).toBe('restricted');
  });
});

describe('HubVpnOfflineBannerView', () => {
  const tokens = getFluentTokens('dark');

  it('announces the unreachable state with a direct disable hint and a settings action', async () => {
    const onOpenVpnSettings = jest.fn();
    const view = await render(
      <HubVpnOfflineBannerView
        tokens={tokens}
        state="unreachable"
        bottom={90}
        onOpenVpnSettings={onOpenVpnSettings}
        onDismiss={() => undefined}
      />,
    );

    expect(view.getByTestId('hub-vpn-offline-banner')).toBeTruthy();
    expect(view.getByText('VPN подключён')).toBeTruthy();
    expect(view.getByText(/Отключите VPN/)).toBeTruthy();

    fireEvent.press(view.getByTestId('hub-vpn-offline-open-settings'));
    expect(onOpenVpnSettings).toHaveBeenCalledTimes(1);
  });

  it('uses the network-rejected copy when HUB-IT forbade this network', async () => {
    const view = await render(
      <HubVpnOfflineBannerView
        tokens={tokens}
        state="restricted"
        bottom={90}
        onOpenVpnSettings={() => undefined}
        onDismiss={() => undefined}
      />,
    );

    expect(view.getByText(/запретил доступ из этой сети/)).toBeTruthy();
  });

  it('hides on the explicit dismiss control', async () => {
    const onDismiss = jest.fn();
    const view = await render(
      <HubVpnOfflineBannerView
        tokens={tokens}
        state="unreachable"
        bottom={90}
        onOpenVpnSettings={() => undefined}
        onDismiss={onDismiss}
      />,
    );

    fireEvent.press(view.getByTestId('hub-vpn-offline-dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

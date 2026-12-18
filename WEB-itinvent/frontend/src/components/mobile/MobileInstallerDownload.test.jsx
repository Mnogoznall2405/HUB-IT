import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUseMobileInstallerFeed = vi.hoisted(() => vi.fn());
const mockGetPwaInstallState = vi.hoisted(() => vi.fn());

vi.mock('../../hooks/useMobileInstallerFeed', () => ({ default: mockUseMobileInstallerFeed }));
vi.mock('../../lib/pwaInstall', () => ({ getPwaInstallState: mockGetPwaInstallState }));

import MobileInstallerDownload from './MobileInstallerDownload';

describe('MobileInstallerDownload', () => {
  beforeEach(() => {
    mockGetPwaInstallState.mockReset();
    mockUseMobileInstallerFeed.mockReset();
    mockGetPwaInstallState.mockReturnValue({ ios: false, installed: false });
    mockUseMobileInstallerFeed.mockReturnValue({
      status: 'ready',
      feed: {
        version: '1.1.0',
        sizeBytes: 101_086_778,
        downloadUrl: 'https://hubit.zsgp.ru/desktop-updates/mobile/preview/1.1.0/HUB-IT-Mobile-Preview-1.1.0.apk',
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the direct APK link with version and size outside iOS', () => {
    render(<MobileInstallerDownload variant="login" />);

    const link = screen.getByRole('link', { name: 'Скачать для Android' });
    expect(link).toHaveAttribute('href', expect.stringContaining('/desktop-updates/mobile/preview/1.1.0/'));
    expect(link).toHaveAttribute('download');
    expect(screen.getByText(/Android 7\.0\+ · тестовая версия 1\.1\.0 · 96 МБ/)).toBeInTheDocument();
    expect(mockUseMobileInstallerFeed).toHaveBeenCalledWith({ enabled: true });
  });

  it('keeps the page usable while the feed is unavailable', () => {
    mockUseMobileInstallerFeed.mockReturnValue({ status: 'unavailable', feed: null });
    render(<MobileInstallerDownload variant="settings" />);

    expect(screen.getByRole('status')).toHaveTextContent('APK временно недоступен');
    expect(screen.queryByRole('link', { name: 'Скачать для Android' })).toBeNull();
  });

  it('shows the manual home-screen hint instead of the APK on iOS Safari', () => {
    mockGetPwaInstallState.mockReturnValue({ ios: true, installed: false });
    render(<MobileInstallerDownload variant="login" />);

    expect(screen.getByText('HUB-IT на экране «Домой»')).toBeInTheDocument();
    expect(screen.getByText('В Safari нажмите «Поделиться», затем «На экран Домой».')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Скачать для Android' })).toBeNull();
    expect(screen.queryByText(/APK/)).toBeNull();
    expect(mockUseMobileInstallerFeed).toHaveBeenCalledWith({ enabled: false });
  });

  it('renders neither APK nor hint when iOS is already installed', () => {
    mockGetPwaInstallState.mockReturnValue({ ios: true, installed: true });
    const { container } = render(<MobileInstallerDownload variant="login" />);

    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('link', { name: 'Скачать для Android' })).toBeNull();
    expect(screen.queryByText('HUB-IT на экране «Домой»')).toBeNull();
    expect(mockUseMobileInstallerFeed).toHaveBeenCalledWith({ enabled: false });
  });
});

import { act, fireEvent, render } from '@testing-library/react-native';
import { Platform } from 'react-native';
import { setNativeChatDeliveryBlocked } from '../chat/nativeChatDeliveryGate';
import { parseMobileUpdateManifest } from './mobileUpdate';
import { MobileUpdateGate } from './MobileUpdateGate';
import type { MobileUpdaterState } from './useMobileUpdater';

const mockInstall = jest.fn();
const mockCheck = jest.fn();
const mockSettings = jest.fn();
let mockState: MobileUpdaterState;

jest.mock('../auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1 }, offlineMode: false }),
}));
jest.mock('./mobileUpdateInstaller', () => ({ hasBackgroundUpdateSupport: () => true }));
jest.mock('./useMobileUpdater', () => ({
  ...jest.requireActual('./useMobileUpdater'),
  useMobileUpdater: () => ({
    state: mockState, installUpdate: mockInstall, checkForUpdate: mockCheck, openInstallerSettings: mockSettings,
  }),
}));

const feed = parseMobileUpdateManifest({
  schema_version: 2, channel: 'preview', version: '1.1.95', version_code: 97,
  published_at: '2026-12-27T18:00:00Z', min_supported_version_code: 5,
  relative_path: 'mobile/preview/1.1.95/HUB-IT-Mobile-Preview-1.1.95.apk',
  size_bytes: 83886080, sha256: 'a'.repeat(64), package_name: 'ru.zsgp.hubit.mobile',
  min_sdk: 24, changelog: ['Поиск отсутствующих'], signer_sha256: 'b'.repeat(64),
});

const originalPlatform = Object.getOwnPropertyDescriptor(Platform, 'OS');
beforeEach(() => {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
  setNativeChatDeliveryBlocked(false);
  mockState = {
    currentVersion: '1.1.94', currentBuild: '96', feed, status: 'available', required: false,
    progress: 0, bytesWritten: 0, totalBytes: feed.sizeBytes, lastCheckedAt: 100,
    message: 'Доступна версия 1.1.95.', canOpenInstallerSettings: false,
  };
});
afterEach(() => {
  if (originalPlatform) Object.defineProperty(Platform, 'OS', originalPlatform);
  setNativeChatDeliveryBlocked(true);
});

it('waits for unlock, defers one build across rechecks and offers the next build', async () => {
  setNativeChatDeliveryBlocked(true);
  const view = await render(<MobileUpdateGate />);
  expect(view.queryByText('Скачать')).toBeNull();
  await act(async () => { setNativeChatDeliveryBlocked(false); });
  expect(view.getByText(/80 МБ/)).toBeTruthy();
  expect(view.getByText(/Поиск отсутствующих/)).toBeTruthy();
  await fireEvent.press(view.getByText('Позже'));
  for (const status of ['checking', 'available'] as const) {
    mockState = { ...mockState, status, feed: { ...feed } };
    await view.rerender(<MobileUpdateGate />);
    expect(view.queryByText('Скачать')).toBeNull();
  }
  expect(mockInstall).not.toHaveBeenCalled();
  mockState = { ...mockState, feed: { ...feed, versionCode: 98 } };
  await view.rerender(<MobileUpdateGate />);
  expect(view.getByText('Скачать')).toBeTruthy();
});

it('keeps restored background work visible when verification starts', async () => {
  mockState = { ...mockState, status: 'downloading', backgroundState: 'running' };
  const view = await render(<MobileUpdateGate />);
  mockState = { ...mockState, status: 'verifying', progress: 0.25, bytesWritten: 20971520 };
  await view.rerender(<MobileUpdateGate />);
  expect(view.getByRole('progressbar', { name: 'Проверка APK' }).props.accessibilityValue.now).toBe(25);
});

it('can hide a background download, then offers install exactly once after verification', async () => {
  const view = await render(<MobileUpdateGate />);
  await fireEvent.press(view.getByText('Скачать'));
  expect(mockInstall).toHaveBeenCalledTimes(1);
  mockState = { ...mockState, status: 'downloading', backgroundState: 'running', progress: 0.5, bytesWritten: 41943040 };
  await view.rerender(<MobileUpdateGate />);
  expect(view.getByText(/40 МБ из 80 МБ/)).toBeTruthy();
  expect(view.getAllByRole('progressbar')).toHaveLength(1);
  expect(view.getAllByRole('button')).toHaveLength(1);
  await fireEvent.press(view.getByText('Свернуть'));
  expect(view.queryByRole('progressbar')).toBeNull();
  mockState = { ...mockState, status: 'ready', backgroundState: undefined, progress: 1 };
  await view.rerender(<MobileUpdateGate />);
  expect(mockInstall).toHaveBeenCalledTimes(1);
  await fireEvent.press(view.getByText('Установить'));
  expect(mockInstall).toHaveBeenCalledTimes(2);
  await fireEvent.press(view.getByText('Позже'));
  await view.rerender(<MobileUpdateGate />);
  expect(view.queryByText('Установить')).toBeNull();
});

it('retries a failed download directly', async () => {
  const view = await render(<MobileUpdateGate />);
  await fireEvent.press(view.getByText('Скачать'));
  mockState = { ...mockState, status: 'error', message: 'Ошибка загрузки' };
  await view.rerender(<MobileUpdateGate />);
  await fireEvent.press(view.getByText('Повторить'));
  expect(mockInstall).toHaveBeenCalledTimes(2);
  expect(mockCheck).not.toHaveBeenCalled();
});

it('offers resume and rechecks on failure before using a cached feed', async () => {
  mockState = { ...mockState, status: 'paused', progress: 0.25, bytesWritten: 20971520 };
  const view = await render(<MobileUpdateGate />);
  await fireEvent.press(view.getByText('Продолжить'));
  mockState = { ...mockState, status: 'error', checkFailed: true, message: 'Нет связи' };
  await view.rerender(<MobileUpdateGate />);
  await fireEvent.press(view.getByText('Повторить'));
  expect(mockCheck).toHaveBeenCalledTimes(1);
  expect(mockInstall).toHaveBeenCalledTimes(1);
});

it('never offers an old build, a failed check or an Android update on iOS', async () => {
  mockState = { ...mockState, currentBuild: '97' };
  const view = await render(<MobileUpdateGate />);
  expect(view.queryByRole('header')).toBeNull();
  mockState = { ...mockState, currentBuild: '96', status: 'error' };
  await view.rerender(<MobileUpdateGate />);
  expect(view.queryByRole('header')).toBeNull();
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
  mockState = { ...mockState, status: 'available' };
  await view.rerender(<MobileUpdateGate />);
  expect(view.queryByRole('header')).toBeNull();
});

it('keeps the mandatory gate when a deferred build becomes required', async () => {
  const view = await render(<MobileUpdateGate />);
  await fireEvent.press(view.getByText('Позже'));
  mockState = { ...mockState, required: true };
  await view.rerender(<MobileUpdateGate />);
  expect(view.getByText('Нужно обновить HUB-IT')).toBeTruthy();
  expect(view.queryByText('Позже')).toBeNull();
});

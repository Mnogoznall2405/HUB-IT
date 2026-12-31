import { requireOptionalNativeModule } from 'expo-modules-core';

export type HubitAndroidProcessExitEntry = {
  timestampMs: number;
  reason: string;
};

export type HubitAndroidProcessExitResult = {
  supported: boolean;
  entries: HubitAndroidProcessExitEntry[];
};

export type HubitAndroidConnectivityResult = {
  online: boolean;
  connected: boolean;
  transport: 'none' | 'wifi' | 'cellular' | 'ethernet' | 'vpn' | 'bluetooth' | 'other';
  metered: boolean;
  changedAtMs: number;
};

export type HubitUpdateWork = {
  state: 'none' | 'queued' | 'running' | 'complete' | 'failed';
  bytesWritten: number;
};

type HubitDeviceHealthNativeModule = {
  readonly lowRamDevice?: boolean;
  setDarkStatusBarIconsAsync?(darkIcons: boolean): Promise<void>;
  getHistoricalProcessExitInfoAsync?(): Promise<HubitAndroidProcessExitResult>;
  hashUpdateAsync?(version: string, sha256: string, bytes: number, staged: boolean): Promise<string>;
  addListener(
    eventName: 'onUpdateVerification',
    listener: (event: { sha256: string; checked: number }) => void,
  ): { remove(): void };
  getUpdateWorkAsync?(version: string, sha256: string, bytes: number): Promise<HubitUpdateWork>;
  startUpdateWorkAsync?(version: string, sha256: string, bytes: number): Promise<HubitUpdateWork>;
  getConnectivityAsync(): Promise<HubitAndroidConnectivityResult>;
  isIgnoringBatteryOptimizationsAsync?(): Promise<boolean>;
  openBatteryOptimizationSettingsAsync?(): Promise<boolean>;
  addListener(
    eventName: 'onConnectivityChanged',
    listener: (event: HubitAndroidConnectivityResult) => void,
  ): { remove(): void };
};

export default requireOptionalNativeModule<HubitDeviceHealthNativeModule>('HubitDeviceHealth');

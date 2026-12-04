import type { Href } from 'expo-router';

export function resolveNativeMyFilesEnabled(value: string | undefined): boolean {
  return value !== 'false';
}

export const NATIVE_MY_FILES_ENABLED = resolveNativeMyFilesEnabled(process.env.EXPO_PUBLIC_NATIVE_MY_FILES_ENABLED);

export type NativeMyFilesDestination = {
  pathname: '/(shell)/my-files';
  params?: { expiring?: string };
};

export function nativeMyFilesDestinationFromPortalPath(path: string): NativeMyFilesDestination | null {
  let parsed: URL;
  try {
    parsed = new URL(String(path || ''), 'https://hubit.invalid');
  } catch {
    return null;
  }
  if (!['/my-files', '/my-files/'].includes(parsed.pathname) || parsed.hash) return null;
  // Query params (e.g. expiring=1 from an expiry notification) must not reject
  // the destination — forward the expiring flag so the screen can activate its
  // filter; other params are simply dropped.
  const expiring = parsed.searchParams.get('expiring');
  if (expiring === '1' || expiring === 'true') {
    return { pathname: '/(shell)/my-files', params: { expiring: '1' } };
  }
  return { pathname: '/(shell)/my-files' };
}

export function asMyFilesHref(destination: NativeMyFilesDestination): Href {
  return destination as Href;
}

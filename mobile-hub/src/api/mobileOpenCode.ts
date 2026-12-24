import { isAxiosError } from 'axios';
import apiClient, { getAuthenticatedAccessToken, withMobileAuthHeaders } from './client';
import { API_V1_BASE, HUB_WEB_ORIGIN } from './config';
import {
  getClientDeviceId,
  getRefreshToken,
  getSessionGeneration,
  getSessionUserId,
} from '../auth/tokenStore';

export const OPEN_CODE_PATH = '/mobile/opencode';

const BOOTSTRAP_PATH_PATTERN = /^\/api\/v1\/auth\/mobile-web-session\/bootstrap#code=[A-Za-z0-9_-]{43}$/;

function isLoopbackHostname(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname.toLowerCase());
}

function trustedOpenCodeOrigin(): string {
  let api: URL;
  let web: URL;
  try {
    api = new URL(API_V1_BASE);
    web = new URL(HUB_WEB_ORIGIN);
  } catch {
    throw new Error('Invalid HUB origin');
  }
  const loopbackHttp = api.protocol === 'http:' && isLoopbackHostname(api.hostname) && __DEV__;
  if (
    (api.protocol !== 'https:' && !loopbackHttp)
    || api.username
    || api.password
    || api.pathname !== '/api/v1'
    || api.search
    || api.hash
    || web.username
    || web.password
    || (web.pathname && web.pathname !== '/')
    || web.search
    || web.hash
    || api.origin !== web.origin
  ) {
    throw new Error('Invalid HUB origin');
  }
  return api.origin;
}

export async function createOpenCodeSession(userId: number, signal: AbortSignal): Promise<string> {
  const generation = getSessionGeneration();
  const origin = trustedOpenCodeOrigin();
  const assertCurrent = async () => {
    if (await getSessionUserId() !== userId || generation !== getSessionGeneration() || signal.aborted) {
      throw new Error('Session changed');
    }
  };
  const exchange = async (refresh: string | null) => {
    const device = await getClientDeviceId();
    await assertCurrent();
    if (!refresh) throw new Error('Session changed');
    const { data } = await apiClient.post(
      '/auth/mobile-web-session',
      { refresh_token: refresh, next_path: OPEN_CODE_PATH },
      { headers: withMobileAuthHeaders(device), signal, timeout: 15000 },
    );
    return data?.bootstrap_path;
  };
  await assertCurrent();
  await getAuthenticatedAccessToken({ preserveSessionOnRefreshFailure: true });
  const proof = await getRefreshToken();
  let path: unknown;
  try {
    path = await exchange(proof);
  } catch (error) {
    if (!isAxiosError(error) || error.response?.status !== 401) throw error;
    // Rotation keeps the session generation but invalidates the old proof.
    const current = await getRefreshToken();
    await assertCurrent();
    if (current === proof) {
      await getAuthenticatedAccessToken({ forceRefresh: true, preserveSessionOnRefreshFailure: true });
    }
    path = await exchange(await getRefreshToken());
  }
  if (
    signal.aborted
    || generation !== getSessionGeneration()
    || typeof path !== 'string'
    || !BOOTSTRAP_PATH_PATTERN.test(path)
  ) {
    throw new Error('Invalid session');
  }
  return origin + path;
}

function withoutHash(value: URL): string {
  return `${value.origin}${value.pathname}${value.search}`;
}

export function isAllowedOpenCodeNavigation(url: string, bootstrap: string, isTopFrame?: boolean): boolean {
  try {
    const trustedOrigin = trustedOpenCodeOrigin();
    const candidate = new URL(url);
    const bootstrapUrl = new URL(bootstrap);
    if (candidate.origin !== trustedOrigin || bootstrapUrl.origin !== trustedOrigin) return false;
    if (candidate.username || candidate.password || candidate.protocol !== bootstrapUrl.protocol) return false;
    const bootstrapPath = `${bootstrapUrl.pathname}${bootstrapUrl.hash}`;
    if (!BOOTSTRAP_PATH_PATTERN.test(bootstrapPath) || bootstrapUrl.search) return false;

    const candidatePathWithHash = `${candidate.pathname}${candidate.hash}`;
    if (!candidate.search && candidatePathWithHash === bootstrapPath) return true;
    if (!candidate.search && !candidate.hash && withoutHash(candidate) === withoutHash(bootstrapUrl)) return true;
    if (candidate.pathname === OPEN_CODE_PATH && !candidate.search && !candidate.hash) return true;
    return candidate.pathname === '/opencode-gui/'
      && candidate.searchParams.get('hubShared') === '1'
      && isTopFrame === false;
  } catch {
    return false;
  }
}

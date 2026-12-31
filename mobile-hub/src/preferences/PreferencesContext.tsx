import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useRef,
} from 'react';
import { AppState, Platform } from 'react-native';
import * as settingsApi from '../api/settingsApi';
import { useAuth } from '../auth/AuthContext';
import { cachePreferences, readCachedPreferences, readPendingPreferences, writePendingPreferences } from './preferenceCache';
import { useHomePins } from './useHomePins';
import {
  DEFAULT_PREFERENCES,
  normalizeDashboardSections,
  normalizeMobileBottomNavItems,
  normalizePreferencePayload,
  type UserPreferences,
} from './preferenceNormalizers';

type PreferencesContextValue = {
  preferences: UserPreferences;
  homePins: ReturnType<typeof useHomePins>;
  loading: boolean;
  refreshPreferences: () => Promise<void>;
  savePreferences: (patch: Partial<UserPreferences>) => Promise<UserPreferences>;
};

const PreferencesContext = createContext<PreferencesContextValue | null>(null);

export function PreferencesProvider({ children }: { children: React.ReactNode }) {
  const { user, offlineMode, loading: restoringSession } = useAuth();
  const userId = Number(user?.id || 0);
  const [owner, setOwner] = useState(userId);
  const homePins = useHomePins(userId);
  const [preferences, setPreferences] = useState<UserPreferences>(DEFAULT_PREFERENCES);
  const [loading, setLoading] = useState(true);
  // Only a display hint: never save the splash colour as the user's preference.
  // Keep the pre-auth theme during 0 -> user, then rely on the scoped cache.
  const [startupTheme, setStartupTheme] = useState<UserPreferences['theme_mode'] | null>(
    Platform.OS === 'android' ? 'dark' : Platform.OS === 'ios' ? 'system' : null,
  );
  const preferencesRef = useRef(preferences);
  const epoch = useRef(0);
  const revision = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const networkQueue = useRef<Promise<unknown>>(Promise.resolve());
  const onlineRef = useRef(!offlineMode);
  onlineRef.current = !offlineMode;
  const apply = useCallback((value: UserPreferences) => {
    preferencesRef.current = value;
    setPreferences(value);
  }, []);
  const enqueue = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.current.catch(() => undefined).then(operation);
    queue.current = result;
    return result;
  }, []);

  const refreshPreferences = useCallback(async () => {
    const generation = epoch.current;
    const version = revision.current;
    const sync = networkQueue.current.catch(() => undefined).then(async () => {
      if (!userId || !onlineRef.current || generation !== epoch.current) return;
      try {
        const pending = await enqueue(() => readPendingPreferences(userId));
        if (generation !== epoch.current || !onlineRef.current) return;
        const hasPending = Object.keys(pending).length > 0;
        const next = hasPending ? await settingsApi.updateMySettings(pending) : await settingsApi.getMySettings();
        if (generation !== epoch.current) return;
        await enqueue(async () => {
          if (generation !== epoch.current) return;
          const latest = await readPendingPreferences(userId);
          if (JSON.stringify(latest) !== JSON.stringify(pending)) return;
          if (hasPending) await writePendingPreferences(userId, {});
          if (version === revision.current) {
            apply(next);
            await cachePreferences(next, userId);
          }
        });
      } catch {
        // Keep durable local changes for the next reconnect or foreground retry.
      } finally {
        if (generation === epoch.current) setLoading(false);
      }
    });
    networkQueue.current = sync;
    await sync;
  }, [apply, enqueue, userId]);

  useEffect(() => {
    apply(DEFAULT_PREFERENCES);
    setOwner(userId);
  }, [apply, userId]);

  useEffect(() => {
    const generation = ++epoch.current;
    revision.current += 1;
    const version = revision.current;
    setLoading(true);
    void enqueue(async () => {
      const cached = await readCachedPreferences(userId || undefined);
      const pending = userId ? await readPendingPreferences(userId) : {};
      if (generation !== epoch.current || version !== revision.current) return;
      const local = normalizePreferencePayload({ ...cached, ...pending });
      apply(local);
      if (userId) setStartupTheme(null);
      setLoading(false);
    }).catch(() => {
      if (generation === epoch.current) {
        if (userId) setStartupTheme(null);
        setLoading(false);
      }
    });
    return () => { epoch.current += 1; };
  }, [apply, enqueue, refreshPreferences, userId]);

  useEffect(() => {
    if (!offlineMode) void refreshPreferences();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active' && onlineRef.current) void refreshPreferences();
    });
    return () => subscription.remove();
  }, [offlineMode, refreshPreferences]);

  const savePreferences = useCallback(async (patch: Partial<UserPreferences>) => {
    const generation = epoch.current;
    const version = ++revision.current;
    const previous = preferencesRef.current;
    const optimistic = normalizePreferencePayload({
      ...previous, ...patch,
      ...(patch.dashboard_sections !== undefined
        ? { dashboard_sections: normalizeDashboardSections(patch.dashboard_sections), dashboard_mobile_sections: undefined } : {}),
      ...(patch.mobile_bottom_nav_items !== undefined
        ? { mobile_bottom_nav_items: normalizeMobileBottomNavItems(patch.mobile_bottom_nav_items) } : {}),
    });
    setStartupTheme(null);
    apply(optimistic);
    try {
      await enqueue(async () => {
        if (generation !== epoch.current) return;
        if (userId) {
          const pending = await readPendingPreferences(userId);
          if (generation !== epoch.current) return;
          await writePendingPreferences(userId, { ...pending, ...patch });
        }
        await cachePreferences(optimistic, userId || undefined);
      });
    } catch (error) {
      if (generation === epoch.current && version === revision.current) apply(previous);
      throw error;
    }
    if (generation === epoch.current && onlineRef.current) void refreshPreferences();
    return optimistic;
  }, [apply, enqueue, refreshPreferences, userId]);

  // A pre-auth cache can be empty or stale. Use it only if restoration
  // actually ends on the signed-out screen, never between two launch frames.
  useEffect(() => {
    if ((Platform.OS === 'android' || Platform.OS === 'ios') && !userId && !owner && !restoringSession && !loading) {
      setStartupTheme(preferences.theme_mode);
    }
  }, [loading, owner, preferences.theme_mode, restoringSession, userId]);

  const value = useMemo(
    () => ({
      preferences: startupTheme && (owner !== userId || loading || (!userId && restoringSession))
        ? { ...DEFAULT_PREFERENCES, theme_mode: startupTheme }
        : owner === userId ? preferences : DEFAULT_PREFERENCES,
      homePins,
      loading: owner !== userId || loading,
      refreshPreferences,
      savePreferences,
    }),
    [homePins, loading, owner, preferences, refreshPreferences, restoringSession, savePreferences, startupTheme, userId],
  );

  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function usePreferences(): PreferencesContextValue {
  const value = useContext(PreferencesContext);
  if (!value) {
    throw new Error('usePreferences must be used within PreferencesProvider');
  }
  return value;
}

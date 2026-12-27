import { NativeSearchRow } from '../../components/ui/NativeSearchRow';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { canAccessAdminSection } from '../../account/accountNavigation';
import * as departmentsApi from '../../api/departmentsApi';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens } from '../../theme/workspaceTokens';
import { IconBlock } from '../../components/ui/WorkspaceVisuals';
import {
  AccountLoading,
  AccountPrimaryButton,
  AccountScreenScaffold,
  AccountSecondaryButton,
  AccountSectionCard,
  AccountStatusText,
} from './AccountChrome';
import { goBackOrReplace } from './accountBack';

export function NativeAdminDepartmentsScreen() {
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const allowed = canAccessAdminSection('departments', { user, hasPermission });
  const [departments, setDepartments] = useState<departmentsApi.DepartmentRecord[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const memberRequestRef = useRef(0);
  const departmentRequestRef = useRef(0);
  const [memberships, setMemberships] = useState<departmentsApi.DepartmentMember[]>([]);
  const [draftManagerIds, setDraftManagerIds] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [membersLoading, setMembersLoading] = useState(false);
  // «Сохранить руководителей» отправляет весь список: без успешной загрузки
  // состава пустой draftManagerIds деактивировал бы всех руководителей.
  const [membersLoaded, setMembersLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState<'users' | 'ad' | ''>('');
  const [status, setStatus] = useState({ error: '', message: '' });

  const loadDepartments = useCallback(async () => {
    const lease = ++departmentRequestRef.current;
    if (!allowed || offlineMode) { setLoading(false); return; }
    setLoading(true);
    try {
      const items = await departmentsApi.listDepartments();
      if (lease !== departmentRequestRef.current) return;
      setDepartments(items);
    } catch (error) {
      if (lease !== departmentRequestRef.current) return;
      setStatus({ error: formatApiError(error, 'Не удалось загрузить отделы.'), message: '' });
    } finally {
      if (lease === departmentRequestRef.current) setLoading(false);
    }
  }, [allowed, offlineMode, user?.id]);

  const filteredDepartments = useMemo(() => {
    const query = search.trim().toLocaleLowerCase('ru');
    if (!query) return departments;
    return departments.filter((item) => String(item.name || '').toLocaleLowerCase('ru').includes(query));
  }, [departments, search]);

  useEffect(() => {
    setSelectedId((current) => (
      filteredDepartments.some((item) => String(item.id) === String(current))
        ? current
        : String(filteredDepartments[0]?.id || '')
    ));
  }, [filteredDepartments]);

  const loadMembers = useCallback(async (departmentId: string) => {
    const lease = ++memberRequestRef.current;
    const current = () => lease === memberRequestRef.current && selectedIdRef.current === departmentId;
    setMemberships([]);
    setDraftManagerIds([]);
    setMembersLoaded(false);
    if (!departmentId || !allowed || offlineMode) {
      setMembersLoading(false);
      return;
    }
    setMembersLoading(true);
    try {
      const items = await departmentsApi.getDepartmentMembers(departmentId);
      if (!current()) return;
      setMemberships(items);
      setDraftManagerIds(items
        .filter((item) => String(item.role || '') === 'manager' && item.is_active !== false)
        .map((item) => Number(item.user_id))
        .filter((item) => Number.isInteger(item) && item > 0));
      setMembersLoaded(true);
    } catch (error) {
      if (!current()) return;
      setStatus({ error: formatApiError(error, 'Не удалось загрузить состав отдела.'), message: '' });
    } finally {
      if (current()) setMembersLoading(false);
    }
  }, [allowed, offlineMode, user?.id]);

  useEffect(() => {
    if (allowed) void loadDepartments();
    return () => { departmentRequestRef.current += 1; };
  }, [allowed, loadDepartments]);

  useEffect(() => {
    if (allowed) void loadMembers(selectedId);
    return () => { memberRequestRef.current += 1; };
  }, [allowed, loadMembers, selectedId]);

  const members = useMemo(() => {
    const byId = new Map<number, { user_id: number; user: departmentsApi.DepartmentMember['user']; roles: string[] }>();
    memberships.forEach((membership) => {
      const userId = Number(membership.user_id || 0);
      if (!Number.isInteger(userId) || userId <= 0) return;
      const current = byId.get(userId) || { user_id: userId, user: membership.user || null, roles: [] };
      if (membership.user && !current.user) current.user = membership.user;
      if (membership.is_active !== false) current.roles.push(String(membership.role || 'member'));
      byId.set(userId, current);
    });
    return Array.from(byId.values()).sort((left, right) => (
      String(left.user?.full_name || left.user?.username || '').localeCompare(
        String(right.user?.full_name || right.user?.username || ''),
        'ru',
      )
    ));
  }, [memberships]);

  const saveManagers = useCallback(async () => {
    if (!selectedId || membersLoading || !membersLoaded || saving || offlineMode || !allowed) return;
    const lease = memberRequestRef.current;
    setSaving(true);
    try {
      await departmentsApi.setDepartmentManagers(selectedId, draftManagerIds);
      if (lease !== memberRequestRef.current) return;
      setStatus({ error: '', message: 'Руководители сохранены.' });
      await loadMembers(selectedId);
    } catch (error) {
      if (lease !== memberRequestRef.current) return;
      setStatus({ error: formatApiError(error, 'Не удалось сохранить руководителей.'), message: '' });
    } finally {
      setSaving(false);
    }
  }, [allowed, draftManagerIds, loadMembers, membersLoaded, membersLoading, offlineMode, saving, selectedId]);

  const confirmSync = useCallback((source: 'users' | 'ad') => {
    if (syncing || offlineMode || !allowed) return;
    const fromAd = source === 'ad';
    Alert.alert(
      fromAd ? 'Синхронизировать отделы из AD?' : 'Синхронизировать отделы из пользователей?',
      'Состав справочника отделов будет обновлён. Назначения руководителей сохранятся.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Синхронизировать',
          onPress: () => {
            setSyncing(source);
            setStatus({ error: '', message: '' });
            void (fromAd
              ? departmentsApi.syncDepartmentsFromAd()
              : departmentsApi.syncDepartmentsFromUsers())
              .then(async () => {
                setStatus({
                  error: '',
                  message: fromAd
                    ? 'Отделы синхронизированы из AD.'
                    : 'Отделы синхронизированы из пользователей.',
                });
                await loadDepartments();
                // Memberships change during sync (transfers deactivate old
                // rows): reloading only departments would let an admin assign
                // a manager to a member who already moved away.
                if (selectedId) await loadMembers(selectedId);
              })
              .catch((error) => {
                setStatus({
                  error: formatApiError(
                    error,
                    fromAd ? 'Не удалось синхронизировать из AD.' : 'Не удалось синхронизировать отделы.',
                  ),
                  message: '',
                });
              })
              .finally(() => setSyncing(''));
          },
        },
      ],
    );
  }, [allowed, loadDepartments, loadMembers, offlineMode, selectedId, syncing]);

  if (!allowed) {
    return (
      <AccountScreenScaffold title="Отделы" tokens={tokens} onBack={() => goBackOrReplace('/(shell)/menu/admin')}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Нужно право departments.manage.">
          {null}
        </AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  return (
    <AccountScreenScaffold
      title="Отделы"
      tokens={tokens}
      onBack={() => goBackOrReplace('/(shell)/menu/admin')}
      onRefresh={() => { void loadDepartments(); }}
      refreshing={loading}
    >
      <AccountStatusText tokens={tokens} error={status.error} message={status.message} />
      {offlineMode ? <Text accessibilityRole="alert" style={{ color: tokens.warning }}>Нет подключения. Управление отделами доступно после восстановления сети.</Text> : null}
      <View style={styles.actions}>
        <AccountSecondaryButton
          tokens={tokens}
          disabled={Boolean(syncing) || offlineMode}
          loading={syncing === 'users'}
          label="Синхронизация из пользователей"
          onPress={() => confirmSync('users')}
        />
        <AccountSecondaryButton
          tokens={tokens}
          disabled={Boolean(syncing) || offlineMode}
          loading={syncing === 'ad'}
          label="Синхронизация из AD"
          onPress={() => confirmSync('ad')}
        />
      </View>
      <NativeSearchRow tokens={tokens} accessibilityLabel="Поиск отдела" placeholder="Поиск отдела"
        value={search} onChangeText={setSearch} onClear={() => setSearch('')} />
      {loading && departments.length === 0 ? <AccountLoading tokens={tokens} /> : filteredDepartments.length === 0 ? (
        <Text style={{ color: tokens.textSecondary, marginTop: 12 }}>Отделы не найдены.</Text>
      ) : filteredDepartments.map((item) => {
        const selected = String(item.id) === selectedId;
        return (
          <Pressable
            key={String(item.id)}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            accessibilityLabel={`Отдел ${item.name || item.id}`}
            onPress={() => setSelectedId(String(item.id))}
            style={[
              styles.row,
              {
                borderColor: selected ? tokens.selectedBorder : tokens.borderSoft,
                backgroundColor: selected ? tokens.selected : tokens.panelSolid,
              },
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <IconBlock icon={selected ? 'check' : 'office-building-outline'} size={36} />
              <Text style={{ flex: 1, color: tokens.textPrimary, fontFamily: 'Manrope', fontSize: 16, fontWeight: '800' }}>{item.name || 'Отдел'}</Text>
            </View>
            <Text style={{ color: tokens.textSecondary, fontSize: 12 }}>
              Сотрудников: {item.members_count ?? '—'} · руководителей: {item.managers_count ?? '—'}
            </Text>
          </Pressable>
        );
      })}
      <AccountSectionCard tokens={tokens} title="Состав" description="Отметьте руководителей и сохраните.">
        {membersLoading ? <AccountLoading tokens={tokens} /> : members.length === 0 ? (
          <Text style={{ color: tokens.textSecondary }}>Нет сотрудников в отделе.</Text>
        ) : members.map((item) => {
          const checked = draftManagerIds.includes(item.user_id);
          return (
            <View key={item.user_id} style={styles.member}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: tokens.textPrimary, fontWeight: '700' }}>
                  {item.user?.full_name || item.user?.username || item.user_id}
                </Text>
                <Text style={{ color: tokens.textSecondary, fontSize: 12 }}>
                  {item.user?.job_title || item.roles.join(', ') || 'сотрудник'}
                </Text>
              </View>
              <Switch
                value={checked}
                onValueChange={(value) => setDraftManagerIds((current) => (
                  value ? [...current, item.user_id] : current.filter((id) => id !== item.user_id)
                ))}
              />
            </View>
          );
        })}
        <AccountPrimaryButton
          tokens={tokens}
          disabled={!selectedId || membersLoading || !membersLoaded || offlineMode}
          loading={saving}
          label="Сохранить руководителей"
          onPress={() => { void saveManagers(); }}
        />
      </AccountSectionCard>
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  actions: { gap: 6 },
  row: { borderWidth: 1, borderRadius: 19, padding: 12, marginTop: 8, gap: 7 },
  member: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 8 },
});

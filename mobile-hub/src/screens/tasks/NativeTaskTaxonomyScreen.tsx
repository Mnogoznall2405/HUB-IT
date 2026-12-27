import { HeaderCreateButton } from '../../components/ui/HeaderCreateButton';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { formatApiError } from '../../api/formatError';
import {
  createTaskObject,
  createTaskProject,
  getTaskObjects,
  getTaskProjects,
  updateTaskObject,
  updateTaskProject,
  type TaskObject,
  type TaskProject,
} from '../../api/taskApi';
import { useAuth } from '../../auth/AuthContext';
import { TaskSheet } from '../../components/tasks/TaskDetailPanels';
import { useAndroidBackHandler } from '../../chat/useAndroidBackHandler';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import {
  AccountLoading,
  AccountPrimaryButton,
  AccountScreenScaffold,
  AccountSecondaryButton,
  AccountSectionCard,
} from '../account/AccountChrome';

type TaxonomyDraft = { name: string; code: string; description: string; isActive: boolean };

function draftFrom(item: TaskProject | TaskObject): TaxonomyDraft {
  return {
    name: String(item.name || ''),
    code: String(item.code || ''),
    description: String(item.description || ''),
    // Backend stores is_active as INTEGER 0/1 — `0 !== false` is true, so
    // strict-boolean checks silently re-enable disabled items on save.
    isActive: item.is_active === undefined || item.is_active === null ? true : Boolean(item.is_active),
  };
}

function TaxonomyFields({ draft, tokens, prefix, onChange }: {
  draft: TaxonomyDraft;
  tokens: FluentTokens;
  prefix: string;
  onChange: (next: TaxonomyDraft) => void;
}) {
  return (
    <View style={styles.fields}>
      <TextInput
        testID={`${prefix}-name`}
        value={draft.name}
        onChangeText={(name) => onChange({ ...draft, name })}
        accessibilityLabel="Название"
        placeholder="Название"
        placeholderTextColor={tokens.textTertiary}
        style={[styles.input, { color: tokens.textPrimary, borderColor: tokens.borderSoft, backgroundColor: tokens.pageBg }]}
      />
      <TextInput
        testID={`${prefix}-code`}
        value={draft.code}
        onChangeText={(code) => onChange({ ...draft, code })}
        accessibilityLabel="Код"
        autoCapitalize="characters"
        placeholder="Код (необязательно)"
        placeholderTextColor={tokens.textTertiary}
        style={[styles.input, { color: tokens.textPrimary, borderColor: tokens.borderSoft, backgroundColor: tokens.pageBg }]}
      />
      <TextInput
        testID={`${prefix}-description`}
        value={draft.description}
        onChangeText={(description) => onChange({ ...draft, description })}
        accessibilityLabel="Описание"
        multiline
        placeholder="Описание"
        placeholderTextColor={tokens.textTertiary}
        style={[styles.input, styles.description, { color: tokens.textPrimary, borderColor: tokens.borderSoft, backgroundColor: tokens.pageBg }]}
      />
      <Pressable
        testID={`${prefix}-active`}
        onPress={() => onChange({ ...draft, isActive: !draft.isActive })}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: draft.isActive }}
        style={styles.activeRow}
      >
        <MaterialCommunityIcons name={draft.isActive ? 'checkbox-marked' : 'checkbox-blank-outline'} size={22} color={draft.isActive ? tokens.primary : tokens.iconMuted} />
        <Text style={[styles.activeLabel, { color: tokens.textPrimary }]}>{draft.isActive ? 'Активен' : 'Отключён'}</Text>
      </Pressable>
    </View>
  );
}

export function NativeTaskTaxonomyScreen() {
  const { hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const allowed = hasPermission('tasks.write');
  const [projects, setProjects] = useState<TaskProject[]>([]);
  const [objects, setObjects] = useState<TaskObject[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [creating, setCreating] = useState<'project' | 'object' | null>(null);
  const selectedProject = projects.find(item => item.id === selectedProjectId);
  const back = () => {
    if (selectedProject) {
      setSelectedProjectId('');
      setMessage('');
      setError('');
    } else router.back();
  };
  useAndroidBackHandler(() => {
    if (!selectedProject || !allowed) return false;
    back();
    return true;
  });
  const [editingProjectId, setEditingProjectId] = useState('');
  const [editingObjectId, setEditingObjectId] = useState('');
  const [projectDraft, setProjectDraft] = useState<TaxonomyDraft>({ name: '', code: '', description: '', isActive: true });
  const [objectDraft, setObjectDraft] = useState<TaxonomyDraft>({ name: '', code: '', description: '', isActive: true });
  const [newProject, setNewProject] = useState<TaxonomyDraft>({ name: '', code: '', description: '', isActive: true });
  const [newObject, setNewObject] = useState<TaxonomyDraft>({ name: '', code: '', description: '', isActive: true });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async (refresh = false) => {
    if (offlineMode) { setLoading(false); setRefreshing(false); return; }
    refresh ? setRefreshing(true) : setLoading(true);
    setError('');
    try {
      const [nextProjects, nextObjects] = await Promise.all([
        getTaskProjects({ includeInactive: true }),
        getTaskObjects({ includeInactive: true }),
      ]);
      setProjects(nextProjects);
      setObjects(nextObjects);
      setSelectedProjectId((current) => current && nextProjects.some((item) => item.id === current)
        ? current
        : '');
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось загрузить проекты и объекты.'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [offlineMode]);

  useEffect(() => {
    if (allowed) void load();
  }, [allowed, load]);

  const visibleObjects = useMemo(
    () => objects.filter((item) => String(item.project_id) === selectedProjectId),
    [objects, selectedProjectId],
  );

  const runMutation = async (operation: () => Promise<void>, successMessage: string) => {
    if (offlineMode || saving) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      await operation();
      setCreating(null);
      setMessage(successMessage);
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось сохранить справочник.'));
    } finally {
      setSaving(false);
    }
  };

  const saveProject = async (item: TaskProject) => {
    const name = projectDraft.name.trim();
    if (!name) {
      setError('Укажите название проекта.');
      return;
    }
    await runMutation(async () => {
      const updated = await updateTaskProject(String(item.id), {
        name,
        code: projectDraft.code.trim(),
        description: projectDraft.description.trim(),
        is_active: projectDraft.isActive,
      });
      setProjects((current) => current.map((entry) => entry.id === item.id ? updated : entry));
      setEditingProjectId('');
    }, 'Проект обновлён.');
  };

  const saveObject = async (item: TaskObject) => {
    const name = objectDraft.name.trim();
    if (!name) {
      setError('Укажите название объекта.');
      return;
    }
    await runMutation(async () => {
      const updated = await updateTaskObject(String(item.id), {
        project_id: selectedProjectId,
        name,
        code: objectDraft.code.trim(),
        description: objectDraft.description.trim(),
        is_active: objectDraft.isActive,
      });
      setObjects((current) => current.map((entry) => entry.id === item.id ? updated : entry));
      setEditingObjectId('');
    }, 'Объект обновлён.');
  };

  const addProject = async () => {
    const name = newProject.name.trim();
    if (!name) {
      setError('Укажите название нового проекта.');
      return;
    }
    await runMutation(async () => {
      const created = await createTaskProject({
        name,
        code: newProject.code.trim(),
        description: newProject.description.trim(),
        is_active: newProject.isActive,
      });
      setProjects((current) => [...current, created]);
      setSelectedProjectId(String(created.id));
      setNewProject({ name: '', code: '', description: '', isActive: true });
    }, 'Проект создан.');
  };

  const addObject = async () => {
    const name = newObject.name.trim();
    if (!selectedProjectId) {
      setError('Сначала создайте или выберите проект.');
      return;
    }
    if (!name) {
      setError('Укажите название нового объекта.');
      return;
    }
    await runMutation(async () => {
      const created = await createTaskObject({
        project_id: selectedProjectId,
        name,
        code: newObject.code.trim(),
        description: newObject.description.trim(),
        is_active: newObject.isActive,
      });
      setObjects((current) => [...current, created]);
      setNewObject({ name: '', code: '', description: '', isActive: true });
    }, 'Объект создан.');
  };

  if (!allowed) {
    return (
      <AccountScreenScaffold title="Проекты задач" onBack={() => router.back()} tokens={tokens}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Нужно право tasks.write.">{null}</AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  return (
    <AccountScreenScaffold
      title={selectedProject ? 'Объекты проекта' : 'Проекты и объекты'}
      onBack={back}
      tokens={tokens}
      refreshing={refreshing}
      onRefresh={offlineMode || saving ? undefined : () => { void load(true); }}
      rightAction={!loading ? (
        <HeaderCreateButton backgroundColor={tokens.primary} color="#fff" testID="native-task-taxonomy-add"
          label={selectedProject ? 'Создать объект' : 'Создать проект'} disabled={offlineMode || saving}
          onPress={() => { setError(''); setMessage(''); setCreating(selectedProject ? 'object' : 'project'); }} />
      ) : undefined}
    >
      {offlineMode ? <Text accessibilityRole="alert" style={[styles.status, { color: tokens.warning }]}>Офлайн: изменение справочников отключено.</Text> : null}
      {error ? <Text accessibilityRole="alert" style={[styles.status, { color: tokens.error }]}>{error}</Text> : null}
      {message ? <Text accessibilityLiveRegion="polite" style={[styles.status, { color: tokens.success }]}>{message}</Text> : null}
      {loading ? <AccountLoading tokens={tokens} /> : null}

      {!loading ? (
        <>
          <AccountSectionCard tokens={tokens} title={selectedProject ? 'Выбранный проект' : 'Проекты'}>
            {!projects.length ? <Text style={{ color: tokens.textSecondary }}>Нет доступных проектов.</Text> : null}
            {(selectedProject ? [selectedProject] : projects).map((item) => (
              <View key={item.id} style={[styles.item, { borderBottomColor: tokens.borderSoft }]}> 
                {editingProjectId === item.id ? (
                  <TaskSheet title="Изменить проект" tokens={tokens} busy={saving} onClose={() => setEditingProjectId('')}>
                    {error ? <Text accessibilityRole="alert" style={{ color: tokens.error }}>{error}</Text> : null}
                    <TaxonomyFields draft={projectDraft} tokens={tokens} prefix={`native-task-project-edit-${item.id}`} onChange={setProjectDraft} />
                    {!projectDraft.isActive ? <Text style={{ color: tokens.warning }}>Проект исчезнет из новых форм. Старые задачи останутся.</Text> : null}
                    <View style={styles.buttonRow}>
                      <View style={styles.flex}><AccountSecondaryButton tokens={tokens} label="Отмена" disabled={saving} onPress={() => setEditingProjectId('')} /></View>
                      <View style={styles.flex}><AccountPrimaryButton testID={`native-task-project-save-${item.id}`} tokens={tokens} label={saving ? 'Сохраняем…' : 'Сохранить'} disabled={saving || offlineMode} onPress={() => { void saveProject(item); }} /></View>
                    </View>
                  </TaskSheet>
                ) : (
                  <View style={styles.itemSummary}>
                    <MaterialCommunityIcons name={selectedProject ? 'folder-open-outline' : 'folder-outline'} size={24} color={tokens.accentText} />
                    <Pressable
                      testID={`native-task-project-${item.id}`}
                      onPress={() => { if (selectedProject) back(); else { setSelectedProjectId(String(item.id)); setMessage(''); } }}
                      accessibilityRole="button"
                      accessibilityHint={selectedProject ? 'Вернуться к списку проектов' : 'Открыть объекты проекта'}
                      accessibilityState={{ selected: selectedProjectId === String(item.id) }}
                      style={[styles.flex, styles.projectButton]}
                    >
                      <Text style={[styles.itemTitle, { color: tokens.textPrimary }]}>{item.name}</Text>
                      <Text style={[styles.itemMeta, { color: tokens.textSecondary }]}>{item.code || 'Без кода'} · {draftFrom(item).isActive ? 'активен' : 'отключён'}</Text>
                    </Pressable>
                    <Pressable
                      testID={`native-task-project-edit-open-${item.id}`}
                      disabled={offlineMode || saving}
                      onPress={() => { setError(''); setEditingProjectId(String(item.id)); setProjectDraft(draftFrom(item)); }}
                      accessibilityRole="button"
                      accessibilityLabel={`Редактировать проект ${item.name}`}
                      style={styles.iconButton}
                    >
                      <MaterialCommunityIcons name="pencil-outline" size={21} color={tokens.accentText} />
                    </Pressable>
                  </View>
                )}
              </View>
            ))}
          </AccountSectionCard>
          {creating === 'project' ? (
            <TaskSheet title="Новый проект" tokens={tokens} busy={saving} onClose={() => setCreating(null)}>
            {error ? <Text accessibilityRole="alert" style={{ color: tokens.error }}>{error}</Text> : null}
            <TaxonomyFields draft={newProject} tokens={tokens} prefix="native-task-project-new" onChange={setNewProject} />
            <AccountPrimaryButton testID="native-task-project-create" tokens={tokens} label={saving ? 'Создаём…' : 'Создать проект'} disabled={saving || offlineMode} onPress={() => { void addProject(); }} />
            </TaskSheet>
          ) : null}

          {selectedProject ? (
          <AccountSectionCard tokens={tokens} title={`Объекты · ${visibleObjects.length}`}>
            {!visibleObjects.length ? <Text style={{ color: tokens.textSecondary }}>В проекте пока нет объектов.</Text> : null}
            {visibleObjects.map((item) => (
              <View key={item.id} style={[styles.item, { borderBottomColor: tokens.borderSoft }]}> 
                {editingObjectId === item.id ? (
                  <TaskSheet title="Изменить объект" tokens={tokens} busy={saving} onClose={() => setEditingObjectId('')}>
                    {error ? <Text accessibilityRole="alert" style={{ color: tokens.error }}>{error}</Text> : null}
                    <Text style={{ color: tokens.textSecondary }}>Проект: {selectedProject.name}</Text>
                    <TaxonomyFields draft={objectDraft} tokens={tokens} prefix={`native-task-object-edit-${item.id}`} onChange={setObjectDraft} />
                    {!objectDraft.isActive ? <Text style={{ color: tokens.warning }}>Объект исчезнет из новых форм. Старые задачи останутся.</Text> : null}
                    <View style={styles.buttonRow}>
                      <View style={styles.flex}><AccountSecondaryButton tokens={tokens} label="Отмена" disabled={saving} onPress={() => setEditingObjectId('')} /></View>
                      <View style={styles.flex}><AccountPrimaryButton testID={`native-task-object-save-${item.id}`} tokens={tokens} label={saving ? 'Сохраняем…' : 'Сохранить'} disabled={saving || offlineMode} onPress={() => { void saveObject(item); }} /></View>
                    </View>
                  </TaskSheet>
                ) : (
                  <View style={styles.itemSummary}>
                    <MaterialCommunityIcons name="map-marker-outline" size={24} color={tokens.accentText} />
                    <View style={styles.flex}>
                      <Text style={[styles.itemTitle, { color: tokens.textPrimary }]}>{item.name}</Text>
                      <Text style={[styles.itemMeta, { color: tokens.textSecondary }]}>{item.code || 'Без кода'} · {draftFrom(item).isActive ? 'активен' : 'отключён'}</Text>
                    </View>
                    <Pressable
                      testID={`native-task-object-edit-open-${item.id}`}
                      disabled={offlineMode || saving}
                      onPress={() => { setError(''); setEditingObjectId(String(item.id)); setObjectDraft(draftFrom(item)); }}
                      accessibilityRole="button"
                      accessibilityLabel={`Редактировать объект ${item.name}`}
                      style={styles.iconButton}
                    >
                      <MaterialCommunityIcons name="pencil-outline" size={21} color={tokens.accentText} />
                    </Pressable>
                  </View>
                )}
              </View>
            ))}
            {creating === 'object' ? (
              <TaskSheet title="Новый объект" tokens={tokens} busy={saving} onClose={() => setCreating(null)}>
                {error ? <Text accessibilityRole="alert" style={{ color: tokens.error }}>{error}</Text> : null}
                <Text style={{ color: tokens.textSecondary }}>Проект: {selectedProject.name}</Text>
                <TaxonomyFields draft={newObject} tokens={tokens} prefix="native-task-object-new" onChange={setNewObject} />
                <AccountPrimaryButton testID="native-task-object-create" tokens={tokens} label={saving ? 'Создаём…' : 'Создать объект'} disabled={saving || offlineMode} onPress={() => { void addObject(); }} />
              </TaskSheet>
            ) : null}
          </AccountSectionCard>
          ) : null}
          <View style={[styles.info, { backgroundColor: tokens.accentSoft }]}>
            <MaterialCommunityIcons name="information-outline" size={21} color={tokens.accentText} />
            <Text style={[styles.flex, { color: tokens.textSecondary }]}>Отключённые проекты и объекты скрыты в новых формах. История задач сохраняется.</Text>
          </View>
        </>
      ) : null}
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  info: { padding: 12, borderRadius: 14, flexDirection: 'row', gap: 10 },
  projectButton: { minHeight: 44, justifyContent: 'center' },
  flex: { flex: 1, minWidth: 0 },
  status: { fontSize: 13, lineHeight: 18, fontWeight: '700' },
  item: { paddingVertical: 4, borderBottomWidth: StyleSheet.hairlineWidth },
  itemSummary: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 8 },
  itemTitle: { fontSize: 15, lineHeight: 20, fontWeight: '800' },
  itemMeta: { marginTop: 2, fontSize: 12, fontWeight: '600' },
  iconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  fields: { gap: 8 },
  input: { minHeight: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 10, fontSize: 14 },
  description: { minHeight: 78, paddingTop: 10, textAlignVertical: 'top' },
  activeRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
  activeLabel: { fontSize: 14, fontWeight: '700' },
  buttonRow: { flexDirection: 'row', gap: 8, marginTop: 8 },
  subheading: { marginTop: 14, marginBottom: 8, fontSize: 14, fontWeight: '900' },
});

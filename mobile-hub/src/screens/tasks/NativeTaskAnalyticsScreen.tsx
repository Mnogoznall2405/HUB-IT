import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { router } from 'expo-router';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { formatApiError } from '../../api/formatError';
import { TaskSection, TaskSheet } from '../../components/tasks/TaskDetailPanels';
import { russianDateFormat } from '../../utils/formatTime';
import {
  getTaskAnalytics,
  getTaskObjects,
  getTaskProjects,
  searchTaskAssignees,
  type TaskAnalyticsDateBasis,
  type TaskAnalyticsGroup,
  type TaskAnalyticsParams,
  type TaskAnalyticsPayload,
  type TaskAssignee,
  type TaskObject,
  type TaskProject,
} from '../../api/taskApi';
import { useAuth } from '../../auth/AuthContext';
import { shareNativeFile } from '../../files/nativeAttachmentDownloads';
import { usePreferences } from '../../preferences/PreferencesContext';
import { downloadNativeTaskAnalytics } from '../../tasks/nativeTaskFiles';
import { useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import {
  AccountLoading,
  AccountPrimaryButton,
  AccountScreenScaffold,
  AccountSecondaryButton,
  AccountSectionCard,
} from '../account/AccountChrome';

type PeriodPreset = '7d' | '30d' | 'month' | 'quarter' | 'year' | 'custom';

type AnalyticsFilters = {
  preset: PeriodPreset;
  startDate: string;
  endDate: string;
  dateBasis: TaskAnalyticsDateBasis;
  projectIds: string[];
  objectIds: string[];
  participantUserIds: number[];
};

const PERIOD_OPTIONS: Array<{ value: PeriodPreset; label: string }> = [
  { value: '7d', label: '7 дней' },
  { value: '30d', label: '30 дней' },
  { value: 'month', label: 'Месяц' },
  { value: 'quarter', label: 'Квартал' },
  { value: 'year', label: 'Год' },
  { value: 'custom', label: 'Свои даты' },
];

const DATE_BASIS_OPTIONS: Array<{ value: TaskAnalyticsDateBasis; label: string }> = [
  { value: 'protocol_date', label: 'Постановка' },
  { value: 'completed_at', label: 'Завершение' },
  { value: 'due_at', label: 'Срок' },
];

function dateInput(value: Date): string {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function taskAnalyticsRange(preset: PeriodPreset, now = new Date()): Pick<AnalyticsFilters, 'startDate' | 'endDate'> {
  if (preset === 'custom') return { startDate: '', endDate: '' };
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(end);
  if (preset === '7d') start.setDate(start.getDate() - 6);
  else if (preset === '30d') start.setDate(start.getDate() - 29);
  else if (preset === 'month') start.setDate(1);
  else if (preset === 'quarter') start.setMonth(Math.floor(start.getMonth() / 3) * 3, 1);
  else start.setMonth(0, 1);
  return { startDate: dateInput(start), endDate: dateInput(end) };
}

function validDateInput(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00`);
  return !Number.isNaN(parsed.getTime()) && dateInput(parsed) === value;
}

function initialFilters(): AnalyticsFilters {
  return {
    preset: '30d',
    ...taskAnalyticsRange('30d'),
    dateBasis: 'protocol_date',
    projectIds: [],
    objectIds: [],
    participantUserIds: [],
  };
}

function toApiParams(filters: AnalyticsFilters): TaskAnalyticsParams {
  return {
    start_date: filters.startDate,
    end_date: filters.endDate,
    date_basis: filters.dateBasis,
    project_ids: filters.projectIds,
    object_ids: filters.objectIds,
    participant_user_ids: filters.participantUserIds,
  };
}

function toggleValue<T extends string | number>(items: T[], value: T): T[] {
  return items.includes(value) ? items.filter((item) => item !== value) : [...items, value];
}

function CompletionRing({ percent, tokens }: { percent: number; tokens: FluentTokens }) {
  const angle = Math.min(100, Math.max(0, percent)) * 3.6;
  return (
    <View accessibilityRole="progressbar" accessible accessibilityLabel="Выполнение"
      accessibilityValue={{ min: 0, max: 100, now: Math.round(angle / 3.6) }}
      style={[styles.ring, { backgroundColor: tokens.borderSoft }]}>
      {/* Each half clips a rotating semicircle around the same centre. */}
      {[0, 180].map(start => (
        <View key={start} style={[styles.half, { left: start ? 0 : 50 }]}>
          <View style={[styles.disk, {
            left: start ? 0 : -50,
            transform: [{ rotate: `${Math.max(start, Math.min(start + 180, angle))}deg` }],
          }]}>
            <View style={[styles.half, { left: 0, backgroundColor: tokens.success }]} />
          </View>
        </View>
      ))}
      <View style={[styles.ringCenter, { backgroundColor: tokens.panelSolid }]}>
        <Text adjustsFontSizeToFit numberOfLines={1} style={[styles.metricValue, { color: tokens.textPrimary }]}>{percent}%</Text>
      </View>
    </View>
  );
}

function Metric({ label, value, color, tokens }: {
  label: string;
  value: string | number;
  color?: string;
  tokens: FluentTokens;
}) {
  return (
    <View style={[styles.metric, { borderColor: tokens.borderSoft, backgroundColor: tokens.pageBg }]}> 
      <Text style={[styles.metricValue, { color: color || tokens.textPrimary }]}>{value}</Text>
      <Text style={[styles.metricLabel, { color: tokens.textSecondary }]}>{label}</Text>
    </View>
  );
}

function ChoiceChip<T extends string>({ value, label, selected, tokens, onPress }: {
  value: T;
  label: string;
  selected: boolean;
  tokens: FluentTokens;
  onPress: (value: T) => void;
}) {
  return (
    <Pressable
      onPress={() => onPress(value)}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      style={[
        styles.chip,
        {
          backgroundColor: selected ? tokens.selected : tokens.pageBg,
          borderColor: selected ? tokens.selectedBorder : tokens.borderSoft,
        },
      ]}
    >
      <Text style={[styles.chipText, { color: selected ? tokens.primary : tokens.textSecondary }]}>{label}</Text>
    </Pressable>
  );
}

function FilterOption({ label, subtitle, selected, tokens, onPress, testID }: {
  label: string;
  subtitle?: string;
  selected: boolean;
  tokens: FluentTokens;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected }}
      style={[styles.filterOption, { borderBottomColor: tokens.borderSoft }]}
    >
      <MaterialCommunityIcons
        name={selected ? 'checkbox-marked' : 'checkbox-blank-outline'}
        size={22}
        color={selected ? tokens.primary : tokens.iconMuted}
      />
      <View style={styles.flex}>
        <Text style={[styles.filterLabel, { color: tokens.textPrimary }]}>{label}</Text>
        {subtitle ? <Text style={[styles.filterSubtitle, { color: tokens.textSecondary }]}>{subtitle}</Text> : null}
      </View>
    </Pressable>
  );
}

// Editing a date must not rebuild every project, object and participant row.
const AnalyticsDirectories = memo(function AnalyticsDirectories({
  tokens, projects, objects, participants, projectIds, objectIds, participantUserIds, setFilters,
}: Pick<AnalyticsFilters, 'projectIds' | 'objectIds' | 'participantUserIds'> & {
  tokens: FluentTokens;
  projects: TaskProject[];
  objects: TaskObject[];
  participants: TaskAssignee[];
  setFilters: Dispatch<SetStateAction<AnalyticsFilters>>;
}) {
  const projectNames = useMemo(() => new Map(projects.map(item => [String(item.id), item.name])), [projects]);
  const objectsById = useMemo(() => new Map(objects.map(item => [String(item.id), item])), [objects]);
  const selectedProjects = useMemo(() => new Set(projectIds), [projectIds]);
  const selectedObjects = useMemo(() => new Set(objectIds), [objectIds]);
  const selectedParticipants = useMemo(() => new Set(participantUserIds), [participantUserIds]);
  const visibleObjects = useMemo(() => selectedProjects.size
    ? objects.filter(item => selectedProjects.has(String(item.project_id)))
    : objects, [selectedProjects, objects]);
  return (
    <>
      {projects.length ? (
        <View>
          <Text style={[styles.fieldTitle, { color: tokens.textSecondary }]}>Проекты</Text>
          {projects.map((item) => (
            <FilterOption
              key={item.id}
              testID={`native-task-analytics-project-${item.id}`}
              label={item.name}
              subtitle={item.code || undefined}
              selected={selectedProjects.has(String(item.id))}
              tokens={tokens}
              onPress={() => setFilters((current) => {
                const projectIds = toggleValue(current.projectIds, String(item.id));
                const objectIds = current.objectIds.filter((objectId) => {
                  const object = objectsById.get(objectId);
                  return object ? projectIds.includes(String(object.project_id)) : false;
                });
                return { ...current, projectIds, objectIds };
              })}
            />
          ))}
        </View>
      ) : null}

      {visibleObjects.length ? (
        <View>
          <Text style={[styles.fieldTitle, { color: tokens.textSecondary }]}>Объекты</Text>
          {visibleObjects.map((item) => (
            <FilterOption
              key={item.id}
              testID={`native-task-analytics-object-${item.id}`}
              label={item.name}
              subtitle={projectNames.get(String(item.project_id))}
              selected={selectedObjects.has(String(item.id))}
              tokens={tokens}
              onPress={() => setFilters((current) => ({
                ...current,
                objectIds: toggleValue(current.objectIds, String(item.id)),
              }))}
            />
          ))}
        </View>
      ) : null}

      {participants.length ? (
        <View>
          <Text style={[styles.fieldTitle, { color: tokens.textSecondary }]}>Исполнители</Text>
          {participants.map((item) => (
            <FilterOption
              key={item.id}
              testID={`native-task-analytics-participant-${item.id}`}
              label={item.full_name || item.username || `Пользователь ${item.id}`}
              subtitle={[item.job_title, item.department].filter(Boolean).join(' · ') || undefined}
              selected={selectedParticipants.has(item.id)}
              tokens={tokens}
              onPress={() => setFilters((current) => ({
                ...current,
                participantUserIds: toggleValue(current.participantUserIds, item.id),
              }))}
            />
          ))}
        </View>
      ) : null}
    </>
  );
});

function AnalyticsGroupSection({ title, rows, label, tokens }: {
  title: string;
  rows: TaskAnalyticsGroup[];
  label: (row: TaskAnalyticsGroup) => string;
  tokens: FluentTokens;
}) {
  return (
    <TaskSection tokens={tokens} title={title} icon={title === 'По исполнителям' ? 'account-group-outline' : title === 'По проектам' ? 'folder-outline' : 'map-marker-outline'}>
      {rows.length ? rows.map((row, index) => (
        <View key={`${title}-${index}-${label(row)}`} style={[styles.groupRow, { borderBottomColor: tokens.borderSoft }]}> 
          <View style={styles.flex}>
            <Text numberOfLines={2} style={[styles.groupName, { color: tokens.textPrimary }]}>{label(row)}</Text>
            <Text style={[styles.groupMeta, { color: tokens.textSecondary }]}> 
              Открыто {row.open || 0} · В работе {row.in_progress || 0} · Просрочено {row.overdue || 0}
            </Text>
          </View>
          <View style={[styles.groupTotal, { backgroundColor: tokens.selected }]}> 
            <Text style={[styles.groupTotalText, { color: tokens.accentText }]}>{row.total || 0}</Text>
          </View>
        </View>
      )) : (
        <Text style={[styles.empty, { color: tokens.textSecondary }]}>Нет данных за выбранный период.</Text>
      )}
    </TaskSection>
  );
}

export function NativeTaskAnalyticsScreen() {
  const { hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const allowed = hasPermission('tasks.read');
  const requestRef = useRef(0);
  const [filters, setFilters] = useState<AnalyticsFilters>(initialFilters);
  const [applied, setApplied] = useState<AnalyticsFilters>(initialFilters);
  // Reconnect/focus reloads must repeat the last applied filter set — a stale
  // initial default would silently re-scope the charts to 30 days while the
  // filter chips still show the user's choice.
  const appliedRef = useRef<AnalyticsFilters>(applied);
  const [payload, setPayload] = useState<TaskAnalyticsPayload | null>(null);
  const [projects, setProjects] = useState<TaskProject[]>([]);
  const [objects, setObjects] = useState<TaskObject[]>([]);
  const [participants, setParticipants] = useState<TaskAssignee[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [filtersVisible, setFiltersVisible] = useState(false);
  const [confirmExport, setConfirmExport] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async (nextFilters: AnalyticsFilters, refresh = false) => {
    const lease = ++requestRef.current;
    if (!allowed || offlineMode) { setLoading(false); setRefreshing(false); return; }
    refresh ? setRefreshing(true) : setLoading(true);
    setError('');
    setMessage('');
    try {
      const next = await getTaskAnalytics(toApiParams(nextFilters));
      if (lease !== requestRef.current) return;
      setPayload(next);
      setApplied(nextFilters);
      appliedRef.current = nextFilters;
    } catch (cause) {
      if (lease !== requestRef.current) return;
      setError(formatApiError(cause, 'Не удалось загрузить аналитику задач.'));
    } finally {
      if (lease === requestRef.current) { setLoading(false); setRefreshing(false); }
    }
  }, [allowed, offlineMode]);

  useEffect(() => {
    if (!allowed || offlineMode) { setLoading(false); return; }
    let active = true;
    void load(appliedRef.current);
    void Promise.all([getTaskProjects(), getTaskObjects(), searchTaskAssignees('', 100)])
      .then(([nextProjects, nextObjects, nextParticipants]) => {
        if (!active) return;
        setProjects(nextProjects);
        setObjects(nextObjects);
        setParticipants(nextParticipants);
      })
      .catch(() => undefined);
    return () => { active = false; requestRef.current += 1; };
  }, [allowed, load, offlineMode]);

  const validationError = useMemo(() => {
    if (!validDateInput(filters.startDate) || !validDateInput(filters.endDate)) {
      return 'Укажите даты в формате ГГГГ-ММ-ДД.';
    }
    if (filters.startDate > filters.endDate) return 'Начальная дата не может быть позже конечной.';
    return '';
  }, [filters.endDate, filters.startDate]);

  const applyPreset = (preset: PeriodPreset) => {
    setFilters((current) => ({ ...current, preset, ...taskAnalyticsRange(preset) }));
  };

  const applyFilters = () => {
    if (validationError) {
      setError(validationError);
      return;
    }
    setFiltersVisible(false);
    void load(filters);
  };

  const exportExcel = async () => {
    if (offlineMode || exporting) return;
    setConfirmExport(false);
    setExporting(true);
    setError('');
    setMessage('');
    try {
      const exported = await downloadNativeTaskAnalytics(toApiParams(applied));
      await shareNativeFile(exported.file, exported.fileName, exported.mimeType);
      setMessage('Excel-отчёт сформирован.');
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось экспортировать аналитику.'));
    } finally {
      setExporting(false);
    }
  };

  if (!allowed) {
    return (
      <AccountScreenScaffold title="Аналитика задач" onBack={() => router.back()} tokens={tokens}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Нужно право tasks.read.">{null}</AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  const summary = payload?.summary;
  const period = [applied.startDate, applied.endDate].map(date =>
    russianDateFormat({ day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${date}T00:00:00`)),
  ).join(' — ');
  const basis = DATE_BASIS_OPTIONS.find(item => item.value === applied.dateBasis)?.label;
  const openFilters = () => { setFilters(applied); setFiltersVisible(true); };
  return (
    <AccountScreenScaffold
      title="Аналитика"
      onBack={() => router.back()}
      tokens={tokens}
      refreshing={refreshing}
      onRefresh={() => { void load(applied, true); }}
      rightAction={(
        <View style={styles.headerActions}>
          {payload ? (
            <Pressable
              testID="native-task-analytics-export"
              disabled={offlineMode || exporting || loading || refreshing}
              accessibilityRole="button"
              accessibilityLabel={exporting ? 'Формируем Excel…' : 'Экспортировать Excel'}
              accessibilityState={{ busy: exporting, disabled: offlineMode || exporting || loading || refreshing }}
              onPress={() => setConfirmExport(true)}
              style={styles.headerAction}
            >
              {exporting ? <ActivityIndicator color={tokens.accentText} /> : (
                <MaterialCommunityIcons name="file-excel-outline" size={22} color={offlineMode || loading || refreshing ? tokens.iconMuted : tokens.accentText} />
              )}
            </Pressable>
          ) : null}
          <Pressable
            testID="native-task-analytics-filters-toggle"
            onPress={openFilters}
            accessibilityRole="button"
            accessibilityLabel={filtersVisible ? 'Скрыть фильтры' : 'Показать фильтры'}
            accessibilityState={{ expanded: filtersVisible }}
            style={styles.headerAction}
          >
            <MaterialCommunityIcons name="tune-variant" size={22} color={tokens.accentText} />
          </Pressable>
        </View>
      )}
    >
      {offlineMode ? (
        <View accessibilityRole="alert" style={[styles.banner, { backgroundColor: `${tokens.warning}18` }]}> 
          <MaterialCommunityIcons name="cloud-off-outline" size={18} color={tokens.warning} />
          <Text style={[styles.bannerText, { color: tokens.warning }]}>{payload ? 'Офлайн: доступны последние загруженные данные, экспорт отключён.' : 'Подключитесь к сети, чтобы загрузить аналитику.'}</Text>
        </View>
      ) : null}

      <Pressable accessibilityRole="button" onPress={openFilters}
        style={({ pressed }) => [styles.period, { backgroundColor: tokens.panelSolid, opacity: pressed ? 0.8 : 1 }]}>
        <MaterialCommunityIcons name="calendar-range" size={23} color={tokens.accentText} />
        <View style={styles.flex}>
          <Text style={[styles.filterLabel, { color: tokens.textPrimary }]}>{period}</Text>
          <Text style={[styles.filterSubtitle, { color: tokens.textSecondary }]}>
            {PERIOD_OPTIONS.find(item => item.value === applied.preset)?.label} · {basis}
          </Text>
        </View>
        <MaterialCommunityIcons name="chevron-right" size={21} color={tokens.iconMuted} />
      </Pressable>
      {confirmExport ? (
        <TaskSheet title="Экспортировать Excel?" tokens={tokens} onClose={() => setConfirmExport(false)}>
          <View style={[styles.period, { backgroundColor: tokens.panelInset }]}>
            <MaterialCommunityIcons name="file-excel-outline" size={28} color={tokens.success} />
            <View style={styles.flex}>
              <Text style={[styles.filterLabel, { color: tokens.textPrimary }]}>{period}</Text>
              <Text style={{ color: tokens.textSecondary }}>{basis} · Задач: {summary?.total ?? 0}</Text>
            </View>
          </View>
          <Text style={{ color: tokens.textSecondary }}>Отчёт учитывает применённые фильтры. Выберите приложение для отправки или сохранения файла.</Text>
          <AccountPrimaryButton testID="native-task-analytics-export-confirm" label="Сформировать Excel"
            tokens={tokens} disabled={offlineMode || exporting || loading || refreshing} onPress={() => { void exportExcel(); }} />
        </TaskSheet>
      ) : null}
      {filtersVisible ? (
        <TaskSheet title="Фильтры аналитики" tokens={tokens} busy={loading} onClose={() => setFiltersVisible(false)}>
          {offlineMode ? <Text accessibilityRole="alert" style={{ color: tokens.warning }}>Для применения фильтров нужна сеть.</Text> : null}
          <Text style={[styles.fieldTitle, { color: tokens.textSecondary }]}>Период</Text>
          <View accessibilityRole="radiogroup" style={styles.wrapRow}>
            {PERIOD_OPTIONS.map((item) => (
              <ChoiceChip key={item.value} {...item} selected={filters.preset === item.value} tokens={tokens} onPress={applyPreset} />
            ))}
          </View>
          <View style={styles.dateRow}>
            <View style={styles.flex}>
              <Text style={[styles.inputLabel, { color: tokens.textSecondary }]}>С</Text>
              <TextInput
                testID="native-task-analytics-start-date"
                value={filters.startDate}
                onChangeText={(startDate) => setFilters((current) => ({ ...current, preset: 'custom', startDate }))}
                placeholder="ГГГГ-ММ-ДД"
                placeholderTextColor={tokens.textTertiary}
                accessibilityLabel="Начальная дата"
                style={[styles.input, { color: tokens.textPrimary, borderColor: tokens.borderSoft, backgroundColor: tokens.pageBg }]}
              />
            </View>
            <View style={styles.flex}>
              <Text style={[styles.inputLabel, { color: tokens.textSecondary }]}>По</Text>
              <TextInput
                testID="native-task-analytics-end-date"
                value={filters.endDate}
                onChangeText={(endDate) => setFilters((current) => ({ ...current, preset: 'custom', endDate }))}
                placeholder="ГГГГ-ММ-ДД"
                placeholderTextColor={tokens.textTertiary}
                accessibilityLabel="Конечная дата"
                style={[styles.input, { color: tokens.textPrimary, borderColor: tokens.borderSoft, backgroundColor: tokens.pageBg }]}
              />
            </View>
          </View>
          <Text style={[styles.fieldTitle, { color: tokens.textSecondary }]}>База дат</Text>
          <View accessibilityRole="radiogroup" style={styles.wrapRow}>
            {DATE_BASIS_OPTIONS.map((item) => (
              <ChoiceChip
                key={item.value}
                {...item}
                selected={filters.dateBasis === item.value}
                tokens={tokens}
                onPress={(dateBasis) => setFilters((current) => ({ ...current, dateBasis }))}
              />
            ))}
          </View>

          <AnalyticsDirectories
            tokens={tokens} projects={projects} objects={objects} participants={participants}
            projectIds={filters.projectIds} objectIds={filters.objectIds}
            participantUserIds={filters.participantUserIds} setFilters={setFilters}
          />
          {validationError ? <Text accessibilityRole="alert" style={[styles.statusText, { color: tokens.error }]}>{validationError}</Text> : null}
          <View style={styles.buttonRow}>
            <View style={styles.flex}>
              <AccountSecondaryButton
                tokens={tokens}
                label="Сбросить"
                onPress={() => setFilters(initialFilters())}
              />
            </View>
            <View style={styles.flex}>
              <AccountPrimaryButton
                testID="native-task-analytics-apply"
                tokens={tokens}
                label={loading ? 'Загрузка…' : 'Применить'}
                disabled={offlineMode || loading || Boolean(validationError)}
                onPress={applyFilters}
              />
            </View>
          </View>
        </TaskSheet>
      ) : null}

      {error ? <Text accessibilityRole="alert" style={[styles.statusText, { color: tokens.error }]}>{error}</Text> : null}
      {message ? <Text accessibilityLiveRegion="polite" style={[styles.statusText, { color: tokens.success }]}>{message}</Text> : null}
      {loading && !payload ? <AccountLoading tokens={tokens} /> : null}

      {payload ? (
        <>
          {payload.truncated ? (
            <View accessibilityRole="alert" style={[styles.banner, { backgroundColor: `${tokens.warning}18` }]}> 
              <MaterialCommunityIcons name="alert-outline" size={18} color={tokens.warning} />
              <Text style={[styles.bannerText, { color: tokens.warning }]}>Разрез ограничен серверным лимитом. Уточните период или фильтры.</Text>
            </View>
          ) : null}
          <AccountSectionCard tokens={tokens} title="Итоги">
            <View style={styles.totals}>
              <CompletionRing percent={summary?.completion_percent ?? 0} tokens={tokens} />
              <View style={{ flexGrow: 1, flexBasis: 114, gap: 4 }}>
                <Text style={[styles.metricValue, { color: tokens.textPrimary }]}>{summary?.done || 0} из {summary?.total || 0}</Text>
                <Text style={{ color: tokens.textPrimary }}>задач выполнено</Text>
                <Text style={{ color: tokens.textSecondary }}>Из них в срок: {summary?.done_on_time ?? 0}</Text>
              </View>
            </View>
            <View style={styles.metricsGrid}>
              <Metric label="Открыто" value={summary?.open || 0} color={tokens.accentText} tokens={tokens} />
              <Metric label="Просрочено" value={summary?.overdue || 0} color={tokens.error} tokens={tokens} />
              <Metric label="В срок" value={`${summary?.completion_on_time_percent || 0}%`} color={tokens.success} tokens={tokens} />
            </View>
          </AccountSectionCard>

          <TaskSection tokens={tokens} title="Динамика и статусы" icon="chart-line">
            <View style={styles.statusList}>
              {(payload.status_breakdown || []).map((item) => {
                const max = Math.max(1, summary?.total || 0);
                const width = `${Math.min(100, Math.round((Number(item.value || 0) / max) * 100))}%` as `${number}%`;
                return (
                  <View key={item.status} style={styles.statusItem}>
                    <View style={styles.statusHeader}>
                      <Text style={[styles.filterLabel, { color: tokens.textPrimary }]}>{item.label}</Text>
                      <Text style={[styles.filterLabel, { color: tokens.textSecondary }]}>{item.value || 0}</Text>
                    </View>
                    <View style={[styles.progressTrack, { backgroundColor: tokens.borderSoft }]}> 
                      <View style={[styles.progressValue, { width, backgroundColor: item.status === 'done' ? tokens.success : tokens.primary }]} />
                    </View>
                  </View>
                );
              })}
            </View>
            <Text style={[styles.fieldTitle, { color: tokens.textSecondary }]}>
              Динамика · {({ day: 'по дням', week: 'по неделям', month: 'по месяцам', quarter: 'по кварталам' })[payload.trend?.granularity || 'day']}
            </Text>
            {(payload.trend?.items || []).length ? payload.trend.items.slice(-24).map((item) => (
              <View key={item.bucket_key} style={[styles.trendRow, { borderBottomColor: tokens.borderSoft }]}> 
                <Text style={[styles.trendLabel, { color: tokens.textSecondary }]}>{item.bucket_label}</Text>
                <Text style={[styles.trendValue, { color: tokens.accentText }]}>+{item.created || 0}</Text>
                <Text style={[styles.trendValue, { color: tokens.success }]}>✓ {item.completed || 0}</Text>
                <Text style={[styles.trendValue, { color: tokens.textSecondary }]}>в срок {item.completed_on_time || 0}</Text>
              </View>
            )) : <Text style={[styles.empty, { color: tokens.textSecondary }]}>Нет динамики за выбранный период.</Text>}
          </TaskSection>

          <AnalyticsGroupSection title="По исполнителям" rows={payload.by_participant || []} label={(row) => row.participant_name || 'Не назначен'} tokens={tokens} />
          <AnalyticsGroupSection title="По проектам" rows={payload.by_project || []} label={(row) => row.project_name || 'Без проекта'} tokens={tokens} />
          <AnalyticsGroupSection title="По объектам" rows={payload.by_object || []} label={(row) => row.object_name || 'Без объекта'} tokens={tokens} />

        </>
      ) : null}
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  period: { borderRadius: 16, padding: 14, flexDirection: 'row', alignItems: 'center', gap: 12 },
  totals: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 16, marginBottom: 14 },
  ring: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  half: { position: 'absolute', top: 0, height: 100, width: 50, overflow: 'hidden' },
  disk: { position: 'absolute', top: 0, height: 100, width: 100 },
  ringCenter: { width: 84, height: 84, borderRadius: 42, alignItems: 'center', justifyContent: 'center', padding: 4 },
  flex: { flex: 1, minWidth: 0 },
  headerActions: { flexDirection: 'row' },
  headerAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  banner: { minHeight: 42, borderRadius: 12, padding: 10, flexDirection: 'row', alignItems: 'center', gap: 8 },
  bannerText: { flex: 1, fontSize: 13, lineHeight: 18, fontWeight: '700' },
  fieldTitle: { marginTop: 12, marginBottom: 6, fontSize: 12, fontWeight: '800', textTransform: 'uppercase' },
  wrapRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { minHeight: 44, borderRadius: 22, borderWidth: 1, paddingHorizontal: 13, alignItems: 'center', justifyContent: 'center' },
  chipText: { fontSize: 13, fontWeight: '800' },
  dateRow: { flexDirection: 'row', gap: 10, marginTop: 10 },
  inputLabel: { marginBottom: 4, fontSize: 12, fontWeight: '700' },
  input: { minHeight: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 10, fontSize: 14 },
  filterOption: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 9, borderBottomWidth: StyleSheet.hairlineWidth },
  filterLabel: { fontSize: 14, fontWeight: '700' },
  filterSubtitle: { marginTop: 2, fontSize: 12 },
  buttonRow: { flexDirection: 'row', gap: 10, marginTop: 14 },
  statusText: { fontSize: 13, lineHeight: 18, fontWeight: '700' },
  metricsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  metric: { width: '31%', minWidth: 92, flexGrow: 1, borderWidth: 1, borderRadius: 12, padding: 10 },
  metricValue: { fontSize: 21, lineHeight: 26, fontWeight: '900' },
  metricLabel: { marginTop: 2, fontSize: 11, lineHeight: 14, fontWeight: '700' },
  statusList: { gap: 12 },
  statusItem: { gap: 5 },
  statusHeader: { flexDirection: 'row', justifyContent: 'space-between', gap: 10 },
  progressTrack: { height: 7, borderRadius: 4, overflow: 'hidden' },
  progressValue: { height: 7, borderRadius: 4 },
  trendRow: { minHeight: 42, flexDirection: 'row', alignItems: 'center', gap: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  trendLabel: { width: 72, fontSize: 12, fontWeight: '700' },
  trendValue: { flex: 1, fontSize: 12, fontWeight: '800' },
  groupRow: { minHeight: 58, flexDirection: 'row', alignItems: 'center', gap: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  groupName: { fontSize: 14, lineHeight: 18, fontWeight: '800' },
  groupMeta: { marginTop: 3, fontSize: 11, lineHeight: 15, fontWeight: '600' },
  groupTotal: { minWidth: 36, minHeight: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
  groupTotalText: { fontSize: 13, fontWeight: '900' },
  empty: { paddingVertical: 12, textAlign: 'center', fontSize: 13 },
});

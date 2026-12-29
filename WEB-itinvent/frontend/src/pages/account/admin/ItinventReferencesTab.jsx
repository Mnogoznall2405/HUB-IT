import { adminActionsSx, adminPaginationSx, adminTableSx } from './adminLayout';
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  Paper,
  Stack,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  Tabs,
  Select,
  useMediaQuery,
  TextField,
  Typography,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import AddOutlinedIcon from '@mui/icons-material/AddOutlined';
import ClearIcon from '@mui/icons-material/Clear';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import SearchOutlinedIcon from '@mui/icons-material/SearchOutlined';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import { useNotification } from '../../../contexts/NotificationContext';
import { getReferenceErrorMessage, itinventReferencesAPI } from '../../../api/itinventReferences';
import { buildOfficeUiTokens, getOfficePanelSx } from '../../../theme/officeUiTokens';
import ReferenceModelMergeDialog from './ReferenceModelMergeDialog';

const CI_TYPE_OPTIONS = [
  { value: 1, label: 'Оборудование' },
  { value: 4, label: 'Расходники' },
];

const KIND_TABS = [
  { kind: 'vendors', label: 'Производители', singular: 'производителя' },
  { kind: 'types', label: 'Типы', singular: 'тип', scopedByCiType: true },
  { kind: 'models', label: 'Модели', singular: 'модель', scopedByCiType: true },
  { kind: 'branches', label: 'Филиалы', singular: 'филиал' },
  { kind: 'locations', label: 'Кабинеты', singular: 'кабинет' },
  { kind: 'statuses', label: 'Статусы', singular: 'статус' },
];

const PAGE_SIZES = [25, 50, 100];
const emptyDraft = { name: '', type_no: '', vendor_no: '', branch_nos: [] };
const emptyLookups = { types: [], vendors: [], branches: [] };
const NO_FILTER = { type: null, vendor: null, branch: null, mode: 'all' };

function exportReferences(dbId, tab, ciType, rows, branches) {
  const csvCell = (value) => {
    const raw = String(value ?? '');
    const safe = /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  const data = [
    ['База', 'Справочник', 'Категория', 'Код', 'Название', 'Тип', 'Производитель', 'Филиалы',
      'Карточки', 'Связи', 'Где используется', 'Возможный дубль'],
    ...rows.map((row) => [
      dbId, tab.label, CI_TYPE_OPTIONS.find((option) => option.value === ciType)?.label,
      row.id, row.name, row.type_name, row.vendor_name,
      row.branch_nos?.map((id) => branches.get(Number(id)) ?? id).join(', '),
      row.card_count, row.usage_total,
      row.usage?.map((item) => item.label + ' (' + item.count + ')').join(', '),
      row.duplicate ? 'Да' : 'Нет',
    ]),
  ];
  const csv = data.map((record) => record.map(csvCell).join(';')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  link.download = [dbId, tab.kind, ciType].filter(Boolean).join('-') + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });

const optionLabel = (option) => String(option?.name ?? '');
const sameId = (option, value) => Number(option?.id) === Number(value?.id);
const noOptionsText = 'Ничего не найдено';

function SearchSelect({ label, placeholder, options, value, onChange, size = 'small', sx }) {
  return (
    <Autocomplete
      options={options}
      value={value}
      onChange={(_, next) => onChange(next)}
      getOptionLabel={optionLabel}
      isOptionEqualToValue={sameId}
      noOptionsText={noOptionsText}
      clearText="Сбросить"
      openText="Открыть"
      closeText="Закрыть"
      autoHighlight
      renderInput={(params) => (
        <TextField {...params} label={label} placeholder={placeholder} InputLabelProps={{ ...params.InputLabelProps, shrink: true }} />
      )}
      size={size}
      sx={sx}
    />
  );
}

function ReferenceFormDialog({ open, tab, row, preset, lookups, saving, error, onClose, onSubmit }) {
  const [draft, setDraft] = useState(emptyDraft);
  const nameRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    setDraft(row
      ? {
        name: row.name || '',
        type_no: row.type_no ?? '',
        vendor_no: row.vendor_no ?? '',
        branch_nos: row.branch_nos || [],
      }
      : { ...emptyDraft, ...(preset || {}) });
  }, [open, row, preset]);

  const isModel = tab.kind === 'models';
  const isLocation = tab.kind === 'locations';
  const canSubmit = Boolean(draft.name.trim())
    && (!isModel || draft.type_no !== '')
    && (!isLocation || draft.branch_nos.length > 0);

  const typeValue = useMemo(
    () => draft.type_no === '' ? null : lookups.types.find((item) => Number(item.id) === Number(draft.type_no)) || null,
    [lookups.types, draft.type_no],
  );
  const vendorValue = useMemo(
    () => draft.vendor_no === '' ? null : lookups.vendors.find((item) => Number(item.id) === Number(draft.vendor_no)) || null,
    [lookups.vendors, draft.vendor_no],
  );
  const branchValue = useMemo(
    () => lookups.branches.filter((item) => draft.branch_nos.some((no) => Number(no) === Number(item.id))),
    [lookups.branches, draft.branch_nos],
  );

  const submit = async (keepOpen) => {
    if (!canSubmit || saving) return;
    const payload = { name: draft.name };
    if (isModel) {
      payload.type_no = Number(draft.type_no);
      payload.vendor_no = draft.vendor_no === '' ? null : Number(draft.vendor_no);
    }
    if (isLocation) payload.branch_nos = draft.branch_nos.map(Number);
    const ok = await onSubmit(payload, keepOpen);
    if (ok && keepOpen) {
      setDraft((prev) => ({ ...prev, name: '' }));
      setTimeout(() => nameRef.current?.focus(), 0);
    }
  };

  const handleSubmit = (event) => {
    event.preventDefault();
    void submit(false);
  };

  return (
    <Dialog open={open} onClose={saving ? undefined : onClose} fullWidth maxWidth="sm">
      <form onSubmit={handleSubmit}>
        <DialogTitle>{row ? `Изменить ${tab.singular}` : `Добавить ${tab.singular}`}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            {error ? <Alert severity="error">{error}</Alert> : null}
            <TextField
              label="Название"
              placeholder="Введите название"
              InputLabelProps={{ shrink: true }}
              value={draft.name}
              onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
              inputProps={{ maxLength: 255 }}
              inputRef={nameRef}
              autoFocus
              required
              fullWidth
            />
            {isModel ? (
              <>
                <SearchSelect
                  label="Тип *"
                  placeholder="Выберите тип"
                  options={lookups.types}
                  value={typeValue}
                  onChange={(next) => setDraft((prev) => ({ ...prev, type_no: next ? next.id : '' }))}
                  size="medium"
                />
                <SearchSelect
                  label="Производитель"
                  placeholder="Не указан"
                  options={lookups.vendors}
                  value={vendorValue}
                  onChange={(next) => setDraft((prev) => ({ ...prev, vendor_no: next ? next.id : '' }))}
                  size="medium"
                />
              </>
            ) : null}
            {isLocation ? (
              <Autocomplete
                multiple
                disableCloseOnSelect
                autoHighlight
                options={lookups.branches}
                value={branchValue}
                onChange={(_, next) => setDraft((prev) => ({ ...prev, branch_nos: next.map((item) => item.id) }))}
                getOptionLabel={optionLabel}
                isOptionEqualToValue={sameId}
                noOptionsText={noOptionsText}
                renderInput={(params) => (
                  <TextField
                    {...params}
                    label="Филиалы *"
                    placeholder={branchValue.length ? '' : 'Выберите филиалы'}
                    InputLabelProps={{ ...params.InputLabelProps, shrink: true }}
                    helperText="Кабинет можно привязать к нескольким филиалам"
                  />
                )}
              />
            ) : null}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose} disabled={saving}>Отмена</Button>
          {!row ? (
            <Button onClick={() => { void submit(true); }} disabled={!canSubmit || saving}>
              Сохранить и добавить ещё
            </Button>
          ) : null}
          <Button type="submit" variant="contained" disabled={!canSubmit || saving}>
            {saving ? 'Сохранение…' : 'Сохранить'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}

function DeleteReferenceDialog({ target, tab, usage, usageLoading, deleting, error, onClose, onConfirm }) {
  const blocked = Boolean(usage && usage.total > 0);
  return (
    <Dialog open={Boolean(target)} onClose={deleting ? undefined : onClose} fullWidth maxWidth="xs">
      <DialogTitle>Удалить {tab.singular}?</DialogTitle>
      <DialogContent>
        <Stack spacing={1.5} sx={{ pt: 0.5 }}>
          <Typography variant="body2"><strong>{target?.name}</strong></Typography>
          {usageLoading ? <CircularProgress size={20} /> : null}
          {blocked ? (
            <Alert severity="warning">
              Запись используется, удалить её нельзя:
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {usage.usage.map((item) => (
                  <li key={item.table}>{item.label}: {item.count}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
          {!usageLoading && usage && !blocked ? (
            <Typography variant="body2" color="text.secondary">
              Запись нигде не используется. Удаление необратимо.
            </Typography>
          ) : null}
          {error ? <Alert severity="error">{error}</Alert> : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={deleting}>Отмена</Button>
        <Button
          color="error"
          variant="contained"
          onClick={onConfirm}
          disabled={deleting || usageLoading || !usage || blocked}
        >
          {deleting ? 'Удаление…' : 'Удалить'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

const ReferenceRow = memo(function ReferenceRow({ row, kind, branchNameById, onEdit, onDelete, onUsage, onMerge, writable }) {
  return (
    <TableRow hover>
      <TableCell sx={{ wordBreak: 'break-word' }}>
        {row.name}
        {row.duplicate && <Chip size="small" variant="outlined" color="warning" label="Возможный дубль" sx={{ ml: 1 }} />}
        {kind === 'models' && row.duplicate_key && writable && (
          <Button size="small" sx={{ ml: 1 }} onClick={() => onMerge(row)}>Объединить</Button>
        )}
        <Typography variant="caption" color="text.secondary" display="block">Код {row.id}</Typography>
      </TableCell>
      {kind === 'models' ? <TableCell>{row.type_name || '—'}</TableCell> : null}
      {kind === 'models' ? <TableCell>{row.vendor_name || '—'}</TableCell> : null}
      {kind === 'locations' ? (
        <TableCell>
          <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
            {(row.branch_nos || []).map((no) => (
              <Chip key={no} size="small" label={branchNameById.get(Number(no)) || no} />
            ))}
          </Box>
        </TableCell>
      ) : null}
      <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>{row.card_count ?? '—'}</TableCell>
      <TableCell align="center">
        {row.usage_total == null ? '—' : (
          <Button size="small" onClick={() => onUsage(row)} aria-label={`Связи ${row.name}`}
            color={row.usage_total ? 'primary' : 'inherit'} sx={{ whiteSpace: 'nowrap' }}>
            {row.usage_total || 'Нет связей'}
          </Button>
        )}
      </TableCell>
      <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
        <IconButton size="small" disabled={!writable} title="Изменить" aria-label={`Изменить ${row.name}`} onClick={() => onEdit(row)}>
          <EditOutlinedIcon fontSize="small" />
        </IconButton>
        <IconButton size="small" disabled={!writable} title="Удалить" aria-label={`Удалить ${row.name}`} onClick={() => onDelete(row)}>
          <DeleteOutlineIcon fontSize="small" />
        </IconButton>
      </TableCell>
    </TableRow>
  );
});

export default function ItinventReferencesTab({ dbOptions = [], defaultDbId = '' }) {
  const { notifySuccess } = useNotification();
  const onNotify = useCallback((message) => notifySuccess(message, { source: 'settings' }), [notifySuccess]);
  const theme = useTheme();
  const isPhone = useMediaQuery(theme.breakpoints.down('sm'));
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const databases = useMemo(() => (Array.isArray(dbOptions) ? dbOptions : []), [dbOptions]);
  const [dbId, setDbId] = useState(() => String(defaultDbId || databases[0]?.id || ''));
  const [kindIndex, setKindIndex] = useState(0);
  const [ciType, setCiType] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const search = useDeferredValue(searchInput);
  const [filters, setFilters] = useState(NO_FILTER);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const [allRows, setAllRows] = useState([]);
  const [detail, setDetail] = useState(null);
  const [mergeRow, setMergeRow] = useState(null);
  const [writable, setWritable] = useState(true);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [lookups, setLookups] = useState(emptyLookups);
  const [formState, setFormState] = useState({ open: false, row: null, preset: null });
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [usage, setUsage] = useState(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const loadSeq = useRef(0);
  const lookupSeq = useRef(0);
  const deleteSeq = useRef(0);

  const tab = KIND_TABS[kindIndex];
  const changeKind = (index) => {
    setKindIndex(index);
    resetView();
    setAllRows([]);
  };
  const ciScope = tab.scopedByCiType ? ciType : undefined;
  const selectedDb = useMemo(
    () => databases.find((item) => String(item.id) === String(dbId)) || null,
    [databases, dbId],
  );

  useEffect(() => {
    if (!dbId && databases[0]?.id) setDbId(String(databases[0].id));
  }, [dbId, databases]);

  // Whole list is loaded once per (db, kind, category); search and filters run in the browser.
  const loadRows = useCallback(async () => {
    if (!dbId) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    setLoadError('');
    try {
      const payload = await itinventReferencesAPI.list(tab.kind, { dbId, ci_type: ciScope });
      if (seq !== loadSeq.current) return;
      const items = Array.isArray(payload?.items) ? payload.items : [];
      setWritable(payload?.writable !== false);
      setAllRows([...items].sort((a, b) => collator.compare(String(a.name || ''), String(b.name || ''))));
    } catch (error) {
      if (seq !== loadSeq.current) return;
      setAllRows([]);
      setLoadError(getReferenceErrorMessage(error, 'Не удалось загрузить справочник.'));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [ciScope, dbId, tab.kind]);

  useEffect(() => { void loadRows(); }, [loadRows]);

  const loadLookups = useCallback(async () => {
    if (!dbId) return;
    const seq = ++lookupSeq.current;
    try {
      const [types, vendors, branches] = await Promise.all([
        itinventReferencesAPI.list('types', { dbId, ci_type: ciType }),
        itinventReferencesAPI.list('vendors', { dbId }),
        itinventReferencesAPI.list('branches', { dbId }),
      ]);
      if (seq !== lookupSeq.current) return;
      const byName = (items) => [...(items || [])].sort((a, b) => collator.compare(String(a.name || ''), String(b.name || '')));
      setLookups({ types: byName(types.items), vendors: byName(vendors.items), branches: byName(branches.items) });
    } catch {
      if (seq !== lookupSeq.current) return;
      setLookups(emptyLookups);
    }
  }, [ciType, dbId]);

  useEffect(() => { void loadLookups(); }, [loadLookups]);

  const branchNameById = useMemo(
    () => new Map(lookups.branches.map((item) => [Number(item.id), item.name])),
    [lookups.branches],
  );

  const matchingRows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return allRows.filter((row) => {
      if (filters.type && Number(row.type_no) !== Number(filters.type.id)) return false;
      if (filters.vendor && Number(row.vendor_no) !== Number(filters.vendor.id)) return false;
      if (filters.branch && !(row.branch_nos || []).some((no) => Number(no) === Number(filters.branch.id))) return false;
      if (!needle) return true;
      const haystack = [
        row.id,
        row.name,
        row.type_name,
        row.vendor_name,
        ...(row.branch_nos || []).map((no) => branchNameById.get(Number(no)) || ''),
      ].join('\n').toLowerCase();
      return haystack.includes(needle);
    });
  }, [allRows, branchNameById, filters, search]);
  const unused = matchingRows.filter((row) => row.usage_total === 0);
  const duplicates = matchingRows.filter((row) => row.duplicate);
  const filteredRows = filters.mode === 'unused' ? unused : filters.mode === 'duplicates' ? duplicates : matchingRows;

  const pageCount = Math.max(0, Math.ceil(filteredRows.length / pageSize) - 1);
  const safePage = Math.min(page, pageCount);
  const visibleRows = useMemo(
    () => filteredRows.slice(safePage * pageSize, safePage * pageSize + pageSize),
    [filteredRows, pageSize, safePage],
  );

  const resetView = () => {
    setSearchInput('');
    setFilters(NO_FILTER);
    setPage(0);
  };

  const changeFilter = (key, value) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
    setPage(0);
  };

  const openCreate = () => {
    setFormError('');
    const preset = {};
    if (tab.kind === 'models') {
      if (filters.type) preset.type_no = filters.type.id;
      if (filters.vendor) preset.vendor_no = filters.vendor.id;
    }
    if (tab.kind === 'locations' && filters.branch) preset.branch_nos = [filters.branch.id];
    setFormState({ open: true, row: null, preset });
  };

  const openEdit = useCallback((row) => {
    setFormError('');
    setFormState({ open: true, row, preset: null });
  }, []);

  const closeForm = () => {
    if (saving) return;
    setFormState({ open: false, row: null, preset: null });
    setFormError('');
  };

  const handleSubmit = async (payload, keepOpen) => {
    setSaving(true);
    setFormError('');
    try {
      const request = tab.scopedByCiType && !formState.row ? { ...payload, ci_type: ciType } : payload;
      if (formState.row) {
        await itinventReferencesAPI.update(tab.kind, formState.row.id, request, { dbId, ciType: ciScope, revision: formState.row.revision });
        onNotify?.(`Изменения сохранены: ${payload.name}`);
      } else {
        await itinventReferencesAPI.create(tab.kind, request, { dbId });
        onNotify?.(`Добавлено: ${payload.name}`);
      }
      if (!keepOpen) setFormState({ open: false, row: null, preset: null });
      const needsLookups = ['vendors', 'types', 'branches'].includes(tab.kind);
      await Promise.all([loadRows(), needsLookups ? loadLookups() : null]);
      return true;
    } catch (error) {
      setFormError(getReferenceErrorMessage(error, 'Не удалось сохранить запись.'));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const openDelete = useCallback(async (row) => {
    const seq = ++deleteSeq.current;
    setDeleteTarget(row);
    setUsage(null);
    setDeleteError('');
    setUsageLoading(true);
    try {
      const usage = await itinventReferencesAPI.usage(tab.kind, row.id, { dbId, ciType: ciScope });
      if (seq !== deleteSeq.current) return;
      setUsage(usage);
    } catch (error) {
      if (seq !== deleteSeq.current) return;
      setDeleteError(getReferenceErrorMessage(error, 'Не удалось проверить использование записи.'));
    } finally {
      if (seq === deleteSeq.current) setUsageLoading(false);
    }
  }, [ciScope, dbId, tab.kind]);

  const closeDelete = () => {
    if (deleting) return;
    deleteSeq.current += 1;
    setUsageLoading(false);
    setDeleteTarget(null);
    setUsage(null);
    setDeleteError('');
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError('');
    try {
      await itinventReferencesAPI.remove(tab.kind, deleteTarget.id, { dbId, ciType: ciScope, revision: deleteTarget.revision });
      onNotify?.(`Удалено: ${deleteTarget.name}`);
      setDeleteTarget(null);
      setUsage(null);
      const needsLookups = ['vendors', 'types', 'branches'].includes(tab.kind);
      await Promise.all([loadRows(), needsLookups ? loadLookups() : null]);
    } catch (error) {
      setDeleteError(getReferenceErrorMessage(error, 'Не удалось удалить запись.'));
    } finally {
      setDeleting(false);
    }
  };

  const columnCount = tab.kind === 'models' ? 6 : (tab.kind === 'locations' ? 5 : 4);
  const hasActiveFilter = Boolean(searchInput.trim() || filters.type || filters.vendor || filters.branch || filters.mode !== 'all');

  return (
    <Paper variant="outlined" sx={{ ...getOfficePanelSx(ui), p: { xs: 1.25, md: 1.5 } }}>
      <Stack spacing={1.5}>
        <Box sx={{ display: 'grid', alignItems: 'center', gap: 1, gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(180px, 26%) minmax(0, 1fr)' } }}>
          <Autocomplete
            size="small"
            disableClearable
            autoHighlight
            options={databases}
            value={selectedDb}
            onChange={(_, next) => { setDbId(String(next.id)); setAllRows([]); setLookups(emptyLookups); resetView(); }}
            getOptionLabel={(item) => String(item?.name || item?.id || '')}
            isOptionEqualToValue={(a, b) => String(a?.id) === String(b?.id)}
            noOptionsText={noOptionsText}
            renderInput={(params) => <TextField {...params} label="База" />}
            sx={{ minWidth: 0 }}
          />
          {isPhone ? (
            <Select
              native fullWidth size="small"
              inputProps={{ 'aria-label': 'Вид справочника' }}
              value={kindIndex}
              onChange={(event) => changeKind(Number(event.target.value))}
            >
              {KIND_TABS.map((item, index) => <option key={item.kind} value={index}>{item.label}</option>)}
            </Select>
          ) : (
            <Tabs value={kindIndex} onChange={(_, value) => changeKind(value)} variant="scrollable" scrollButtons="auto">
              {KIND_TABS.map((item) => <Tab key={item.kind} label={item.label} />)}
            </Tabs>
          )}
        </Box>

        <Box sx={adminActionsSx}>
          <TextField
            size="small"
            placeholder="Поиск по названию"
            inputProps={{ 'aria-label': 'Поиск по названию' }}
            value={searchInput}
            onChange={(event) => { setSearchInput(event.target.value); setPage(0); }}
            sx={{ flex: '1 1 220px', minWidth: 0 }}
            InputProps={{
              startAdornment: (
                <InputAdornment position="start"><SearchOutlinedIcon fontSize="small" /></InputAdornment>
              ),
              endAdornment: searchInput ? (
                <InputAdornment position="end">
                  <IconButton size="small" aria-label="Очистить поиск" onClick={() => { setSearchInput(''); setPage(0); }}>
                    <ClearIcon fontSize="small" />
                  </IconButton>
                </InputAdornment>
              ) : null,
            }}
          />
          <Button
            variant="outlined" startIcon={<DownloadOutlinedIcon />}
            disabled={loading || !filteredRows.length || searchInput !== search}
            onClick={() => exportReferences(dbId, tab, ciScope, filteredRows, branchNameById)}
            sx={{ whiteSpace: 'nowrap' }}
          >
            Экспорт CSV
          </Button>
          <Button
            variant="contained"
            startIcon={<AddOutlinedIcon />}
            onClick={openCreate}
            disabled={!dbId || !writable || Boolean(loadError)}
            sx={{ minHeight: 40, whiteSpace: 'nowrap' }}
          >
            Добавить
          </Button>
        </Box>

        {tab.scopedByCiType || tab.kind === 'locations' ? (
          <Box
            sx={{
              display: 'grid',
              gap: 1.5,
              gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', md: 'repeat(3, minmax(0, 1fr))' },
              '& .MuiAutocomplete-root': { width: '100%', minWidth: 0 },
            }}
          >
            {tab.scopedByCiType ? (
              <Autocomplete
                size="small"
                disableClearable
                autoHighlight
                options={CI_TYPE_OPTIONS}
                value={CI_TYPE_OPTIONS.find((item) => item.value === ciType)}
                onChange={(_, next) => { setCiType(next.value); setAllRows([]); setFilters(NO_FILTER); setPage(0); }}
                getOptionLabel={(item) => item.label}
                isOptionEqualToValue={(a, b) => a.value === b.value}
                renderInput={(params) => (
                  <TextField {...params} label="Категория" InputLabelProps={{ ...params.InputLabelProps, shrink: true }} />
                )}
              />
            ) : null}
            {tab.kind === 'models' ? (
              <>
                <SearchSelect
                  label="Тип"
                  placeholder="Все типы"
                  options={lookups.types}
                  value={filters.type}
                  onChange={(next) => changeFilter('type', next)}
                />
                <SearchSelect
                  label="Производитель"
                  placeholder="Все производители"
                  options={lookups.vendors}
                  value={filters.vendor}
                  onChange={(next) => changeFilter('vendor', next)}
                />
              </>
            ) : null}
            {tab.kind === 'locations' ? (
              <SearchSelect
                label="Филиал"
                placeholder="Все филиалы"
                options={lookups.branches}
                value={filters.branch}
                onChange={(next) => changeFilter('branch', next)}
              />
            ) : null}
          </Box>
        ) : null}

        {loadError ? (
          <Alert severity="error" action={<Button onClick={loadRows}>Повторить</Button>}>{loadError}</Alert>
        ) : null}
        {!writable && <Alert severity="info">Доступен только просмотр справочников.</Alert>}
        {allRows.some((row) => row.usage_total != null) && (
          <Stack direction="row" gap={1} flexWrap="wrap" aria-label="Фильтр записей">
            {[
              ['all', 'Все', matchingRows.length],
              ['unused', 'Не используются', unused.length],
              ['duplicates', 'Возможные дубли', duplicates.length],
            ].map(([mode, label, count]) => (
              <Chip key={mode} label={`${label} · ${count}`} onClick={() => changeFilter('mode', mode)}
                aria-pressed={filters.mode === mode} color={filters.mode === mode ? 'primary' : 'default'}
                variant={filters.mode === mode ? 'filled' : 'outlined'} />
            ))}
          </Stack>
        )}

        <TableContainer sx={{
          ...adminTableSx(['', ...(tab.kind === 'models' ? ['Тип', 'Производитель'] : []),
            ...(tab.kind === 'locations' ? ['Филиалы'] : []), 'Карточки', 'Связи', ''], 760,
            tab.kind === 'locations' ? [1, 2, 5] : [1, columnCount]),
          maxHeight: { md: 'max(260px, calc(100dvh - 340px))' }, minHeight: 140,
        }}>
          <Table size="small" stickyHeader>
            <TableHead>
              <TableRow>
                <TableCell>Название</TableCell>
                {tab.kind === 'models' ? <TableCell>Тип</TableCell> : null}
                {tab.kind === 'models' ? <TableCell>Производитель</TableCell> : null}
                {tab.kind === 'locations' ? <TableCell>Филиалы</TableCell> : null}
                <TableCell align="right">Карточки</TableCell>
                <TableCell align="center">Связи</TableCell>
                <TableCell align="right" sx={{ width: 100 }}>Действия</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {loading ? (
                <TableRow><TableCell colSpan={columnCount} align="center"><CircularProgress size={22} /></TableCell></TableRow>
              ) : null}
              {!loading && visibleRows.length === 0 && !loadError ? (
                <TableRow>
                  <TableCell colSpan={columnCount} align="center">
                    Ничего не найдено
                    {hasActiveFilter ? (
                      <Button size="small" onClick={resetView} sx={{ ml: 1 }}>Сбросить фильтры</Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              ) : null}
              {!loading ? visibleRows.map((row) => (
                <ReferenceRow
                  key={`${tab.kind}-${row.id}-${row.ci_type || ''}`}
                  row={row}
                  kind={tab.kind}
                  branchNameById={branchNameById}
                  onEdit={openEdit}
                  onDelete={openDelete}
                  onUsage={setDetail}
                  onMerge={setMergeRow}
                  writable={writable}
                />
              )) : null}
            </TableBody>
          </Table>
        </TableContainer>
        <TablePagination
          component="div"
          count={filteredRows.length}
          page={safePage}
          onPageChange={(_, next) => setPage(next)}
          rowsPerPage={pageSize}
          onRowsPerPageChange={(event) => { setPageSize(Number(event.target.value)); setPage(0); }}
          rowsPerPageOptions={PAGE_SIZES}
          sx={adminPaginationSx}
          labelRowsPerPage="На странице"
          labelDisplayedRows={({ from, to, count }) => `${from}–${to} из ${count}${allRows.length !== count ? ` (всего ${allRows.length})` : ''}`}
        />
        <Typography variant="caption" color="text.secondary">
          Выберите число в столбце «Связи», чтобы увидеть зависимости. Удалять можно только свободные записи.
        </Typography>
      </Stack>

      <Dialog open={Boolean(detail)} onClose={() => setDetail(null)} fullWidth maxWidth="xs">
        <DialogTitle>Связи записи</DialogTitle>
        <DialogContent>
          <Typography variant="subtitle1">{detail?.name} · Код {detail?.id}</Typography>
          <Typography color="text.secondary" sx={{ mb: 2 }}>Активных карточек — {detail?.card_count}</Typography>
          {detail?.usage?.map((item) => (
            <Stack key={item.table} direction="row" justifyContent="space-between" gap={1} py={0.75}>
              <Typography>{item.label}</Typography><strong>{item.count}</strong>
            </Stack>
          ))}
          {!detail?.usage_total && <Typography>Запись нигде не используется.</Typography>}
        </DialogContent>
        <DialogActions><Button onClick={() => setDetail(null)}>Закрыть</Button></DialogActions>
      </Dialog>

      {mergeRow && (
        <ReferenceModelMergeDialog
          row={mergeRow} rows={allRows} dbId={dbId} ciType={ciType}
          onClose={() => setMergeRow(null)}
          onMerged={({ moved }) => {
            setMergeRow(null);
            onNotify(`Модели объединены. Перенесено карточек — ${moved}.`);
            void loadRows();
          }}
        />
      )}

      <ReferenceFormDialog
        open={formState.open}
        tab={tab}
        row={formState.row}
        preset={formState.preset}
        lookups={lookups}
        saving={saving}
        error={formError}
        onClose={closeForm}
        onSubmit={handleSubmit}
      />
      <DeleteReferenceDialog
        target={deleteTarget}
        tab={tab}
        usage={usage}
        usageLoading={usageLoading}
        deleting={deleting}
        error={deleteError}
        onClose={closeDelete}
        onConfirm={confirmDelete}
      />
    </Paper>
  );
}

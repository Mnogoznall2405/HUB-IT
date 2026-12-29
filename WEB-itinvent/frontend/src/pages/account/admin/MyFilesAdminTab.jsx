import { adminActionsSx, adminTableSx } from './adminLayout';
import { useCallback, useEffect, useRef, useState } from 'react';

import CheckIcon from '@mui/icons-material/Check';
import CloseIcon from '@mui/icons-material/Close';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import RefreshIcon from '@mui/icons-material/Refresh';
import SearchIcon from '@mui/icons-material/Search';
import {
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  IconButton,
  InputAdornment,
  LinearProgress,
  Stack,
  Tab,
  Tabs,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';

import { myFilesAPI } from '../../../api/myFiles';
import { authUserAdminAPI } from '../../../api/authUserAdmin';
import { formatFileSize } from '../../../lib/myFilesPreview';
import { useNotification } from '../../../contexts/NotificationContext';
import { useAuth } from '../../../contexts/AuthContext';
import MyFilesAdminBrowser from './MyFilesAdminBrowser';
import MyFilesIntegrityPanel from './MyFilesIntegrityPanel';

const QUOTA_MAX_GB = 400;

const formatDateTime = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('ru-RU');
};

function QuotaEditor({ row, saving, onSave }) {
  const { notifyWarning } = useNotification();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const currentGb = Math.round(Number(row.quota_limit_bytes || 0) / (1024 ** 3));

  const startEdit = () => {
    setValue(row.quota_is_custom ? String(currentGb) : '');
    setEditing(true);
  };

  const submit = async () => {
    if (saving) return;
    const trimmed = String(value).trim();
    const gb = trimmed === '' ? 0 : Number(trimmed);
    if (trimmed !== '' && (!Number.isFinite(gb) || gb < 1 || gb > QUOTA_MAX_GB)) {
      notifyWarning(`Укажите целое число от 1 до ${QUOTA_MAX_GB} ГБ или оставьте поле пустым для стандартного лимита.`);
      return;
    }
    const ok = await onSave(row, gb > 0 ? gb : null);
    if (ok) setEditing(false);
  };

  if (!editing) {
    return (
      <Stack direction="row" spacing={0.5} alignItems="center">
        <Typography variant="body2">
          {currentGb} ГБ{row.quota_is_custom ? '' : ' (стандарт)'}
        </Typography>
        <IconButton size="small" aria-label="Изменить лимит" onClick={startEdit} disabled={saving}>
          <EditOutlinedIcon fontSize="small" />
        </IconButton>
      </Stack>
    );
  }

  return (
    <Stack direction="row" spacing={0.5} alignItems="center">
      <TextField
        size="small"
        type="number"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={String(currentGb)}
        inputProps={{ min: 1, max: QUOTA_MAX_GB }}
        sx={{ width: 96 }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void submit();
          if (event.key === 'Escape') setEditing(false);
        }}
        autoFocus
      />
      <IconButton size="small" color="primary" aria-label="Сохранить лимит" onClick={() => void submit()} disabled={saving}>
        <CheckIcon fontSize="small" />
      </IconButton>
      <IconButton size="small" aria-label="Отменить" onClick={() => setEditing(false)} disabled={saving}>
        <CloseIcon fontSize="small" />
      </IconButton>
    </Stack>
  );
}

function MyFilesStats({ canManageUsers = false, onOpenFiles }) {
  const { notifyApiError, notifySuccess } = useNotification();
  const [stats, setStats] = useState({ items: [], total: 0, totals: {} });
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [savingUserId, setSavingUserId] = useState(0);

  const loadSeq = useRef(0);

  const load = useCallback(async ({ q = query } = {}) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const payload = await myFilesAPI.listAdminUserStats({ limit: 500, q });
      if (seq !== loadSeq.current) return;
      setStats({
        items: Array.isArray(payload?.items) ? payload.items : [],
        total: Number(payload?.total || 0),
        totals: payload?.totals || {},
      });
    } catch (error) {
      if (seq !== loadSeq.current) return;
      notifyApiError(error, 'Не удалось загрузить статистику «Мой диск».', { dedupeMode: 'recent' });
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [notifyApiError, query]);

  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSearchSubmit = useCallback((event) => {
    event.preventDefault();
    void load({ q: query.trim() });
  }, [load, query]);

  const handleSaveQuota = useCallback(async (row, quotaGbOrNull) => {
    setSavingUserId(Number(row.user_id));
    try {
      const bytes = quotaGbOrNull == null ? null : Math.round(Number(quotaGbOrNull) * (1024 ** 3));
      await authUserAdminAPI.updateUser(row.user_id, { my_files_quota_bytes: bytes });
      notifySuccess(`Лимит для ${row.username} обновлён.`, { source: 'my-files-admin', dedupeMode: 'none' });
      await load();
      return true;
    } catch (error) {
      notifyApiError(error, 'Не удалось обновить лимит.', { dedupeMode: 'none' });
      return false;
    } finally {
      setSavingUserId(0);
    }
  }, [load, notifyApiError, notifySuccess]);

  const totals = stats.totals || {};
  const rows = stats.items;

  return (
    <Stack spacing={1.5}>
      <Box sx={{ display: 'grid', gap: 1, gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(4, minmax(0, 1fr))' },
        '& .MuiCard-root': { borderRadius: '12px', border: '1px solid', borderColor: 'divider', boxShadow: 'none' },
        '& .MuiCardContent-root:last-child': { p: 1.25, overflowWrap: 'anywhere' },
        '& .MuiTypography-h6': { fontSize: '1.1rem', fontWeight: 800 },
      }}>
        <Card sx={{ flex: 1 }} elevation={1}>
          <CardContent sx={{ py: 1.25 }}>
            <Typography variant="caption" color="text.secondary">Всего файлов</Typography>
            <Typography variant="h6">{Number(totals.files_count || 0).toLocaleString('ru-RU')}</Typography>
          </CardContent>
        </Card>
        <Card sx={{ flex: 1 }} elevation={1}>
          <CardContent sx={{ py: 1.25 }}>
            <Typography variant="caption" color="text.secondary">Занято (логически)</Typography>
            <Typography variant="h6">{formatFileSize(totals.used_bytes || 0)}</Typography>
          </CardContent>
        </Card>
        <Card sx={{ flex: 1 }} elevation={1}>
          <CardContent sx={{ py: 1.25 }}>
            <Typography variant="caption" color="text.secondary">Диск хранилища</Typography>
            <Typography variant="h6">
              {Number(totals.storage_total_bytes || 0) > 0
                ? `${formatFileSize(totals.storage_free_bytes)} свободно`
                : formatFileSize(totals.stored_bytes || 0)}
            </Typography>
            {Number(totals.storage_total_bytes || 0) > 0 ? (
              <Typography variant="caption" color="text.secondary">
                из {formatFileSize(totals.storage_total_bytes)} · файлы занимают {formatFileSize(totals.stored_bytes || 0)}
              </Typography>
            ) : null}
          </CardContent>
        </Card>
        <Card sx={{ flex: 1 }} elevation={1}>
          <CardContent sx={{ py: 1.25 }}>
            <Typography variant="caption" color="text.secondary">В очереди обработки</Typography>
            <Typography variant="h6">{Number(totals.processing_queue || 0).toLocaleString('ru-RU')}</Typography>
          </CardContent>
        </Card>
      </Box>

      <Stack sx={adminActionsSx} component="form" onSubmit={handleSearchSubmit}>
        <TextField
          size="small"
          placeholder="Поиск по имени пользователя"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          sx={{ flex: '1 1 200px', minWidth: 0 }}
          inputProps={{ 'aria-label': 'Поиск по имени пользователя' }}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>
            ),
          }}
        />
        <IconButton aria-label="Обновить" onClick={() => void load()} disabled={loading}>
          <RefreshIcon fontSize="small" />
        </IconButton>
        <Typography variant="caption" color="text.secondary">
          Пользователей с файлами: {stats.total}
        </Typography>
      </Stack>

      {loading && rows.length === 0 ? (
        <Stack alignItems="center" sx={{ py: 6 }}><CircularProgress size={28} /></Stack>
      ) : rows.length === 0 ? (
        <Typography variant="body2" color="text.secondary" sx={{ py: 4, textAlign: 'center' }}>
          Файлы пока ни у кого не загружены.
        </Typography>
      ) : (
        <TableContainer sx={adminTableSx(['', 'Файлов', 'Занято', 'Лимит', 'Ссылок', 'Папок', 'Загрузки', 'Активность', ''], 1050, [1, 4, 9])}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Пользователь</TableCell>
                <TableCell align="right">Файлов</TableCell>
                <TableCell align="right">Занято</TableCell>
                <TableCell sx={{ minWidth: 180 }}>Лимит</TableCell>
                <TableCell align="right">Ссылок</TableCell>
                <TableCell align="right">Папок</TableCell>
                <TableCell align="right">Загрузки</TableCell>
                <TableCell>Активность</TableCell>
                {onOpenFiles ? <TableCell>Файлы</TableCell> : null}
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((row) => {
                const limit = Number(row.quota_limit_bytes || 0);
                const used = Number(row.used_bytes || 0);
                const percent = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
                return (
                  <TableRow key={row.user_id} hover>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>{row.username}</Typography>
                      {row.full_name ? (
                        <Typography variant="caption" color="text.secondary">{row.full_name}</Typography>
                      ) : null}
                    </TableCell>
                    <TableCell align="right">{row.files_count}</TableCell>
                    <TableCell align="right">{formatFileSize(used)}</TableCell>
                    <TableCell>
                      <Stack spacing={0.25}>
                        {canManageUsers ? (
                          <QuotaEditor row={row} saving={savingUserId === row.user_id} onSave={handleSaveQuota} />
                        ) : (
                          <Typography variant="body2">
                            {Math.round(limit / (1024 ** 3))} ГБ{row.quota_is_custom ? '' : ' (стандарт)'}
                          </Typography>
                        )}
                        <LinearProgress
                          variant="determinate"
                          value={percent}
                          color={percent >= 90 ? 'error' : percent >= 75 ? 'warning' : 'primary'}
                          sx={{ height: 4, borderRadius: 2 }}
                        />
                        <Typography variant="caption" color="text.secondary">{percent}%</Typography>
                      </Stack>
                    </TableCell>
                    <TableCell align="right">
                      {row.shared_count > 0
                        ? <Chip size="small" label={row.shared_count} color="primary" variant="outlined" />
                        : '—'}
                    </TableCell>
                    <TableCell align="right">{row.folders_count}</TableCell>
                    <TableCell align="right">
                      {row.active_uploads > 0
                        ? <Tooltip title="Активных загрузок прямо сейчас"><Chip size="small" label={row.active_uploads} color="warning" /></Tooltip>
                        : '—'}
                    </TableCell>
                    <TableCell>
                      <Typography variant="caption">{formatDateTime(row.last_activity_at)}</Typography>
                    </TableCell>
                    {onOpenFiles ? <TableCell><Button size="small" onClick={() => onOpenFiles(row)}>Открыть файлы</Button></TableCell> : null}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </Stack>
  );
}

export default function MyFilesAdminTab({ canManageUsers = false }) {
  const { user } = useAuth();
  const admin = String(user?.role || '').toLowerCase() === 'admin';
  const [tab, setTab] = useState('stats');
  const [owner, setOwner] = useState(null);
  const openFiles = row => { setOwner(row); setTab('files'); };
  return <Stack spacing={1.5} sx={{ minWidth: 0, maxWidth: '100%' }}>
    {admin ? <Tabs value={tab} onChange={(_, value) => { setOwner(null); setTab(value); }} aria-label="Администрирование файлов" variant="scrollable" scrollButtons="auto">
      <Tab label="Статистика" value="stats" id="files-admin-stats-tab" aria-controls="files-admin-stats-panel" />
      <Tab label="Все файлы" value="files" id="files-admin-files-tab" aria-controls="files-admin-files-panel" />
      <Tab label="Целостность" value="integrity" id="files-admin-integrity-tab" aria-controls="files-admin-integrity-panel" />
    </Tabs> : null}
    {admin && tab === 'integrity' ? <Box role="tabpanel" id="files-admin-integrity-panel" aria-labelledby="files-admin-integrity-tab" sx={{ minWidth: 0 }}>
      <MyFilesIntegrityPanel key={user.id} />
    </Box> : admin && tab === 'files' ? <Box role="tabpanel" id="files-admin-files-panel" aria-labelledby="files-admin-files-tab" sx={{ minWidth: 0 }}>
      {owner ? <Button onClick={() => setOwner(null)} sx={{ mb: 1 }}>Показать файлы всех пользователей</Button> : null}
      <MyFilesAdminBrowser key={`${user.id}:${owner?.user_id || 'all'}`} initialOwner={owner} />
    </Box> : <Box role={admin ? 'tabpanel' : undefined} id="files-admin-stats-panel" aria-labelledby={admin ? 'files-admin-stats-tab' : undefined} sx={{ minWidth: 0 }}>
      <MyFilesStats canManageUsers={canManageUsers} onOpenFiles={admin ? openFiles : undefined} />
    </Box>}
  </Stack>;
}

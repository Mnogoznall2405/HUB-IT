import { useCallback, useEffect, useRef, useState } from 'react';

import RefreshIcon from '@mui/icons-material/Refresh';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Divider,
  Stack,
  Typography,
} from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';

import { myFilesAdminAPI } from '../../../api/myFilesAdmin';

const errorMessage = (err, fallback) => String(err?.response?.data?.detail || err?.message || fallback);

const formatDateTime = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('ru-RU');
};

const STATE_TEXT = {
  not_run: 'Нет отчёта. Фоновая проверка ещё не запускалась.',
  changed: 'Данные менялись во время проверки: параллельные сохранения или очистка не позволили подтвердить результат. Дождитесь следующего прохода.',
  limit: 'Инвентарь слишком велик для одного прохода: проверка остановилась на ограничении, частичные счётчики не публикуются.',
  failed: 'Проверка завершилась ошибкой. Успешное состояние хранилища не подтверждено — это не значит, что данные повреждены.',
};

// Issue codes come from backend/services/my_files_integrity.py; every code gets an
// honest Russian label, and «недоступно» never masquerades as «отсутствует».
const ISSUE_LABELS = {
  unavailable: 'Хранилище недоступно или нет прав на чтение',
  missing: 'Файл объекта отсутствует на диске',
  hash_mismatch: 'Контрольная сумма не совпадает с сохранённой',
  size_mismatch: 'Размер на диске не совпадает с записанным',
  references: 'Счётчик ссылок не совпадает с фактическими ссылками',
  missing_record: 'Ссылка на незарегистрированный объект',
  metadata_mismatch: 'Метаданные содержимого не совпадают между строками',
  storage_metadata: 'Параметры хранения файла не совпадают с объектом',
  original_mismatch: 'Исходные и сохранённые данные различаются у несжатого объекта',
  unknown_mode: 'Неизвестный режим хранения',
  invalid_path: 'Недопустимый путь хранения',
  not_file: 'Путь указывает не на обычный файл',
  changing: 'Объект менялся во время проверки',
};

const ACK_LABELS = {
  verified: 'Совпадают с сохранёнными данными',
  open_session: 'Открытые сеансы',
  outside_history: 'Вне сохранённой истории',
  unchecked: 'Не проверены',
  unverified: 'Нет подтверждения целостности',
};

const numberLabel = (value) => new Intl.NumberFormat('ru-RU').format(Number(value) || 0);

function SummaryRow({ label, value, hint }) {
  return (
    <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" alignItems="baseline">
      <Typography variant="body2" color="text.secondary" sx={{ flex: '1 1 160px' }}>{label}</Typography>
      <Typography variant="body2" sx={{ fontWeight: 600 }}>{value}</Typography>
      {hint ? <Typography variant="caption" color="text.secondary" sx={{ flex: '1 1 100%' }}>{hint}</Typography> : null}
    </Stack>
  );
}

/**
 * Read-only integrity summary of My Files storage. The only request is GET:
 * refreshing re-reads the latest background report, it never starts a scan
 * and nothing here repairs anything.
 */
export default function MyFilesIntegrityPanel() {
  const theme = useTheme();
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const mountedRef = useRef(true);
  const controllerRef = useRef(null);

  const load = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const data = await myFilesAdminAPI.integrity({ signal: controller.signal });
      if (controller.signal.aborted || !mountedRef.current) return;
      setReport(data && typeof data === 'object' ? data : { state: 'not_run' });
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current) return;
      // Access problems must not leave a previous successful report on screen.
      setReport(null);
      setError(errorMessage(err, 'Не удалось загрузить отчёт'));
    } finally {
      if (!controller.signal.aborted && mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
    };
  }, [load]);

  const state = String(report?.state || 'not_run');
  const checkedAt = report?.checked_at ? new Date(report.checked_at) : null;
  const stale = checkedAt && !Number.isNaN(checkedAt.getTime()) && (Date.now() - checkedAt.getTime()) > 2 * 3600 * 1000;
  const issues = report?.issues && typeof report.issues === 'object' ? report.issues : {};
  const acknowledgements = report?.acknowledgements && typeof report.acknowledgements === 'object' ? report.acknowledgements : {};
  const examples = Array.isArray(report?.examples) ? report.examples.slice(0, 20) : [];
  const issueEntries = Object.entries(issues).filter(([, count]) => Number(count) > 0);
  const ackEntries = Object.entries(acknowledgements).filter(([, count]) => Number(count) > 0);

  return (
    <Stack spacing={2} sx={{ maxWidth: 760, overflowY: 'auto', pb: 2 }} data-testid="my-files-integrity-panel">
      <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" alignItems="center">
        <Typography variant="h6" component="h2" sx={{ flex: '1 1 200px' }}>Проверка хранилища</Typography>
        <Button
          size="small"
          variant="outlined"
          startIcon={loading ? <CircularProgress size={14} /> : <RefreshIcon fontSize="small" />}
          onClick={() => void load()}
          disabled={loading}
          aria-label="Обновить отчёт"
          data-testid="my-files-integrity-refresh"
        >
          Обновить отчёт
        </Button>
      </Stack>
      {checkedAt && !Number.isNaN(checkedAt.getTime()) ? (
        <Typography variant="body2" color="text.secondary">
          Начало проверки: {formatDateTime(report.checked_at)}
        </Typography>
      ) : null}
      {loading && !report ? (
        <Typography variant="body2" color="text.secondary" role="status">Загрузка отчёта…</Typography>
      ) : null}
      {stale ? (
        <Alert severity="warning" data-testid="my-files-integrity-stale">
          Отчёту больше двух часов: фоновая проверка, возможно, не запущена. Сведения могли устареть.
        </Alert>
      ) : null}
      {error ? <Alert severity="error">{error}</Alert> : null}
      {!error && !(loading && !report) && state !== 'complete' ? (
        <Alert severity={state === 'not_run' ? 'info' : 'warning'} data-testid={`my-files-integrity-state-${state}`}>
          {STATE_TEXT[state] || STATE_TEXT.not_run}
        </Alert>
      ) : null}
      {!error && state === 'complete' ? (
        <>
          <Box>
            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>Состав хранилища</Typography>
            <SummaryRow label="Активные файлы" value={numberLabel((report.ready || 0) - (report.trash || 0))} />
            <SummaryRow label="В корзине" value={numberLabel(report.trash)} />
            <SummaryRow label="Версии документов" value={numberLabel(report.versions)} />
            <SummaryRow label="Архивы изменений" value={numberLabel(report.archives)} />
          </Box>
          <Divider />
          <Box>
            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>Проверка объектов</Typography>
            <SummaryRow label="Зарегистрировано объектов" value={numberLabel(report.objects)} />
            <SummaryRow label="Контрольная сумма совпадает" value={numberLabel(report.verified)} hint="Полная проверка SHA-256 сохранённого представления." />
            <SummaryRow label="Только размер (крупные объекты)" value={numberLabel(report.size_only)} hint="Для объектов больше 64 МиБ проверяются только наличие и размер." />
            <SummaryRow label="Отложены до следующего прохода" value={numberLabel(report.deferred)} hint="За один проход проверяется до 256 МиБ. Остальные объекты проверяются по очереди." />
          </Box>
          <Divider />
          <Box>
            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>Замечания</Typography>
            {issueEntries.length === 0 ? (
              <Typography variant="body2" color="text.secondary">Расхождений не обнаружено.</Typography>
            ) : issueEntries.map(([code, count]) => (
              <SummaryRow key={code} label={ISSUE_LABELS[code] || code} value={numberLabel(count)} />
            ))}
            {examples.length > 0 ? (
              <Box sx={{ mt: 1 }} data-testid="my-files-integrity-examples">
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.5 }}>
                  Примеры (до 20):
                </Typography>
                {examples.map((example, index) => (
                  <Typography
                    key={`${example.code}:${example.file_id || 'none'}:${index}`}
                    variant="caption"
                    component="div"
                    sx={{ overflowWrap: 'anywhere', color: theme.palette.text.secondary }}
                  >
                    {(ISSUE_LABELS[example.code] || example.code)}{example.file_id ? ` — файл ${example.file_id}` : ''}
                  </Typography>
                ))}
              </Box>
            ) : null}
          </Box>
          <Divider />
          <Box>
            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>Подтверждения ONLYOFFICE</Typography>
            {ackEntries.length === 0 ? (
              <Typography variant="body2" color="text.secondary">Подтверждений пока нет.</Typography>
            ) : ackEntries.map(([code, count]) => (
              <SummaryRow
                key={code}
                label={ACK_LABELS[code] || code}
                value={numberLabel(count)}
                hint={code === 'outside_history'
                  ? 'Подтверждение есть, а соответствующей версии в истории нет — это повод разобраться, но не доказательство потери данных.'
                  : undefined}
              />
            ))}
          </Box>
          <Typography variant="caption" color="text.secondary" sx={{ bgcolor: alpha(theme.palette.info.main, 0.08), p: 1, borderRadius: 1 }}>
            Отчёт носит информационный характер: автоматического восстановления и действий над данными здесь нет.
          </Typography>
        </>
      ) : null}
    </Stack>
  );
}

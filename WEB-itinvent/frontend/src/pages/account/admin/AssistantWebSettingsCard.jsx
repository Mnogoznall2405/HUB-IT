import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Chip,
  CircularProgress,
  FormControlLabel,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import settingsAPI from '../../../api/settings';
import { normalizeAssistantWebSettings } from './appSettingsModel';
import SectionCard from '../shared/SectionCard';

function parseSuffixes(value) {
  const seen = new Set();
  return String(value || '')
    .split(/\r?\n/)
    .map((item) => String(item || '').trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
    .filter((item) => {
      if (!item || seen.has(item)) return false;
      seen.add(item);
      return true;
    });
}

export function AssistantWebSettingsCard({ appSettings, loading, saving, onSave, usageLoader = settingsAPI.getAssistantWebUsage }) {
  const current = useMemo(() => normalizeAssistantWebSettings(appSettings?.assistant_web), [appSettings?.assistant_web]);
  const [draft, setDraft] = useState(current);
  const [suffixText, setSuffixText] = useState(current.blocked_host_suffixes.join('\n'));
  const [usage, setUsage] = useState(null);
  const [usageError, setUsageError] = useState('');
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageReload, setUsageReload] = useState(0);
  const syncedRef = useRef('');

  const reloadUsage = useCallback(() => setUsageReload((value) => value + 1), []);

  useEffect(() => {
    let active = true;
    setUsageLoading(true);
    setUsageError('');
    Promise.resolve()
      .then(() => usageLoader())
      .then((data) => {
        if (active) setUsage(data || null);
      })
      .catch(() => {
        if (active) setUsageError('Не удалось загрузить статистику веб-инструментов.');
      })
      .finally(() => {
        if (active) setUsageLoading(false);
      });
    return () => {
      active = false;
    };
  }, [usageLoader, usageReload]);

  useEffect(() => {
    const serialized = JSON.stringify(current);
    if (syncedRef.current === serialized) return;
    setDraft((previous) => (syncedRef.current === '' || JSON.stringify(previous) === syncedRef.current ? current : previous));
    setSuffixText(current.blocked_host_suffixes.join('\n'));
    syncedRef.current = serialized;
  }, [current]);

  const update = (key, value) => setDraft((previous) => ({ ...previous, [key]: value }));
  const suffixes = parseSuffixes(suffixText);
  const payload = { ...draft, blocked_host_suffixes: suffixes };
  const dirty = JSON.stringify(payload) !== JSON.stringify(current);

  return (
    <SectionCard
      title="Веб-инструменты HUB Assistant"
      action={<Chip size="small" label={current.enabled ? 'Включены' : 'Выключены'} color={current.enabled ? 'success' : 'default'} />}
      sx={{ flexShrink: 0 }}
      contentSx={{ p: 1.1 }}
    >
      <Stack spacing={1.1}>
        <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.4 }}>
          Центральное управление штатным поиском Exa и чтением веб-страниц. Поиск работает только через authenticated Exa Hosted MCP с ключом в серверной переменной; доступ сотрудников дополнительно задаётся правами <strong>chat.ai.websearch</strong> и <strong>chat.ai.webfetch</strong>.
        </Typography>
        {usageError ? <Alert severity="warning">{usageError}</Alert> : null}
        {usage ? (
          <Alert severity="info" icon={false} sx={{ py: 0.75 }}>
            <Typography variant="caption" component="div" sx={{ lineHeight: 1.45 }}>
              Текущий месяц: операций {usage.monthly_operations || 0}, успешных {usage.succeeded_operations || 0}, ошибок {usage.failed_operations || 0}, отменённых {usage.cancelled_operations || 0}, ошибок провайдера {usage.provider_errors || 0}. Оценочная стоимость поиска: ${Number(usage.estimated_cost_usd || 0).toFixed(4)} — это внутренняя оценка, а не фактическое списание Exa.
            </Typography>
            {(usage.users || []).slice(0, 6).map((item) => (
              <Typography key={`${item.user_id}:${item.tool}`} variant="caption" component="div" color="text.secondary">
                {item.full_name || item.username || `Пользователь #${item.user_id}`} · {item.tool}: {item.operations} операций, ошибок провайдера {item.provider_errors || 0}
              </Typography>
            ))}
          </Alert>
        ) : null}
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
          <FormControlLabel
            control={<Switch checked={draft.enabled} onChange={(event) => update('enabled', event.target.checked)} disabled={loading || saving} />}
            label="Веб-поиск"
          />
          <FormControlLabel
            control={<Switch checked={draft.webfetch_enabled} onChange={(event) => update('webfetch_enabled', event.target.checked)} disabled={loading || saving || !draft.enabled} />}
            label="Чтение страниц"
          />
          <FormControlLabel
            control={<Switch checked={draft.audit_enabled} onChange={(event) => update('audit_enabled', event.target.checked)} disabled={loading || saving} />}
            label="Дополнительное журналирование"
          />
        </Stack>
        <Typography variant="caption" color="text.secondary">
          Квоты и результаты операций записываются независимо от настройки журналирования.
        </Typography>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
          <TextField
            label="Таймаут, сек"
            type="number"
            size="small"
            value={draft.timeout_seconds}
            onChange={(event) => update('timeout_seconds', Number(event.target.value))}
            inputProps={{ min: 5, max: 60 }}
            disabled={loading || saving}
            sx={{ width: { xs: '100%', sm: 140 } }}
          />
          <TextField
            label="Лимит/час на пользователя"
            type="number"
            size="small"
            value={draft.per_user_hourly_limit}
            onChange={(event) => update('per_user_hourly_limit', Number(event.target.value))}
            inputProps={{ min: 1, max: 500 }}
            disabled={loading || saving}
            sx={{ width: { xs: '100%', sm: 210 } }}
          />
          <TextField
            label="Размер ответа, КиБ"
            type="number"
            size="small"
            value={Math.round(draft.max_response_bytes / 1024)}
            onChange={(event) => update('max_response_bytes', Number(event.target.value) * 1024)}
            inputProps={{ min: 64, max: 1024 }}
            disabled={loading || saving}
            sx={{ width: { xs: '100%', sm: 180 } }}
          />
        </Stack>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
          <TextField
            label="Глобальный лимит/час"
            type="number"
            size="small"
            value={draft.global_hourly_limit}
            onChange={(event) => update('global_hourly_limit', Number(event.target.value))}
            inputProps={{ min: 1, max: 10000 }}
            disabled={loading || saving}
            sx={{ width: { xs: '100%', sm: 190 } }}
          />
          <TextField
            label="Лимит/месяц на пользователя"
            type="number"
            size="small"
            value={draft.per_user_monthly_limit}
            onChange={(event) => update('per_user_monthly_limit', Number(event.target.value))}
            inputProps={{ min: 1, max: 10000 }}
            disabled={loading || saving}
            sx={{ width: { xs: '100%', sm: 220 } }}
          />
          <TextField
            label="Глобальный лимит/месяц"
            type="number"
            size="small"
            value={draft.global_monthly_limit}
            onChange={(event) => update('global_monthly_limit', Number(event.target.value))}
            inputProps={{ min: 1, max: 100000 }}
            disabled={loading || saving}
            sx={{ width: { xs: '100%', sm: 200 } }}
          />
        </Stack>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
          <TextField
            label="Оценка стоимости поиска, $"
            type="number"
            size="small"
            value={draft.estimated_search_cost_usd}
            onChange={(event) => update('estimated_search_cost_usd', Number(event.target.value))}
            inputProps={{ min: 0, max: 1, step: 0.001 }}
            disabled={loading || saving}
            sx={{ width: { xs: '100%', sm: 230 } }}
            helperText="Внутренняя оценка, не фактический счёт Exa"
          />
          <TextField
            label="Месячный бюджет, $"
            type="number"
            size="small"
            value={draft.monthly_budget_usd}
            onChange={(event) => update('monthly_budget_usd', Number(event.target.value))}
            inputProps={{ min: 0, max: 100000, step: 1 }}
            disabled={loading || saving}
            sx={{ width: { xs: '100%', sm: 190 } }}
            helperText="0 запрещает новые платные поиски"
          />
        </Stack>
        <TextField
          label="Дополнительно блокируемые доменные суффиксы"
          multiline
          minRows={3}
          fullWidth
          size="small"
          value={suffixText}
          onChange={(event) => setSuffixText(event.target.value)}
          disabled={loading || saving}
          placeholder={'corp.example\ninternal.example'}
          helperText="Один суффикс на строку. Встроенные localhost/local/lan/internal/intranet/corp/home блокируются всегда."
        />
        {draft.enabled ? (
          <Alert severity="info">
            Для работы поиска администратор задаёт серверную переменную <strong>HUB_ASSISTANT_EXA_API_KEY</strong>. Сотрудники не видят ключ и не выбирают провайдера.
          </Alert>
        ) : null}
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ xs: 'stretch', sm: 'center' }}>
          <Button
            variant="contained"
            startIcon={saving ? <CircularProgress size={18} color="inherit" /> : <SaveOutlinedIcon />}
            onClick={() => onSave({ assistant_web: payload })}
            disabled={loading || saving || !dirty}
          >
            {saving ? 'Сохранение...' : 'Сохранить веб-инструменты'}
          </Button>
          <Button variant="text" onClick={reloadUsage} disabled={usageLoading}>
            {usageLoading ? 'Обновление статистики...' : 'Обновить статистику'}
          </Button>
          <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.35 }}>
            Провайдер зафиксирован: Exa. Изменения применяются при следующем открытии assistant-сессии.
          </Typography>
        </Stack>
      </Stack>
    </SectionCard>
  );
}

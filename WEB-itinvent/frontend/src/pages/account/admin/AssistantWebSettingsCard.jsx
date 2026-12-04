import { useEffect, useMemo, useRef, useState } from 'react';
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

export function AssistantWebSettingsCard({ appSettings, loading, saving, onSave }) {
  const current = useMemo(() => normalizeAssistantWebSettings(appSettings?.assistant_web), [appSettings?.assistant_web]);
  const [draft, setDraft] = useState(current);
  const [suffixText, setSuffixText] = useState(current.blocked_host_suffixes.join('\n'));
  const syncedRef = useRef('');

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
          Центральное управление штатным поиском Exa и чтением веб-страниц. После включения по умолчанию используется бесплатный keyless режим Exa с лимитами провайдера. Опциональный ключ хранится только в серверной переменной; доступ сотрудников дополнительно задаётся правами <strong>chat.ai.websearch</strong> и <strong>chat.ai.webfetch</strong>.
        </Typography>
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
            label="Аудит"
          />
        </Stack>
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
            Поиск работает без API-ключа в режиме Exa Free. Для authenticated режима задайте только на сервере <strong>HUB_ASSISTANT_EXA_API_KEY</strong>; сотрудники не видят ключ, не выбирают провайдера и не переключают режим.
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
          <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.35 }}>
            Провайдер зафиксирован: Exa. Изменения применяются при следующем открытии assistant-сессии.
          </Typography>
        </Stack>
      </Stack>
    </SectionCard>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Chip,
  CircularProgress,
  Paper,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import { buildOfficeUiTokens, getOfficeSubtlePanelSx } from '../../../theme/officeUiTokens';
import { normalizeIpListForSettings } from './appSettingsModel';
import SectionCard from '../shared/SectionCard';

export function AdminLoginAllowlistSettingsCard({ appSettings, loading, saving, onSave }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const [draftIps, setDraftIps] = useState('');
  const [localError, setLocalError] = useState('');

  const currentIps = useMemo(
    () => normalizeIpListForSettings(appSettings?.admin_login_allowed_ips),
    [appSettings?.admin_login_allowed_ips],
  );

  const syncedIpsRef = useRef(null);
  useEffect(() => {
    const synced = currentIps.join('\n');
    if (syncedIpsRef.current === synced) return;
    setDraftIps((prev) => (prev === syncedIpsRef.current || prev === '' ? synced : prev));
    setLocalError('');
    syncedIpsRef.current = synced;
  }, [currentIps]);

  const parsedIps = useMemo(() => {
    const seen = new Set();
    return String(draftIps || '')
      .split(/\r?\n/)
      .map((item) => String(item || '').trim())
      .filter((item) => {
        if (!item || seen.has(item)) {
          return false;
        }
        seen.add(item);
        return true;
      });
  }, [draftIps]);

  const dirty = parsedIps.join('\n') !== currentIps.join('\n');

  const handleSave = () => {
    if (parsedIps.length === 0) {
      setLocalError('Укажите хотя бы один IP-адрес для входа admin.');
      return;
    }
    setLocalError('');
    onSave({ admin_login_allowed_ips: parsedIps });
  };

  return (
    <SectionCard
      title="Доверенные IP-адреса для входа администраторов"
      action={<Chip size="small" label={`${currentIps.length} IP`} color={currentIps.length > 0 ? 'success' : 'default'} />}
      sx={{ flexShrink: 0 }}
      contentSx={{ p: 1.1 }}
    >
      <Stack sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'minmax(0, 3fr) minmax(0, 2fr)' }, gap: 1.5 }}>
        <Stack spacing={1.25} sx={{ minWidth: 0 }}>
          <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.4 }}>
            Администраторы смогут войти только с адресов из этого списка.
          </Typography>

          <TextField
            label="Разрешённые IP"
            multiline
            minRows={4}
            fullWidth
            size="small"
            value={draftIps}
            onChange={(event) => {
              setDraftIps(event.target.value);
              if (localError) {
                setLocalError('');
              }
            }}
            disabled={loading || saving}
            placeholder={'10.105.0.42\n10.105.0.43'}
            helperText="По одному IP-адресу в строке. Проверьте адреса перед сохранением."
          />

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ xs: 'stretch', sm: 'center' }}>
            <Button
              variant="contained"
              startIcon={saving ? <CircularProgress size={18} color="inherit" /> : <SaveOutlinedIcon />}
              onClick={handleSave}
              disabled={loading || saving || !dirty}
            >
              {saving ? 'Сохранение...' : 'Сохранить список IP'}
            </Button>
            <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.35 }}>
              Ограничение затронет и уже открытые сессии администраторов.
            </Typography>
          </Stack>

          {localError ? <Alert severity="error">{localError}</Alert> : null}
        </Stack>
        <Paper
          variant="outlined"
          sx={getOfficeSubtlePanelSx(ui, { p: 1.25, borderRadius: '12px', bgcolor: ui.actionBg, minWidth: 0, overflowWrap: 'anywhere' })}
        >
          <Stack spacing={0.75}>
            <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.3 }}>
              Сейчас разрешены
            </Typography>
            {currentIps.length > 0 ? (
              <Stack direction="row" spacing={0.6} flexWrap="wrap" useFlexGap>
                {currentIps.map((ip) => (
                  <Chip key={ip} size="small" label={ip} color="success" variant="outlined" />
                ))}
              </Stack>
            ) : (
              <Typography variant="body2" color="text.secondary">
                Список пока пуст.
              </Typography>
            )}
          </Stack>
        </Paper>
      </Stack>
    </SectionCard>
  );
}

import { useState } from 'react';
import { personalPanelsSx } from '../shared/personalLayout';
import MyDevices from './MyDevices';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Paper,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import AddOutlinedIcon from '@mui/icons-material/AddOutlined';
import DeleteOutlineOutlinedIcon from '@mui/icons-material/DeleteOutlineOutlined';
import GetAppOutlinedIcon from '@mui/icons-material/GetAppOutlined';
import RefreshOutlinedIcon from '@mui/icons-material/RefreshOutlined';
import { formatDateTime } from '../accountUserModel';
import ProfileField from '../shared/ProfileField';
import SectionCard from '../shared/SectionCard';

export default function SecurityTab({
  user,
  trustedDevices,
  loading,
  resettingTwoFactor,
  linkingTrustedDevice,
  linkTrustedDeviceOpen,
  linkTrustedDeviceLabel,
  linkTrustedDeviceError,
  passkeyLinkAvailable,
  onLinkTrustedDeviceLabelChange,
  onOpenLinkTrustedDevice,
  onCloseLinkTrustedDevice,
  onConfirmLinkTrustedDevice,
  onReload,
  onRegenerateBackupCodes,
  onRevokeTrustedDevice,
  onResetTwoFactor,
}) {
  const [revokeDevice, setRevokeDevice] = useState(null);
  const [revoking, setRevoking] = useState(false);
  const [stepUpAction, setStepUpAction] = useState(null);
  const [stepUpPassword, setStepUpPassword] = useState('');
  const [stepUpCode, setStepUpCode] = useState('');
  const [stepUpBusy, setStepUpBusy] = useState(false);

  const closeStepUp = () => {
    if (stepUpBusy) return;
    setStepUpAction(null);
    setStepUpPassword('');
    setStepUpCode('');
  };

  const submitStepUp = async () => {
    const code = stepUpCode.trim();
    const payload = {
      password: stepUpPassword,
      totp_code: /^\d{6,8}$/.test(code) ? code : null,
      backup_code: /^\d{6,8}$/.test(code) ? null : code || null,
    };
    setStepUpBusy(true);
    try {
      const done = stepUpAction === 'regenerate'
        ? await onRegenerateBackupCodes(payload)
        : await onResetTwoFactor(payload);
      if (done !== false) closeStepUp();
    } finally {
      setStepUpBusy(false);
    }
  };

  const twofaPolicyLabel = user?.twofa_policy === 'external_only'
    ? 'Только для внешней сети'
    : user?.twofa_policy === 'all'
      ? 'Для всех входов'
      : 'Отключен';
  const networkZoneLabel = user?.network_zone === 'internal' ? 'Внутренняя сеть' : 'Внешняя сеть';
  const twofaRequestLabel = user?.twofa_required_for_current_request ? 'Да' : 'Нет';
  const activeKeys = trustedDevices.filter(device => device.is_active && !device.is_expired);
  const passkeyUnavailableReason = user?.network_zone === 'internal'
    ? 'Для этого входа определена внутренняя сеть. Действующая политика разрешает привязку passkey только из внешней сети.'
    : 'Этот браузер или приложение не поддерживает привязку passkey. Откройте портал по HTTPS в браузере с поддержкой WebAuthn.';

  return (
    <Box sx={{ ...personalPanelsSx, display: 'flex', flexDirection: 'column', gap: 1.25, minHeight: 0 }}>
      <SectionCard
        title="Безопасность входа"
        action={(
          <Button size="small" startIcon={<RefreshOutlinedIcon />} onClick={onReload} disabled={loading}>
            Обновить
          </Button>
        )}
        contentSx={{ p: 1.5 }}
      >
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', md: 'repeat(4, minmax(0, 1fr))' }, gap: 1 }}>
          <ProfileField label="2FA" value={user?.is_2fa_enabled ? 'Включен' : 'Не включен'} />
          <ProfileField label="Политика 2FA" value={twofaPolicyLabel} />
          <ProfileField label="Текущий вход" value={networkZoneLabel} />
          <ProfileField label="2FA нужен сейчас" value={twofaRequestLabel} />
        </Box>
        <Stack direction="row" useFlexGap flexWrap="wrap" gap={1} sx={{ mt: 1.25, '& > button': { width: { xs: '100%', sm: 'auto' }, minHeight: { xs: 44, sm: 34 } } }}>
          <Button variant="contained" startIcon={<GetAppOutlinedIcon />} onClick={() => setStepUpAction('regenerate')}>
            Сгенерировать новые backup-коды
          </Button>
          <Button
            color="error"
            variant="outlined"
            startIcon={resettingTwoFactor ? <CircularProgress size={16} color="inherit" /> : <DeleteOutlineOutlinedIcon />}
            onClick={() => setStepUpAction('reset')}
            disabled={loading || resettingTwoFactor}
          >
            Сбросить 2FA и доверенные устройства
          </Button>
        </Stack>
      </SectionCard>

      <MyDevices />
      <SectionCard
        title="Ключи входа (passkey)"
        description="Ключ может синхронизироваться между устройствами. Его отзыв отключает вход с этим ключом. Привязка доступна только из внешней сети."
        action={<Chip size="small" label={`Активных ключей: ${activeKeys.length}`} />}
      >
        <Stack spacing={1}>
            <Stack direction={{ xs: 'column', lg: 'row' }} spacing={1} alignItems={{ lg: 'center' }}>
              <Button
                variant="contained"
                startIcon={linkingTrustedDevice ? <CircularProgress size={16} color="inherit" /> : <AddOutlinedIcon />}
                onClick={onOpenLinkTrustedDevice}
                disabled={loading || linkingTrustedDevice || !passkeyLinkAvailable}
                aria-describedby={!passkeyLinkAvailable ? 'passkey-unavailable-reason' : undefined}
                sx={{ flexShrink: 0, alignSelf: { xs: 'flex-start', lg: 'center' } }}
              >
                Привязать это устройство
              </Button>
              <Typography id="passkey-unavailable-reason" variant="body2" color="text.secondary">
                {passkeyLinkAvailable ? 'Добавьте passkey на этом телефоне или ПК для входа без TOTP.' : passkeyUnavailableReason}
              </Typography>
            </Stack>
          {loading ? (
            <Stack direction="row" spacing={1} alignItems="center">
              <CircularProgress size={18} />
              <Typography variant="body2" color="text.secondary">Загружаю список устройств...</Typography>
            </Stack>
          ) : activeKeys.length === 0 ? (
            <Typography variant="body2" color="text.secondary">Активных ключей входа нет.</Typography>
          ) : activeKeys.map((device) => (
            <Paper
              key={device.id}
              variant="outlined"
              sx={{ p: 1.25, borderRadius: '6px', display: 'flex', flexDirection: { xs: 'column', md: 'row' }, gap: 1.2, alignItems: { md: 'center' }, justifyContent: 'space-between' }}
            >
              <Stack spacing={0.35} sx={{ minWidth: 0 }}>
                <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap">
                  <Typography sx={{ fontWeight: 700 }}>{device.label || 'Доверенное устройство'}</Typography>
                  {device.is_current_device ? <Chip size="small" color="primary" label="Текущее" /> : null}
                  {!device.is_active ? <Chip size="small" label="Отозвано" /> : null}
                </Stack>
                <Typography variant="body2" color="text.secondary">
                  Создано: {formatDateTime(device.created_at)}
                </Typography>
                <Typography variant="body2" color="text.secondary">
                  Последнее использование: {formatDateTime(device.last_used_at)}
                </Typography>
              </Stack>
              <Stack direction="row" spacing={1} alignItems="center">
                <Button
                  color="error"
                  variant="outlined"
                  startIcon={<DeleteOutlineOutlinedIcon />}
                  disabled={!device.is_active}
                  onClick={() => setRevokeDevice(device)}
                >
                  Отозвать ключ
                </Button>
              </Stack>
            </Paper>
          ))}
        </Stack>
      </SectionCard>

      <Dialog open={Boolean(revokeDevice)} onClose={() => { if (!revoking) setRevokeDevice(null); }} fullWidth maxWidth="sm">
        <DialogTitle>Отозвать ключ входа?</DialogTitle>
        <DialogContent><DialogContentText>
          Ключ «{revokeDevice?.label || 'Passkey'}» перестанет работать на всех устройствах, где он используется.
          Запись в менеджере паролей телефона или компьютера нужно удалить вручную.
        </DialogContentText></DialogContent>
        <DialogActions>
          <Button disabled={revoking} onClick={() => setRevokeDevice(null)}>Отмена</Button>
          <Button color="error" disabled={revoking} onClick={async () => {
            setRevoking(true);
            try { await onRevokeTrustedDevice(revokeDevice.id); setRevokeDevice(null); }
            finally { setRevoking(false); }
          }}>Отозвать ключ</Button>
        </DialogActions>
      </Dialog>
      <Dialog open={Boolean(stepUpAction)} onClose={closeStepUp} fullWidth maxWidth="sm">
        <DialogTitle>
          {stepUpAction === 'reset' ? 'Сбросить 2FA и доверенные устройства?' : 'Подтвердите личность'}
        </DialogTitle>
        <DialogContent>
          <Stack spacing={1.5} sx={{ pt: 0.5 }}>
            <DialogContentText>
              {stepUpAction === 'reset'
                ? 'Все доверенные устройства и backup-коды будут удалены, сессии закрыты. После этого нужно будет войти заново и настроить код повторно.'
                : 'Для перевыпуска backup-кодов подтвердите пароль и текущий код двухфакторной аутентификации.'}
            </DialogContentText>
            <TextField
              label="Пароль"
              type="password"
              value={stepUpPassword}
              onChange={(event) => setStepUpPassword(event.target.value)}
              fullWidth
              autoComplete="current-password"
              disabled={stepUpBusy}
            />
            <TextField
              label="Код из приложения или backup-код"
              value={stepUpCode}
              onChange={(event) => setStepUpCode(event.target.value)}
              fullWidth
              autoComplete="one-time-code"
              disabled={stepUpBusy}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={closeStepUp} disabled={stepUpBusy}>Отмена</Button>
          <Button
            variant="contained"
            color={stepUpAction === 'reset' ? 'error' : 'primary'}
            onClick={submitStepUp}
            disabled={stepUpBusy || !stepUpPassword || !stepUpCode.trim()}
            startIcon={stepUpBusy ? <CircularProgress size={16} color="inherit" /> : null}
          >
            Подтвердить
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog open={linkTrustedDeviceOpen} onClose={onCloseLinkTrustedDevice} fullWidth maxWidth="sm">
        <DialogTitle>Привязать это устройство</DialogTitle>
        <DialogContent>
          <Stack spacing={1.5} sx={{ pt: 0.5 }}>
            <DialogContentText>
              После привязки вход снаружи можно подтверждать отпечатком или системным passkey без ручного ввода TOTP.
            </DialogContentText>
            {linkTrustedDeviceError ? <Alert severity="error">{linkTrustedDeviceError}</Alert> : null}
            <TextField
              label="Название устройства"
              value={linkTrustedDeviceLabel}
              onChange={(event) => onLinkTrustedDeviceLabelChange(event.target.value)}
              fullWidth
              disabled={linkingTrustedDevice}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={onCloseLinkTrustedDevice} disabled={linkingTrustedDevice}>
            Отмена
          </Button>
          <Button
            variant="contained"
            onClick={onConfirmLinkTrustedDevice}
            disabled={linkingTrustedDevice}
            startIcon={linkingTrustedDevice ? <CircularProgress size={16} color="inherit" /> : null}
          >
            Привязать
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

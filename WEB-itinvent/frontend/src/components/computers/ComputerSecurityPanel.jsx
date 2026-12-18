import React from 'react';
import { Box, Chip, Stack, Typography } from '@mui/material';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import HelpOutlineIcon from '@mui/icons-material/HelpOutline';
import SecurityOutlinedIcon from '@mui/icons-material/SecurityOutlined';
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined';
import { DetailCard } from './ComputerDrawer';
import { Property, PropertyList } from './DiagnosticSections';

const signatureAgeDays = (iso) => {
  const parsed = Date.parse(String(iso || ''));
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.floor((Date.now() - parsed) / 86400000));
};

function StatusValue({ status, tone }) {
  const color = tone === 'success' ? 'success.main' : tone === 'warning' ? 'warning.main' : 'text.secondary';
  const Icon = tone === 'success' ? CheckCircleOutlineIcon : tone === 'warning' ? WarningAmberOutlinedIcon : HelpOutlineIcon;
  return (
    <Stack direction="row" spacing={0.5} alignItems="center" sx={{ minWidth: 0 }}>
      <Icon sx={{ fontSize: 18, color, flexShrink: 0 }} />
      <Box component="span" sx={{ color, overflowWrap: 'anywhere' }}>{status}</Box>
    </Stack>
  );
}

function boolStatus(value, yes, no, invertWarning = false) {
  if (value === true) return { text: yes, tone: invertWarning ? 'warning' : 'success' };
  if (value === false) return { text: no, tone: invertWarning ? 'success' : 'warning' };
  return { text: 'нет данных', tone: 'unknown' };
}

function firewallStatus(rows) {
  if (!Array.isArray(rows)) return null;
  if (rows.length === 0) return { text: 'профили не обнаружены', tone: 'unknown' };
  const values = rows.map((item) => item?.enabled).filter((item) => typeof item === 'boolean');
  if (values.length === 0) return { text: 'нет данных', tone: 'unknown' };
  if (values.every(Boolean) && values.length === rows.length) return { text: 'включён', tone: 'success' };
  if (values.some((item) => item === false)) return { text: 'есть выключенные профили', tone: 'warning' };
  return { text: 'частично известно', tone: 'unknown' };
}

export default function ComputerSecurityPanel({ security, agentRuntime }) {
  const sec = security && typeof security === 'object' ? security : {};
  const runtime = agentRuntime && typeof agentRuntime === 'object' ? agentRuntime : {};
  const sidecars = runtime.sidecars && typeof runtime.sidecars === 'object' ? runtime.sidecars : {};
  const egress = sidecars.fs_egress && typeof sidecars.fs_egress === 'object' ? sidecars.fs_egress : null;
  const firewall = sec.firewall;
  const admins = Array.isArray(sec.local_admins) ? sec.local_admins : undefined;
  const volumes = Array.isArray(sec.bitlocker_volumes) ? sec.bitlocker_volumes.filter((item) => item && typeof item === 'object') : undefined;
  const defender = sec.defender && typeof sec.defender === 'object' ? sec.defender : null;
  const age = defender ? signatureAgeDays(defender.signature_updated) : null;
  const firewallValue = firewallStatus(firewall);
  const defenderValue = defender ? boolStatus(defender.realtime, 'включён', 'выключен') : null;
  const rdpValue = typeof sec.rdp_enabled === 'boolean'
    ? { text: sec.rdp_enabled ? 'открыт' : 'закрыт', tone: sec.rdp_enabled ? 'warning' : 'success' }
    : null;
  const secureBootValue = typeof sec.secure_boot === 'boolean' ? boolStatus(sec.secure_boot, 'включён', 'выключен') : null;
  const tpmValue = sec.tpm && typeof sec.tpm === 'object'
    ? (typeof sec.tpm.present === 'boolean' && typeof sec.tpm.ready === 'boolean'
      ? { text: sec.tpm.present && sec.tpm.ready ? 'готов' : 'нет или не готов', tone: sec.tpm.present && sec.tpm.ready ? 'success' : 'warning' }
      : { text: 'нет данных', tone: 'unknown' })
    : null;
  const hasPosture = Array.isArray(firewall) || defender || admins !== undefined || volumes !== undefined
    || typeof sec.rdp_enabled === 'boolean' || typeof sec.secure_boot === 'boolean' || sec.tpm;

  return (
    <DetailCard
      title="Безопасность и агент"
      icon={<SecurityOutlinedIcon sx={{ color: 'text.secondary' }} fontSize="small" />}
      data-testid="computer-security"
    >
      {hasPosture ? (
        <Stack spacing={1.3} sx={{ minWidth: 0 }}>
          <PropertyList>
            {firewallValue ? <Property label="Брандмауэр"><StatusValue status={firewallValue.text} tone={firewallValue.tone} /></Property> : null}
            {defenderValue ? <Property label="Защита Defender в реальном времени"><StatusValue status={defenderValue.text} tone={defenderValue.tone} /></Property> : null}
            {rdpValue ? <Property label="RDP"><StatusValue status={rdpValue.text} tone={rdpValue.tone} /></Property> : null}
            {secureBootValue ? <Property label="Secure Boot"><StatusValue status={secureBootValue.text} tone={secureBootValue.tone} /></Property> : null}
            {tpmValue ? <Property label="TPM"><StatusValue status={tpmValue.text} tone={tpmValue.tone} /></Property> : null}
          </PropertyList>

          {defender?.signature_updated ? (
            <Box sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', fontWeight: 700 }}>
                Сигнатуры Defender
              </Typography>
              <Typography variant="body2" color={age !== null && age > 7 ? 'warning.main' : 'text.primary'}>
                {age === null ? defender.signature_updated : `Обновлены ${age} дн. назад`}
                {defender.signature_version ? ` · версия ${defender.signature_version}` : ''}
              </Typography>
            </Box>
          ) : null}

          {volumes !== undefined ? (
            <Box sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', fontWeight: 700, mb: 0.4 }}>
                Тома BitLocker
              </Typography>
              {volumes.length > 0 ? (
                <Stack spacing={0.45}>
                  {volumes.map((item, index) => (
                    <Typography key={`${item.mount || 'volume'}-${index}`} variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                      {item.mount || '-'} — {item.protection || 'нет данных'}
                    </Typography>
                  ))}
                </Stack>
              ) : (
                <Typography variant="body2" color="text.secondary">Тома BitLocker не обнаружены.</Typography>
              )}
            </Box>
          ) : null}

          {admins !== undefined ? (
            <Box sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', fontWeight: 700, mb: 0.4 }}>
                Локальные администраторы
              </Typography>
              {admins.length > 0 ? (
                <Stack direction="row" spacing={0.5} useFlexGap flexWrap="wrap">
                  {admins.map((admin) => (
                    <Chip
                      key={admin}
                      size="small"
                      variant="outlined"
                      label={admin}
                      sx={{ height: 'auto', maxWidth: '100%', py: 0.4, '& .MuiChip-label': { whiteSpace: 'normal', overflowWrap: 'anywhere' } }}
                    />
                  ))}
                </Stack>
              ) : (
                <Typography variant="body2" color="text.secondary">Локальные администраторы не обнаружены.</Typography>
              )}
            </Box>
          ) : null}
        </Stack>
      ) : (
        <Typography variant="body2" color="text.secondary">
          Расширенные данные о безопасности присылает агент версии 1.4.14 и выше.
        </Typography>
      )}
      {egress ? (
        <Typography variant="body2" color={egress.enabled === true && egress.alive === false ? 'warning.main' : 'text.primary'} sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
          Слежение за файлами: {egress.enabled === true
            ? (egress.alive === true ? 'работает' : egress.alive === false ? 'не запущено' : 'нет данных')
            : egress.enabled === false ? 'выключено' : 'нет данных'}
          {egress.enabled === true && egress.pending !== null && egress.pending !== undefined && Number.isFinite(Number(egress.pending)) ? ` · в очереди ${egress.pending}` : ''}
          {egress.enabled === true && Number(egress.dead_letter) > 0 ? ` · не отправлено ${egress.dead_letter}` : ''}
        </Typography>
      ) : null}
      {sidecars.telegram_probe?.enabled ? (
        <Typography variant="body2" color={sidecars.telegram_probe.running === false ? 'warning.main' : 'text.primary'} sx={{ borderTop: 1, borderColor: 'divider', pt: 1 }}>
          Проба Telegram: {sidecars.telegram_probe.running === true ? 'работает' : sidecars.telegram_probe.running === false ? 'не запущена' : 'нет данных'}
        </Typography>
      ) : null}
    </DetailCard>
  );
}

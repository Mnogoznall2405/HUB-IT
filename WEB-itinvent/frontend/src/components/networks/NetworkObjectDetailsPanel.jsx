import React, { useMemo } from 'react';
import {
  Box,
  Button,
  Chip,
  Divider,
  IconButton,
  Paper,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import CloseIcon from '@mui/icons-material/Close';
import EditIcon from '@mui/icons-material/Edit';
import LocationOnIcon from '@mui/icons-material/LocationOn';
import { buildOfficeUiTokens, getOfficePanelSx } from '../../theme/officeUiTokens';
import { isPortOccupied } from '../../pages/networks/networkResolution';
import PortBindingForm from './PortBindingForm';

function DetailRow({ label, value, monospace = false }) {
  if (!String(value || '').trim()) return null;
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: '104px minmax(0, 1fr)', gap: 1, alignItems: 'start' }}>
      <Typography variant="caption" color="text.secondary" sx={{ pt: 0.15 }}>{label}</Typography>
      <Typography
        variant="body2"
        sx={{
          minWidth: 0,
          wordBreak: 'break-word',
          whiteSpace: 'pre-line',
          fontFamily: monospace ? 'monospace' : 'inherit',
          fontSize: monospace ? '0.8rem' : '0.875rem',
        }}
      >
        {value}
      </Typography>
    </Box>
  );
}

export default function NetworkObjectDetailsPanel({
  selectionType,
  port,
  socket,
  device,
  mapPoint,
  mapItem,
  canEdit,
  onClose,
  onShowMap,
  onEditPort,
  onPlaceOnMap,
  editing = false,
  portBindingFormProps = null,
}) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);

  const socketCode = socket?.socket_code || port?.patch_panel_port || '';
  const deviceCode = device?.device_code || port?.device_code || socket?.device_code || '';
  const portName = port?.port_name || socket?.port_name || '';
  const endpointName = port?.endpoint_name_raw || socket?.endpoint_name_raw || '';
  const endpointIp = port?.endpoint_ip_raw || socket?.endpoint_ip_raw || '';
  const endpointMac = port?.endpoint_mac_raw || socket?.endpoint_mac_raw || socket?.mac_address || '';
  const fio = port?.fio || socket?.fio || '';
  const occupied = port ? isPortOccupied(port) : Boolean(endpointName || endpointIp || endpointMac);
  const title = selectionType === 'socket'
    ? `Розетка ${socketCode || '—'}`
    : `${deviceCode || 'Порт'}${portName ? ` · ${portName}` : ''}`;
  const chain = [
    fio || endpointName || 'Endpoint не указан',
    socketCode ? `розетка ${socketCode}` : 'розетка не привязана',
    deviceCode && portName ? `${deviceCode} · ${portName}` : 'порт не привязан',
  ].join(' → ');

  return (
    <Paper
      elevation={0}
      data-testid="network-object-details-panel"
      sx={getOfficePanelSx(ui, {
        width: { xs: '100%', md: 320 },
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        maxHeight: '100%',
        borderRadius: 0,
        boxShadow: 'none',
        borderLeft: { xs: 'none', md: '1px solid' },
        borderColor: ui.borderSoft,
        bgcolor: ui.panelSolid,
      })}
    >
      <Stack direction="row" alignItems="flex-start" spacing={1} sx={{ p: 1.25, pb: 1 }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="subtitle1" fontWeight={700} sx={{ lineHeight: 1.25 }}>{title}</Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.4, lineHeight: 1.35 }}>
            {chain}
          </Typography>
        </Box>
        <IconButton size="small" aria-label="Закрыть панель деталей" onClick={onClose}>
          <CloseIcon fontSize="small" />
        </IconButton>
      </Stack>
      {editing && portBindingFormProps ? (
        <>
          <Divider sx={{ borderColor: ui.borderSoft }} />
          <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <PortBindingForm {...portBindingFormProps} />
          </Box>
        </>
      ) : (
        <>
      <Stack direction="row" spacing={0.6} useFlexGap flexWrap="wrap" sx={{ px: 1.25, pb: 1 }}>
        <Chip size="small" color={occupied ? 'primary' : 'default'} variant="outlined" label={occupied ? 'Занято' : 'Свободно'} />
        <Chip
          size="small"
          color={mapPoint ? 'success' : 'default'}
          variant="outlined"
          label={mapPoint ? 'Есть точка на карте' : 'Нет точки на карте'}
        />
      </Stack>
      <Divider sx={{ borderColor: ui.borderSoft }} />
      <Stack spacing={0.9} sx={{ p: 1.25, flex: 1, minHeight: 0, overflowY: 'auto' }}>
        <DetailRow label="Розетка" value={socketCode} monospace />
        <DetailRow label="Коммутатор" value={deviceCode} monospace />
        <DetailRow label="Порт" value={portName} monospace />
        <DetailRow label="Помещение" value={port?.location_code || socket?.location_code || ''} />
        <DetailRow label="VLAN" value={port?.vlan_raw || socket?.vlan_raw || ''} monospace />
        <DetailRow label="ФИО" value={fio} />
        <DetailRow label="Имя устройства" value={endpointName} />
        <DetailRow label="IP" value={endpointIp} monospace />
        <DetailRow label="MAC" value={endpointMac} monospace />
        <DetailRow label="Карта" value={mapItem ? `${mapItem.title || 'Карта'}${mapItem.floor ? ` · ${mapItem.floor}` : ''}` : ''} />
        {!mapPoint && (
          <Typography variant="body2" color="text.secondary" sx={{ pt: 0.5 }}>
            Объект ещё не размещён на карте.
          </Typography>
        )}
      </Stack>
      <Divider sx={{ borderColor: ui.borderSoft }} />
      <Stack direction="row" spacing={0.8} useFlexGap flexWrap="wrap" sx={{ p: 1.25 }}>
        <Tooltip title={mapPoint ? 'Показать объект на карте' : 'Точка на карте отсутствует'}>
          <span>
            <Button
              size="small"
              variant="contained"
              startIcon={<LocationOnIcon />}
              disabled={!mapPoint}
              onClick={onShowMap}
            >
              На карте
            </Button>
          </span>
        </Tooltip>
        {!mapPoint && canEdit && (
          <Button size="small" variant="outlined" startIcon={<LocationOnIcon />} onClick={onPlaceOnMap}>
            Разместить на карте
          </Button>
        )}
        {canEdit && port && (
          <Button size="small" variant="outlined" startIcon={<EditIcon />} onClick={() => onEditPort?.(port)}>
            Изменить привязку
          </Button>
        )}
      </Stack>
        </>
      )}
    </Paper>
  );
}

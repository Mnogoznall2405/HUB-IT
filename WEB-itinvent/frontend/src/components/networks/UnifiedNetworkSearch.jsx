import React, { useMemo, useState } from 'react';
import {
  Autocomplete,
  Box,
  InputAdornment,
  TextField,
  Typography,
} from '@mui/material';
import SearchIcon from '@mui/icons-material/Search';

const GROUP_ORDER = { socket: 0, port: 1, device: 2 };
const GROUP_LABELS = { socket: 'Розетки', port: 'Порты', device: 'Устройства' };
const PER_GROUP_LIMIT = 6;
const MIN_QUERY_LENGTH = 2;

const normalize = (value) => String(value || '').trim().toLowerCase();

const matchesAny = (fields, query) => (
  fields.filter(Boolean).some((value) => String(value).toLowerCase().includes(query))
);

export const buildUnifiedSearchOptions = ({ query, allBranchPorts, sockets, devices }) => {
  const normalized = normalize(query);
  if (normalized.length < MIN_QUERY_LENGTH) return [];

  const socketOptions = (sockets || [])
    .filter((item) => matchesAny([
      item.socket_code,
      item.fio,
      item.endpoint_ip_raw,
      item.endpoint_mac_raw,
      item.endpoint_name_raw,
      item.port_name,
      item.device_code,
    ], normalized))
    .slice(0, PER_GROUP_LIMIT)
    .map((item) => ({
      kind: 'socket',
      id: `socket-${item.id}`,
      objectId: item.id,
      socket: item,
      primary: item.socket_code || `Розетка ${item.id}`,
      secondary: [
        item.location_code,
        item.fio,
        item.device_code && item.port_name ? `${item.device_code} · ${item.port_name}` : (item.device_code || item.port_name),
        item.endpoint_ip_raw,
      ].filter(Boolean).join(' · '),
    }));

  const portOptions = (allBranchPorts || [])
    .filter((item) => matchesAny([
      item.port_name,
      item.patch_panel_port,
      item.device_code,
      item.endpoint_ip_raw,
      item.endpoint_mac_raw,
      item.endpoint_name_raw,
      item.fio,
    ], normalized))
    .slice(0, PER_GROUP_LIMIT)
    .map((item) => ({
      kind: 'port',
      id: `port-${item.id}`,
      objectId: item.id,
      port: item,
      primary: `${item.device_code || '—'} · ${item.port_name || `порт ${item.id}`}`,
      secondary: [
        item.location_code,
        item.patch_panel_port ? `розетка ${item.patch_panel_port}` : '',
        item.fio || item.endpoint_name_raw,
        item.endpoint_ip_raw,
      ].filter(Boolean).join(' · '),
    }));

  const deviceOptions = (devices || [])
    .filter((item) => matchesAny([
      item.device_code,
      item.name,
      item.device_name,
      item.ip_address,
      item.ip,
      item.mac_address,
      item.mac,
    ], normalized))
    .slice(0, PER_GROUP_LIMIT)
    .map((item) => ({
      kind: 'device',
      id: `device-${item.id}`,
      objectId: item.id,
      device: item,
      primary: item.device_code || item.name || `Устройство ${item.id}`,
      secondary: [
        item.device_type,
        item.name && item.device_code ? item.name : '',
        item.ip_address || item.ip || '',
      ].filter(Boolean).join(' · '),
    }));

  return [...socketOptions, ...portOptions, ...deviceOptions]
    .sort((a, b) => GROUP_ORDER[a.kind] - GROUP_ORDER[b.kind]);
};

export default function UnifiedNetworkSearch({
  allBranchPorts,
  sockets,
  devices,
  onSelectSocket,
  onSelectPort,
  onSelectDevice,
  sx,
}) {
  const [inputValue, setInputValue] = useState('');
  const [value, setValue] = useState(null);

  const options = useMemo(
    () => buildUnifiedSearchOptions({ query: inputValue, allBranchPorts, sockets, devices }),
    [inputValue, allBranchPorts, sockets, devices]
  );

  return (
    <Autocomplete
      size="small"
      value={value}
      inputValue={inputValue}
      onInputChange={(_, nextInput, reason) => {
        if (reason === 'reset') {
          setInputValue('');
          return;
        }
        setInputValue(nextInput);
      }}
      onChange={(_, option) => {
        if (!option) return;
        if (option.kind === 'socket') onSelectSocket?.(option.socket);
        else if (option.kind === 'port') onSelectPort?.(option.port);
        else if (option.kind === 'device') onSelectDevice?.(option.device);
        setValue(null);
        setInputValue('');
      }}
      options={options}
      groupBy={(option) => GROUP_LABELS[option.kind]}
      getOptionLabel={(option) => option.primary}
      isOptionEqualToValue={(option, other) => option.id === other.id}
      filterOptions={(list) => list}
      noOptionsText={normalize(inputValue).length < MIN_QUERY_LENGTH ? 'Введите минимум 2 символа' : 'Ничего не найдено'}
      clearOnBlur
      blurOnSelect
      // No popup chevron: this is a search field, not a select — the
      // arrow made users expect a fixed dropdown list.
      popupIcon={null}
      sx={{ minWidth: 220, maxWidth: 380, flex: '0 1 300px', ...sx }}
      renderInput={(params) => (
        <TextField
          {...params}
          placeholder="Поиск: розетка / ФИО / IP / MAC / порт"
          inputProps={{
            ...params.inputProps,
            'aria-label': 'Поиск по объектам филиала',
          }}
          InputProps={{
            ...params.InputProps,
            startAdornment: (
              <InputAdornment position="start">
                <SearchIcon fontSize="small" color="action" />
              </InputAdornment>
            ),
          }}
        />
      )}
      renderOption={(props, option) => (
        <Box component="li" {...props} key={option.id} data-search-kind={option.kind} sx={{ py: 0.75 }}>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="body2" fontWeight={600} noWrap>{option.primary}</Typography>
            {option.secondary && (
              <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block' }}>
                {option.secondary}
              </Typography>
            )}
          </Box>
        </Box>
      )}
    />
  );
}

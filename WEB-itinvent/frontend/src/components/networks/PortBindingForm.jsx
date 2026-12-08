import React, { useMemo } from 'react';
import {
  Autocomplete,
  Box,
  Button,
  Chip,
  Divider,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import CloseIcon from '@mui/icons-material/Close';
import LocationOnIcon from '@mui/icons-material/LocationOn';
import SaveIcon from '@mui/icons-material/Save';
import WebAssetIcon from '@mui/icons-material/WebAsset';
import {
  buildOfficeUiTokens,
  getOfficeHeaderBandSx,
  getOfficeListRowSx,
  getOfficeQuietActionSx,
} from '../../theme/officeUiTokens';

function FieldLabel({ children }) {
  return (
    <Typography variant="caption" fontWeight={600} color="text.secondary" sx={{ mb: 0.5, display: 'block', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
      {children}
    </Typography>
  );
}

export default function PortBindingForm({
  editPort,
  portDraft,
  portSaving,
  socketAutocompleteOpen,
  setSocketAutocompleteOpen,
  socketAutocompleteOptions,
  socketKey,
  updatePortDraftField,
  setSelectedSocketId,
  savePortEdit,
  cancelEditPort,
}) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  if (!editPort || !portDraft) return null;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <Box sx={{ flex: 1, overflowY: 'auto', px: 2, py: 1.5, display: 'flex', flexDirection: 'column', gap: 1.6, bgcolor: ui.panelSolid, minHeight: 0 }}>
        <Box>
          <FieldLabel>Розетка (PORT P/P)</FieldLabel>
          <Autocomplete
            size="small"
            fullWidth
            freeSolo
            open={socketAutocompleteOpen}
            onOpen={() => setSocketAutocompleteOpen(true)}
            onClose={() => setSocketAutocompleteOpen(false)}
            options={socketAutocompleteOptions}
            getOptionLabel={(option) => String(option?.socket_code || option || '')}
            groupBy={(option) => String(option?.location_code || 'Без помещения')}
            value={
              socketAutocompleteOptions.find(
                (option) => socketKey(option.socket_code) === socketKey(portDraft?.patch_panel_port || ''),
              ) || portDraft?.patch_panel_port || ''
            }
            onChange={(_, value) => {
              updatePortDraftField('patch_panel_port', String(value?.socket_code || value || ''));
              setSelectedSocketId(value?.id || null);
            }}
            renderInput={(params) => (
              <TextField {...params} placeholder="Например: 6/46" />
            )}
            renderOption={(props, option) => {
              const { key, ...otherProps } = props;
              const isPlaced = Number(option.map_id || 0) > 0;

              return (
                <Box
                  key={key}
                  component="li"
                  {...otherProps}
                  sx={{
                    ...getOfficeListRowSx(ui, theme, { borderBottom: true, interactive: true }),
                    display: 'flex',
                    alignItems: 'center',
                    py: 1,
                    gap: 1.5,
                    '&:last-child': { borderBottom: 'none' },
                  }}
                >
                  <Chip
                    label={option.socket_code}
                    size="small"
                    color="primary"
                    variant="outlined"
                    sx={{ fontWeight: 700, minWidth: 60, fontFamily: 'monospace' }}
                  />
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 0.5 }} noWrap>
                      <LocationOnIcon sx={{ fontSize: 14, color: 'text.secondary' }} />
                      {option.location_code || 'Без помещения'}
                    </Typography>
                    {(option.endpoint_name_raw || option.fio) && (
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }} noWrap>
                        {option.fio ? `ФИО: ${option.fio}` : option.endpoint_name_raw}
                      </Typography>
                    )}
                  </Box>
                  {isPlaced && (
                    <Tooltip title="Размещена на карте">
                      <WebAssetIcon sx={{ fontSize: 16, color: 'success.main', opacity: 0.8 }} />
                    </Tooltip>
                  )}
                </Box>
              );
            }}
            renderGroup={(params) => (
              <li key={params.key}>
                <Typography variant="overline" sx={{ px: 2, pt: 1, pb: 0.5, display: 'block', bgcolor: ui.headerBandBg, color: ui.mutedText, fontWeight: 700, lineHeight: 1.2 }}>
                  {params.group}
                </Typography>
                <ul>{params.children}</ul>
              </li>
            )}
            ListboxProps={{ sx: { maxHeight: 320, p: 0 } }}
          />
        </Box>

        <Box>
          <FieldLabel>Помещение</FieldLabel>
          <TextField
            size="small"
            fullWidth
            value={portDraft?.location_code || ''}
            onChange={(event) => updatePortDraftField('location_code', event.target.value)}
            placeholder="Номер помещения"
          />
        </Box>

        <Box>
          <FieldLabel>VLAN</FieldLabel>
          <TextField
            size="small"
            fullWidth
            value={portDraft?.vlan_raw || ''}
            onChange={(event) => updatePortDraftField('vlan_raw', event.target.value)}
            placeholder="Номер VLAN"
          />
        </Box>

        <Divider />

        <Box>
          <FieldLabel>Имя устройства (каждое имя с новой строки)</FieldLabel>
          <TextField
            fullWidth
            multiline
            minRows={2}
            maxRows={6}
            value={portDraft?.endpoint_name_raw || ''}
            onChange={(event) => updatePortDraftField('endpoint_name_raw', event.target.value)}
            helperText="По одному имени на строку. Пример: TMN-FIN-0029"
            sx={{ '& .MuiInputBase-root': { fontFamily: 'monospace', fontSize: '0.85rem' } }}
          />
        </Box>

        <Box>
          <FieldLabel>IP-адрес (каждый IP с новой строки)</FieldLabel>
          <TextField
            fullWidth
            multiline
            minRows={2}
            maxRows={6}
            value={portDraft?.endpoint_ip_raw || ''}
            onChange={(event) => updatePortDraftField('endpoint_ip_raw', event.target.value)}
            helperText="По одному IP на строку. Пример: 10.105.1.75"
            sx={{ '& .MuiInputBase-root': { fontFamily: 'monospace', fontSize: '0.85rem' } }}
          />
        </Box>

        <Box>
          <FieldLabel>MAC-адрес (каждый MAC с новой строки)</FieldLabel>
          <TextField
            fullWidth
            multiline
            minRows={2}
            maxRows={6}
            value={portDraft?.endpoint_mac_raw || ''}
            onChange={(event) => updatePortDraftField('endpoint_mac_raw', event.target.value)}
            placeholder={'AA:BB:CC:DD:EE:FF\nAA-BB-CC-DD-EE-FF'}
            helperText="По одному MAC на строку. Допустимы ':' и '-'."
            sx={{ '& .MuiInputBase-root': { fontFamily: 'monospace', fontSize: '0.85rem' } }}
          />
        </Box>

        <Divider />
      </Box>

      <Box sx={getOfficeHeaderBandSx(ui, { px: 2, py: 1.2, borderTop: '1px solid', borderTopColor: ui.borderSoft, borderBottom: 'none' })}>
        <Stack direction="row" spacing={1}>
          <Button
            variant="contained"
            fullWidth
            size="small"
            disabled={portSaving}
            onClick={(event) => savePortEdit(editPort, event)}
            startIcon={<SaveIcon />}
          >
            {portSaving ? 'Сохранение...' : 'Сохранить'}
          </Button>
          <Button
            variant="outlined"
            fullWidth
            size="small"
            onClick={cancelEditPort}
            startIcon={<CloseIcon />}
            sx={getOfficeQuietActionSx(ui, theme)}
          >
            Отмена
          </Button>
        </Stack>
      </Box>
    </Box>
  );
}

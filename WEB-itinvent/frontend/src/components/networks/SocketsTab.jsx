import React, { useEffect, useMemo, useState, useRef } from 'react';
import {
  Box,
  Button,
  Card,
  CardActionArea,
  IconButton,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import AddIcon from '@mui/icons-material/Add';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import {
  buildOfficeUiTokens,
  getOfficeActionTraySx,
  getOfficeEmptyStateSx,
  getOfficeListRowSx,
  getOfficePanelSx,
} from '../../theme/officeUiTokens';
import { useVirtualizedTableWindow } from './useVirtualizedTableWindow';

const COL = {
  socket: { w: 90, label: 'Розетка' },
  asw: { w: 100, label: 'ASW' },
  port: { w: 110, label: 'PORT' },
  location: { w: 145, label: 'Помещение' },
  vlan: { w: 60, label: 'VLAN' },
  ip: { w: 140, label: 'IP' },
  mac: { w: 155, label: 'MAC' },
  name: { w: 165, label: 'Имя устройства' },
  fio: { w: 185, label: 'ФИО' },
  actions: { w: 64, label: '' },
};

const TOTAL_W = Object.values(COL).reduce((sum, item) => sum + item.w, 0);
const TABLE_VIRTUALIZE_THRESHOLD = 120;
const TABLE_OVERSCAN_PX = 320;
// Mobile cards are much heavier than table rows; render them in chunks with a
// "Показать ещё" footer instead of mounting thousands of Card nodes at once.
const MOBILE_CARD_RENDER_CHUNK = 100;
const LINE_H = 24;
const ROW_PAD = 20;
const MIN_ROW_H = 48;
const CELL_PAD_X = 24;
const MONO_CHAR_W = 7.5;
const TEXT_CHAR_W = 8;
const TABLE_CONTAINER_MAX_HEIGHT = {
  xs: 'min(60vh, 520px)',
  md: 'calc(100vh - 320px)',
};

function splitValues(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/\n|(?:\s{2,})/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function splitBySpace(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/\s+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function estimateVisualLines(values, colWidth, charWidth) {
  if (!values.length) return 1;
  const charsPerLine = Math.max(1, Math.floor((colWidth - CELL_PAD_X) / charWidth));
  return values.reduce((total, value) => total + Math.max(1, Math.ceil(value.length / charsPerLine)), 0);
}

function calcRowHeight(socket) {
  const ipLines = estimateVisualLines(splitBySpace(socket.endpoint_ip_raw), COL.ip.w, MONO_CHAR_W);
  const macLines = estimateVisualLines(splitBySpace(socket.mac_address || socket.endpoint_mac_raw), COL.mac.w, MONO_CHAR_W);
  const nameLines = estimateVisualLines(splitBySpace(socket.endpoint_name_raw), COL.name.w, TEXT_CHAR_W);
  const fioLines = estimateVisualLines(splitValues(socket.fio), COL.fio.w, TEXT_CHAR_W);
  return Math.max(MIN_ROW_H, Math.max(ipLines, macLines, nameLines, fioLines, 1) * LINE_H + ROW_PAD);
}

function MonoLine({ value }) {
  if (!value) return null;
  return (
    <Typography
      variant="body2"
      sx={{
        fontFamily: 'monospace',
        fontSize: '0.78rem',
        lineHeight: `${LINE_H}px`,
        wordBreak: 'break-all',
      }}
    >
      {value}
    </Typography>
  );
}

function TextLine({ value, bold = false, color }) {
  if (!value) return null;
  return (
    <Typography
      variant="body2"
      sx={{
        fontWeight: bold ? 600 : 400,
        fontSize: '0.875rem',
        lineHeight: `${LINE_H}px`,
        color,
        wordBreak: 'break-word',
      }}
    >
      {value}
    </Typography>
  );
}

export default function SocketsTab({
  canEdit,
  socketSearch,
  setSocketSearch,
  filteredSockets,
  handleSocketRowClick,
  selectedSocketObjectId = null,
  scrollToSocketTarget = null,
  onCreateSocket,
  onDeleteSocket,
  deletingSocketId,
}) {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('md'));
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const tableMinWidth = canEdit ? TOTAL_W : TOTAL_W - COL.actions.w;
  const visibleColumnCount = canEdit ? Object.keys(COL).length : Object.keys(COL).length - 1;
  const useVirtualization = filteredSockets.length >= TABLE_VIRTUALIZE_THRESHOLD;

  const rowHeights = useMemo(() => filteredSockets.map(calcRowHeight), [filteredSockets]);
  const {
    containerRef,
    handleScroll,
    scrollToIndex,
    startIndex,
    endIndex,
    topSpacerHeight,
    bottomSpacerHeight,
  } = useVirtualizedTableWindow({
    itemHeights: rowHeights,
    enabled: useVirtualization,
    overscanPx: TABLE_OVERSCAN_PX,
  });

  const lastScrolledTargetRef = useRef(null);
  useEffect(() => {
    if (!scrollToSocketTarget?.id) return;
    if (lastScrolledTargetRef.current === scrollToSocketTarget) return;
    const index = filteredSockets.findIndex((item) => Number(item.id) === Number(scrollToSocketTarget.id));
    if (index < 0) return;
    lastScrolledTargetRef.current = scrollToSocketTarget;
    const timeoutId = window.setTimeout(() => scrollToIndex(index), 60);
    return () => window.clearTimeout(timeoutId);
  }, [filteredSockets, scrollToIndex, scrollToSocketTarget]);

  const visibleSockets = useMemo(
    () => (useVirtualization ? filteredSockets.slice(startIndex, endIndex) : filteredSockets),
    [endIndex, filteredSockets, startIndex, useVirtualization],
  );

  const [mobileSocketLimit, setMobileSocketLimit] = useState(MOBILE_CARD_RENDER_CHUNK);
  useEffect(() => { setMobileSocketLimit(MOBILE_CARD_RENDER_CHUNK); }, [filteredSockets]);
  const mobileSockets = filteredSockets.length > mobileSocketLimit
    ? filteredSockets.slice(0, mobileSocketLimit)
    : filteredSockets;

  const baseHeadCellSx = {
    py: 1,
    fontWeight: 700,
    letterSpacing: '0.05em',
    textTransform: 'uppercase',
    color: 'text.secondary',
    fontSize: '0.68rem',
    borderBottomColor: ui.borderStrong,
    bgcolor: ui.headerBandBg,
  };

  const baseBodyCellSx = {
    px: 1.5,
    py: 0.75,
    verticalAlign: 'top',
    borderBottomColor: ui.borderSoft,
  };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <Paper elevation={0} sx={getOfficeActionTraySx(ui, {
        p: isMobile ? 0.8 : 1,
        mb: 0.5,
        bgcolor: 'transparent',
        border: 'none',
        borderBottom: '1px solid',
        borderColor: ui.borderSoft,
        borderRadius: 0,
      })}>
        <Stack direction="row" spacing={0.8} alignItems="center">
          {!isMobile && (
            <Typography variant="subtitle2" sx={{ whiteSpace: 'nowrap', minWidth: 110 }}>
              Розетки ({filteredSockets.length})
            </Typography>
          )}
          <TextField
            fullWidth
            size="small"
            placeholder={isMobile ? 'Поиск розеток...' : 'Поиск: розетка / ASW / PORT / IP / MAC / ФИО'}
            value={socketSearch}
            onChange={(event) => setSocketSearch(event.target.value)}
          />
          {canEdit ? (
            isMobile ? (
              <Tooltip title="Добавить розетку">
                <IconButton size="small" color="primary" onClick={() => onCreateSocket?.()}>
                  <AddIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            ) : (
              <Button size="small" variant="contained" startIcon={<AddIcon />} onClick={() => onCreateSocket?.()}>
                Добавить
              </Button>
            )
          ) : null}
        </Stack>
      </Paper>

      <Paper elevation={0} sx={getOfficePanelSx(ui, {
        borderRadius: 0,
        boxShadow: 'none',
        ...(isMobile ? {} : { flexGrow: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }),
      })}>
        {filteredSockets.length === 0 ? (
          <Box sx={{ px: 2, py: 3 }}>
            <Box sx={{ ...getOfficeEmptyStateSx(ui, { p: 2, textAlign: 'center' }) }}>
              <Typography variant="body2" color="text.secondary">
                Розетки не найдены.
              </Typography>
            </Box>
          </Box>
        ) : isMobile ? (
          <Box sx={{ px: 1, py: 0.5 }}>
            <Stack spacing={0.8}>
              {mobileSockets.map((socket) => {
                const isDeleting = Number(deletingSocketId || 0) === Number(socket.id);
                const isSelected = Number(selectedSocketObjectId || 0) === Number(socket.id);
                const ips = splitBySpace(socket.endpoint_ip_raw);
                const macs = splitBySpace(socket.mac_address || socket.endpoint_mac_raw);
                const fios = splitValues(socket.fio);
                const hasData = ips.length > 0 || macs.length > 0 || fios.length > 0;

                return (
                  <Card
                    key={socket.id}
                    variant="outlined"
                    sx={{
                      borderColor: isDeleting ? 'error.main' : isSelected ? 'primary.main' : ui.borderSoft,
                      bgcolor: isSelected ? ui.selectedBg : ui.panelSolid,
                      opacity: isDeleting ? 0.6 : 1,
                      transition: 'opacity 0.15s',
                    }}
                  >
                    {/* Кнопка удаления — sibling, не внутри <button> CardActionArea. */}
                    <Stack direction="row" alignItems="stretch">
                      <CardActionArea
                        onClick={(event) => handleSocketRowClick(socket, event)}
                        sx={{ p: 1.2, flex: 1, minWidth: 0 }}
                      >
                        <Box sx={{ minWidth: 0 }}>
                          <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 0.3 }}>
                            <Typography variant="body2" sx={{ fontWeight: 700, color: 'primary.main', fontFamily: 'monospace', fontSize: '0.9rem' }}>
                              {socket.socket_code || '—'}
                            </Typography>
                            {socket.device_code && (
                              <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace' }}>
                                {socket.device_code}{socket.port_name ? ` · ${socket.port_name}` : ''}
                              </Typography>
                            )}
                          </Stack>
                          {socket.location_code && (
                            <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                              📍 {socket.location_code}{socket.vlan_raw ? ` · VLAN ${socket.vlan_raw}` : ''}
                            </Typography>
                          )}
                          {hasData && (
                            <Stack spacing={0} sx={{ mt: 0.4 }}>
                              {ips.length > 0 && (
                                <Typography variant="caption" sx={{ fontFamily: 'monospace', color: 'text.secondary' }}>
                                  🌐 {ips.join(' · ')}
                                </Typography>
                              )}
                              {macs.length > 0 && (
                                <Typography variant="caption" sx={{ fontFamily: 'monospace', color: 'text.secondary', fontSize: '0.7rem' }}>
                                  💻 {macs.join(' · ')}
                                </Typography>
                              )}
                              {fios.length > 0 && (
                                <Typography variant="caption" color="text.secondary">
                                  👤 {fios.join(', ')}
                                </Typography>
                              )}
                            </Stack>
                          )}
                        </Box>
                      </CardActionArea>
                      {canEdit && (
                        <Tooltip title="Удалить розетку">
                          <span>
                            <IconButton
                              size="small"
                              color="error"
                              aria-label={`Удалить розетку ${socket.socket_code || socket.id}`}
                              disabled={isDeleting}
                              onClick={(event) => {
                                event.stopPropagation();
                                onDeleteSocket?.(socket, event);
                              }}
                              sx={{ alignSelf: 'center', mr: 0.5, flexShrink: 0, minWidth: 36, minHeight: 36 }}
                            >
                              <DeleteOutlineIcon sx={{ fontSize: 18 }} />
                            </IconButton>
                          </span>
                        </Tooltip>
                      )}
                    </Stack>
                  </Card>
                );
              })}
            </Stack>
            {filteredSockets.length > mobileSockets.length ? (
              <Button
                size="small"
                onClick={() => setMobileSocketLimit((limit) => limit + MOBILE_CARD_RENDER_CHUNK)}
                sx={{ mt: 1, alignSelf: 'center', textTransform: 'none' }}
              >
                {`Показать ещё ${Math.min(MOBILE_CARD_RENDER_CHUNK, filteredSockets.length - mobileSockets.length)} из ${filteredSockets.length - mobileSockets.length}`}
              </Button>
            ) : null}
          </Box>
        ) : (
          <TableContainer
            ref={containerRef}
            onScroll={handleScroll}
            sx={{
              flexGrow: 1,
              minHeight: 0,
              maxHeight: TABLE_CONTAINER_MAX_HEIGHT,
              overflowY: 'scroll',
              overflowX: 'auto',
              scrollbarGutter: 'stable both-edges',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            <Table stickyHeader size="small" sx={{ minWidth: tableMinWidth, width: `max(100%, ${tableMinWidth}px)`, tableLayout: 'fixed' }}>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ ...baseHeadCellSx, width: COL.socket.w }}>Розетка</TableCell>
                  <TableCell sx={{ ...baseHeadCellSx, width: COL.asw.w }}>ASW</TableCell>
                  <TableCell sx={{ ...baseHeadCellSx, width: COL.port.w }}>PORT</TableCell>
                  <TableCell sx={{ ...baseHeadCellSx, width: COL.location.w }}>Помещение</TableCell>
                  <TableCell sx={{ ...baseHeadCellSx, width: COL.vlan.w }}>VLAN</TableCell>
                  <TableCell sx={{ ...baseHeadCellSx, width: COL.ip.w }}>IP</TableCell>
                  <TableCell sx={{ ...baseHeadCellSx, width: COL.mac.w }}>MAC</TableCell>
                  <TableCell sx={{ ...baseHeadCellSx, width: COL.name.w }}>Имя устройства</TableCell>
                  <TableCell sx={{ ...baseHeadCellSx, width: COL.fio.w }}>ФИО</TableCell>
                  {canEdit && <TableCell sx={{ ...baseHeadCellSx, width: COL.actions.w }} />}
                </TableRow>
              </TableHead>
              <TableBody>
                {useVirtualization && topSpacerHeight > 0 && (
                  <TableRow>
                    <TableCell colSpan={visibleColumnCount} sx={{ p: 0, borderBottom: 'none', height: `${topSpacerHeight}px` }} />
                  </TableRow>
                )}

                {visibleSockets.map((socket) => {
                  const isDeleting = Number(deletingSocketId || 0) === Number(socket.id);
                  const isSelected = Number(selectedSocketObjectId || 0) === Number(socket.id);
                  const ips = splitBySpace(socket.endpoint_ip_raw);
                  const macs = splitBySpace(socket.mac_address || socket.endpoint_mac_raw);
                  const names = splitBySpace(socket.endpoint_name_raw);
                  const fios = splitValues(socket.fio);

                  return (
                    <TableRow
                      key={socket.id}
                      hover
                      selected={isSelected}
                      onClick={(event) => handleSocketRowClick(socket, event)}
                      sx={{
                        cursor: 'pointer',
                        ...getOfficeListRowSx(ui, theme, { selected: isSelected }),
                      }}
                    >
                      <TableCell sx={baseBodyCellSx}><TextLine bold color="primary.main" value={socket.socket_code || '-'} /></TableCell>
                      <TableCell sx={baseBodyCellSx}><TextLine value={socket.device_code || '-'} /></TableCell>
                      <TableCell sx={baseBodyCellSx}><MonoLine value={socket.port_name || '-'} /></TableCell>
                      <TableCell sx={baseBodyCellSx}><TextLine value={socket.location_code || '-'} /></TableCell>
                      <TableCell sx={baseBodyCellSx}><TextLine color="text.secondary" value={socket.vlan_raw || '-'} /></TableCell>
                      <TableCell sx={baseBodyCellSx}>
                        {ips.length > 0 ? ips.map((ip) => <MonoLine key={`${socket.id}-ip-${ip}`} value={ip} />) : <MonoLine value="-" />}
                      </TableCell>
                      <TableCell sx={baseBodyCellSx}>
                        {macs.length > 0 ? macs.map((mac) => <MonoLine key={`${socket.id}-mac-${mac}`} value={mac} />) : <MonoLine value="-" />}
                      </TableCell>
                      <TableCell sx={baseBodyCellSx}>
                        {names.length > 0 ? names.map((name) => <TextLine key={`${socket.id}-name-${name}`} value={name} />) : <TextLine value="-" />}
                      </TableCell>
                      <TableCell sx={baseBodyCellSx}>
                        {fios.length > 0 ? fios.map((fio) => <TextLine key={`${socket.id}-fio-${fio}`} value={fio} />) : <TextLine value="-" />}
                      </TableCell>
                      {canEdit && (
                        <TableCell align="center" sx={{ ...baseBodyCellSx, width: COL.actions.w }}>
                          <Tooltip title="Удалить розетку">
                            <span>
                              <IconButton
                                size="small"
                                color="error"
                                disabled={isDeleting}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onDeleteSocket?.(socket, event);
                                }}
                              >
                                <DeleteOutlineIcon sx={{ fontSize: 16 }} />
                              </IconButton>
                            </span>
                          </Tooltip>
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })}

                {useVirtualization && bottomSpacerHeight > 0 && (
                  <TableRow>
                    <TableCell colSpan={visibleColumnCount} sx={{ p: 0, borderBottom: 'none', height: `${bottomSpacerHeight}px` }} />
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Paper>
    </Box>
  );
}

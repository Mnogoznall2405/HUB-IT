import React, { useMemo } from 'react';
import {
  Box,
  Button,
  Card,
  CardActionArea,
  Chip,
  IconButton,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import EditIcon from '@mui/icons-material/Edit';
import DeleteIcon from '@mui/icons-material/Delete';
import { buildOfficeUiTokens, getOfficePanelSx } from '../../theme/officeUiTokens';

const metricCellSx = {
  whiteSpace: 'nowrap',
  textAlign: 'right',
  fontVariantNumeric: 'tabular-nums',
};

function BranchActions({ branch, ui, onEditClick, onDeleteClick }) {
  return (
    <Stack direction="row" spacing={0.5} justifyContent="flex-end">
      <IconButton
        aria-label={`Редактировать филиал ${branch.name}`}
        size="small"
        onClick={(event) => {
          event.stopPropagation();
          onEditClick?.(branch);
        }}
        sx={{ bgcolor: ui.actionBg, '&:hover': { bgcolor: ui.actionHover }, minWidth: 36, minHeight: 36 }}
      >
        <EditIcon fontSize="small" />
      </IconButton>
      <IconButton
        aria-label={`Удалить филиал ${branch.name}`}
        size="small"
        color="error"
        onClick={(event) => {
          event.stopPropagation();
          onDeleteClick?.(branch);
        }}
        sx={{ bgcolor: ui.actionBg, '&:hover': { bgcolor: ui.actionHover }, minWidth: 36, minHeight: 36 }}
      >
        <DeleteIcon fontSize="small" />
      </IconButton>
    </Stack>
  );
}

export default function BranchList({
  branches,
  canEdit,
  onBranchClick,
  onEditClick,
  onDeleteClick,
  emptyHint = '',
}) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const isMobile = useMediaQuery(theme.breakpoints.down('md'));

  if (!branches || branches.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
        {emptyHint || 'Филиалы не найдены.'}
      </Typography>
    );
  }

  if (!isMobile) {
    return (
      <TableContainer component={Paper} elevation={0} sx={getOfficePanelSx(ui, { boxShadow: 'none', borderRadius: 0 })}>
        <Table size="small" aria-label="Список филиалов">
          <TableHead>
            <TableRow>
              <TableCell sx={{ fontWeight: 700 }}>Филиал</TableCell>
              <TableCell sx={{ ...metricCellSx, fontWeight: 700 }}>Устройства</TableCell>
              <TableCell sx={{ ...metricCellSx, fontWeight: 700 }}>Порты</TableCell>
              <TableCell sx={{ ...metricCellSx, fontWeight: 700 }}>Розетки</TableCell>
              <TableCell sx={{ ...metricCellSx, fontWeight: 700, display: { md: 'none', lg: 'table-cell' } }}>Карты</TableCell>
              <TableCell sx={{ ...metricCellSx, fontWeight: 700, display: { md: 'none', lg: 'table-cell' } }}>Точки</TableCell>
              {canEdit && <TableCell align="right" sx={{ width: 104 }} />}
            </TableRow>
          </TableHead>
          <TableBody>
            {branches.map((branch) => (
              <TableRow
                key={branch.id}
                hover
                onClick={() => onBranchClick(branch)}
                tabIndex={0}
                onKeyDown={(event) => {
                  // Nested edit/delete buttons bubble their keydown: without
                  // this guard the row would swallow Enter/Space meant for
                  // them and open the branch instead of the editor dialog.
                  if (event.target !== event.currentTarget) return;
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onBranchClick(branch);
                  }
                }}
                sx={{ cursor: 'pointer', '&:last-child td': { borderBottom: 0 } }}
              >
                <TableCell sx={{ minWidth: 260 }}>
                  <Button
                    variant="text"
                    size="small"
                    onClick={(event) => {
                      event.stopPropagation();
                      onBranchClick(branch);
                    }}
                    sx={{
                      p: 0,
                      minWidth: 0,
                      justifyContent: 'flex-start',
                      textAlign: 'left',
                      color: 'text.primary',
                      fontWeight: 700,
                      textTransform: 'none',
                    }}
                  >
                    {branch.name}
                  </Button>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.2 }}>
                    {branch.branch_code}{branch.default_site_code ? ` · сайт ${branch.default_site_code}` : ''}
                  </Typography>
                </TableCell>
                <TableCell sx={metricCellSx}>{branch.devices_count || 0}</TableCell>
                <TableCell sx={metricCellSx}>{branch.ports_count || 0}</TableCell>
                <TableCell sx={metricCellSx}>{branch.sockets_count || 0}</TableCell>
                <TableCell sx={{ ...metricCellSx, display: { md: 'none', lg: 'table-cell' } }}>{branch.maps_count || 0}</TableCell>
                <TableCell sx={{ ...metricCellSx, display: { md: 'none', lg: 'table-cell' } }}>{branch.map_points_count || 0}</TableCell>
                {canEdit && (
                  <TableCell align="right" sx={{ width: 104 }}>
                    <BranchActions branch={branch} ui={ui} onEditClick={onEditClick} onDeleteClick={onDeleteClick} />
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
    );
  }

  return (
    <Stack spacing={1}>
      {branches.map((branch) => (
        <Card
          key={branch.id}
          variant="outlined"
          sx={{
            bgcolor: ui.panelSolid,
            borderColor: ui.borderSoft,
            boxShadow: 'none',
            overflow: 'hidden',
          }}
        >
          {/* Кликабельная область и кнопки действий — siblings: вложенные
              <button> внутри <button> CardActionArea — невалидный DOM. */}
          <Stack direction="row" alignItems="stretch">
            <CardActionArea
              onClick={() => onBranchClick(branch)}
              sx={{ p: 0, flex: 1, minWidth: 0 }}
            >
              <Box sx={{ p: 1.2 }}>
                <Typography variant="subtitle1" fontWeight={700} noWrap>{branch.name}</Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.8 }}>
                  {branch.branch_code}{branch.default_site_code ? ` · сайт ${branch.default_site_code}` : ''}
                </Typography>
                <Stack direction="row" spacing={0.5} useFlexGap flexWrap="wrap">
                  <Chip size="small" label={`Уст ${branch.devices_count || 0}`} />
                  <Chip size="small" label={`Порты ${branch.ports_count || 0}`} />
                  <Chip size="small" label={`Роз ${branch.sockets_count || 0}`} />
                  <Chip size="small" label={`Карты ${branch.maps_count || 0}`} />
                </Stack>
              </Box>
            </CardActionArea>
            {canEdit && (
              <Box sx={{ p: 0.8, flexShrink: 0, alignSelf: 'center' }}>
                <BranchActions branch={branch} ui={ui} onEditClick={onEditClick} onDeleteClick={onDeleteClick} />
              </Box>
            )}
          </Stack>
        </Card>
      ))}
    </Stack>
  );
}

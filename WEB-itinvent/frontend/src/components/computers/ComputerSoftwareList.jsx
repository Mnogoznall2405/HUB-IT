import React, { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Button,
  Checkbox,
  Chip,
  FormControlLabel,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import AppsOutlinedIcon from '@mui/icons-material/AppsOutlined';
import HistoryOutlinedIcon from '@mui/icons-material/HistoryOutlined';
import { DetailCard, ListPager } from './ComputerDrawer';
import ComputerSoftwareHistory from './ComputerSoftwareHistory';
import { rows, text } from './DiagnosticSections';

const SCOPE_LABELS = { user: 'пользователя', store: 'Microsoft Store', portable: 'Portable' };
const PAGE_SIZE = 10;

const formatCollectedAt = (ts) => {
  const value = typeof ts === 'string' || typeof ts === 'number' ? Number(ts) : NaN;
  if (!Number.isFinite(value) || value <= 0) return '-';
  return new Date(value * 1000).toLocaleString('ru-RU');
};

const formatInstallDate = (raw) => {
  const text = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  if (/^\d{8}$/.test(text)) return `${text.slice(6, 8)}.${text.slice(4, 6)}.${text.slice(0, 4)}`;
  return text || '';
};

export default function ComputerSoftwareList({ software, history }) {
  const [showHistory, setShowHistory] = useState(false);
  const hasHistory = Array.isArray(history?.events);
  const viewingHistory = hasHistory && showHistory;
  const [filter, setFilter] = useState('');
  const [portableOnly, setPortableOnly] = useState(false);
  const [page, setPage] = useState(0);
  const hasPortable = Array.isArray(software?.portable?.items);
  const allowPortable = hasPortable || (viewingHistory && rows(history.events).some((event) => event.scope === 'portable'));
  const items = useMemo(() => [
    ...rows(software?.items),
    ...rows(software?.portable?.items).map((item) => ({ ...item, scope: 'portable' })),
  ].filter((item) => text(item.display_name)).map((item) => ({
    display_name: text(item.display_name), display_version: text(item.display_version),
    publisher: text(item.publisher), install_date: item.install_date, scope: text(item.scope),
  })), [software]);
  const needle = filter.trim().toLowerCase();
  const visible = useMemo(
    () => items.filter((item) => (!portableOnly || item.scope === 'portable')
      && (!needle || `${item.display_name} ${item.display_version || ''} ${item.publisher || ''}`.toLowerCase().includes(needle))),
    [items, needle, portableOnly],
  );
  const pages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  useEffect(() => {
    if (!allowPortable) setPortableOnly(false);
  }, [allowPortable]);
  useEffect(() => {
    setPage((current) => Math.min(current, pages - 1));
  }, [pages]);
  const clampedPage = Math.min(page, pages - 1);
  const pageRows = visible.slice(clampedPage * PAGE_SIZE, clampedPage * PAGE_SIZE + PAGE_SIZE);

  return (
    <DetailCard
      title="Программы и версии"
      icon={<AppsOutlinedIcon sx={{ color: 'text.secondary' }} fontSize="small" />}
      aside={hasHistory && (
        <Button
          size="small"
          variant={viewingHistory ? 'contained' : 'outlined'}
          startIcon={<HistoryOutlinedIcon />}
          aria-pressed={viewingHistory}
          onClick={() => setShowHistory((open) => !open)}
          sx={{ minHeight: 44, maxWidth: '100%' }}
        >
          История ({history.events.length})
        </Button>
      )}
      data-testid="computer-software"
    >
      {!viewingHistory && !Array.isArray(software?.items) && !hasPortable ? (
        <Typography variant="body2" color="text.secondary">
          {history?.state === 'incomplete' ? 'Последний список программ неполный. Сравнение пропущено.' : 'Агент ещё не прислал список программ.'}
        </Typography>
      ) : (
        <Stack spacing={1.2} sx={{ minWidth: 0 }}>
          <TextField
            size="small"
            fullWidth
            label="Название, версия или издатель"
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value);
              setPage(0);
            }}
          />
          {allowPortable ? (
            <FormControlLabel
              control={(
                <Checkbox
                  size="small"
                  checked={portableOnly}
                  onChange={(event) => {
                    setPortableOnly(event.target.checked);
                    setPage(0);
                  }}
                />
              )}
              label="Только portable"
            />
          ) : !viewingHistory && (
            <Typography variant="body2" color="text.secondary">В этом снимке нет сведений о portable-программах.</Typography>
          )}
          {viewingHistory ? (
            <ComputerSoftwareHistory key={`${needle}:${portableOnly}`} history={history} needle={needle} portableOnly={portableOnly} />
          ) : (
            <>
              {history?.state === 'incomplete' && (
                <Typography variant="body2" color="text.secondary" role="status">
                  Последний список программ неполный. Сравнение пропущено.
                </Typography>
              )}
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
              Программ: {visible.length}{needle || portableOnly ? ` из ${items.length}` : ''} · Обновлено: {formatCollectedAt(software?.collected_at)}
              {software?.portable?.truncated ? ' · Список portable неполный: достигнут лимит сбора.' : ''}
            </Typography>
            <Box sx={{ overflowX: 'hidden', minWidth: 0 }}>
              <Table size="small" sx={{ tableLayout: 'fixed', width: '100%' }}>
                <TableHead>
                  <TableRow>
                    <TableCell sx={{ width: '64%', px: { xs: 1, sm: 2 } }}>Программа</TableCell>
                    <TableCell align="right" sx={{ px: { xs: 1, sm: 2 } }}>Версия</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {pageRows.map((item, index) => {
                    const installDate = formatInstallDate(item.install_date);
                    return (
                      <TableRow key={`${item.display_name}|${item.display_version}|${index}`}>
                        <TableCell sx={{ overflowWrap: 'anywhere', minWidth: 0, px: { xs: 1, sm: 2 } }}>
                          <Typography component="span" variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                            {item.display_name}
                          </Typography>
                          {Object.hasOwn(SCOPE_LABELS, item.scope) ? (
                            <Chip size="small" variant="outlined" label={SCOPE_LABELS[item.scope]} sx={{ ml: 0.8, maxWidth: '100%' }} />
                          ) : null}
                          {item.publisher ? (
                            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                              {item.publisher}
                            </Typography>
                          ) : null}
                          {installDate ? (
                            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                              Установлена: {installDate}
                            </Typography>
                          ) : null}
                        </TableCell>
                        <TableCell align="right" sx={{ overflowWrap: 'anywhere', minWidth: 0, px: { xs: 1, sm: 2 } }}>
                          {item.display_version || 'Не указана'}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                  {visible.length === 0 && (
                    <TableRow><TableCell colSpan={2}>Программ по выбранным условиям нет.</TableCell></TableRow>
                  )}
                </TableBody>
              </Table>
            </Box>
            <ListPager page={clampedPage} pages={pages} onChange={setPage} label="программам" />
            </>
          )}
        </Stack>
      )}
    </DetailCard>
  );
}

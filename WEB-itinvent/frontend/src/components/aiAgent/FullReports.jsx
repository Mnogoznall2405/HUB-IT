import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Box, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Stack, TextField, Typography } from '@mui/material';
import { loadAssistantReport } from '../../api/assistantReports';
import { captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { AssistantButton as Button } from './AssistantControls';

const reports = [
  ['fleet.xlsx', 'Аудит всех ПК и план поддержки'],
  ['cleaning.xlsx', 'Профилактика и чистка всех ПК'],
  ['support.docx', 'План развития поддержки для руководства'],
];

export default function FullReports({ onAttach, disabled = false, requiredCount, onChooserOpen }) {
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [branch, setBranch] = useState('');
  const [days, setDays] = useState('90');
  const [selected, setSelected] = useState([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const current = useRef(null);
  useEffect(() => () => current.current?.abort(), []);
  const daysValid = Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 3650;
  const params = (name) => ({
    ...(branch.trim() ? { branch: branch.trim() } : {}),
    ...(name === 'cleaning.xlsx' ? { period_days: Number(days) } : {}),
  });

  const download = async (event, name) => {
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected || current.current || disabled) return;
    const session = captureBrowserAccountSession();
    if (!session.isCurrent()) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(name);
    setError('');
    try {
      const file = await loadAssistantReport(name, params(name), controller.signal);
      if (!session.isCurrent() || controller.signal.aborted) return;
      const link = document.createElement('a');
      link.download = file.name;
      link.href = URL.createObjectURL(file);
      try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 10000); }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause.response?.status === 403
        ? 'Нет доступа к этому отчёту.' : 'Не удалось сформировать отчёт. Проверьте филиал и доступность данных.');
    } finally {
      current.current = null;
      if (!controller.signal.aborted) setBusy('');
    }
  };

  const attach = (event) => {
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected || disabled || current.current) return;
    const session = captureBrowserAccountSession();
    if (!session.isCurrent()) return;
    onAttach(event, async (signal) => {
      const files = [];
      for (const name of selected) {
        if (!session.isCurrent() || signal.aborted) throw new DOMException('Отменено', 'AbortError');
        files.push(await loadAssistantReport(name, params(name), signal));
      }
      if (!session.isCurrent() || signal.aborted) throw new DOMException('Отменено', 'AbortError');
      return files;
    });
    setOpen(false);
  };

  return (
    <>
      <Button size="small" variant={onAttach ? 'outlined' : 'text'} disabled={disabled}
        onClick={() => { onChooserOpen?.(); setOpen(true); setError(''); setSelected([]); }}>
        {onAttach ? 'Прикрепить полные отчёты' : 'Полные отчёты'}
      </Button>
      <Dialog open={open} onClose={() => { if (!busy) setOpen(false); }} maxWidth="sm" fullWidth
        aria-labelledby={titleId} PaperProps={{ sx: { m: { xs: 1.5, sm: 4 }, width: '100%' } }}>
        <DialogTitle id={titleId}>Полные отчёты</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2}>
            <Typography variant="body2">
              Данные пересчитываются по всем доступным ПК выбранной базы. В отчёт входят и ПК без свежих данных.
            </Typography>
            <TextField label="Филиал" placeholder="Все доступные" size="small" value={branch} disabled={Boolean(busy)}
              onChange={(event) => setBranch(event.target.value)} inputProps={{ maxLength: 220 }}
              helperText="Точное название. Оставьте пустым для всех филиалов." />
            <TextField label="Период профилактики, суток" type="number" value={days} size="small" error={!daysValid}
              inputProps={{ min: 1, max: 3650, step: 1 }} helperText={daysValid ? null : 'Укажите от 1 до 3650 суток.'}
              disabled={Boolean(busy)} onChange={(event) => setDays(event.target.value)} />
            {reports.map(([name, label]) => (
              <Box key={name} sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                {onAttach ? (
                  <FormControlLabel sx={{ flex: '1 1 205px', mr: 0, minHeight: 44 }}
                    control={<Checkbox checked={selected.includes(name)} disabled={disabled || Boolean(busy)}
                      onChange={(_, checked) => setSelected((old) => checked ? [...old, name] : old.filter((v) => v !== name))} />}
                    label={`${label} · ${name}`} />
                ) : <Typography variant="body2" sx={{ flex: '1 1 205px' }}>{label} · {name}</Typography>}
                <Button aria-label={`Скачать ${name}`} disabled={disabled || Boolean(busy) || (name === 'cleaning.xlsx' && !daysValid)}
                  onClick={(event) => download(event, name)} variant="outlined" size="small">
                  {busy === name ? 'Формируем…' : 'Скачать'}
                </Button>
              </Box>
            ))}
            {onAttach && <Typography variant="body2" role="status">
              Выбрано: {selected.length}{requiredCount ? ` из ${requiredCount}` : ''}.
              {' '}Файлы будут сохранены в «Мои файлы» на 7 дней. Письмо останется черновиком.
            </Typography>}
            {error && <Alert severity="error">{error}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
          <Button disabled={Boolean(busy)} onClick={() => setOpen(false)}>Закрыть</Button>
          {onAttach && <Button variant="contained" onClick={attach}
            disabled={disabled || Boolean(busy) || !selected.length || Boolean(requiredCount && selected.length !== requiredCount)
              || (selected.includes('cleaning.xlsx') && !daysValid)}>Прикрепить к одному письму</Button>}
        </DialogActions>
      </Dialog>
    </>
  );
}

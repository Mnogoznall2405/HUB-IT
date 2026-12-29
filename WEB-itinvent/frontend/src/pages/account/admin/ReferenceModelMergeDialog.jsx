import { useEffect, useState } from 'react';
import {
  Alert, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent,
  DialogTitle, FormControlLabel, MenuItem, Stack, TextField, Typography,
} from '@mui/material';
import { getReferenceErrorMessage, itinventReferencesAPI } from '../../../api/itinventReferences';

function ModelSummary({ title, model }) {
  return (
    <Box sx={{ flex: 1, minWidth: 0, border: 1, borderColor: 'divider', borderRadius: 1, p: 1.5, overflowWrap: 'anywhere' }}>
      <Typography variant="caption" color="text.secondary">{title}</Typography>
      <Typography fontWeight={600}>№{model.id} · {model.name}</Typography>
      <Typography variant="body2">{model.type_name} · {model.vendor_name || 'Производитель не указан'}</Typography>
      <Typography variant="body2">
        Карточек — {model.card_count}, в архиве — {model.archive_count}, событий — {model.history_count}
      </Typography>
    </Box>
  );
}

export default function ReferenceModelMergeDialog({ row, rows, dbId, ciType, onClose, onMerged }) {
  const others = rows.filter((item) => item.id !== row.id && item.duplicate_key === row.duplicate_key
    && item.type_no === row.type_no && item.ci_type === row.ci_type);
  const [partner, setPartner] = useState(others[0]?.id);
  const [reverse, setReverse] = useState(false);
  const [plan, setPlan] = useState(null);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [acceptVendor, setAcceptVendor] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const source = reverse ? partner : row.id;
  const target = reverse ? row.id : partner;

  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    setError('');
    setConfirmed(false);
    setAcceptVendor(false);
    if (!partner) {
      setError('Пара недоступна. Обновите справочник.');
      return;
    }
    itinventReferencesAPI.previewModelMerge({ source_id: source, target_id: target, ci_type: ciType }, { dbId })
      .then((result) => { if (!cancelled) setPlan(result); })
      .catch((err) => { if (!cancelled) setError(getReferenceErrorMessage(err, 'Не удалось загрузить предварительный просмотр.')); });
    return () => { cancelled = true; };
  }, [dbId, ciType, source, target, partner, retry]);

  const ready = plan && plan.source.id === source && plan.target.id === target && plan.db_id === dbId && plan.ci_type === ciType;
  const canSave = ready && confirmed && (!plan.vendor_change || acceptVendor) && !saving;
  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError('');
    try {
      const result = await itinventReferencesAPI.confirmModelMerge({
        source_id: source, target_id: target, ci_type: ciType, preview_token: plan.preview_token,
        accept_vendor_change: acceptVendor, confirm: true,
      }, { dbId });
      onMerged(result);
    } catch (err) {
      if ([404, 409].includes(err.response?.status)) setPlan(null);
      setError(getReferenceErrorMessage(err, 'Не удалось подтвердить результат. Повторите запрос.'));
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={saving ? undefined : onClose} fullWidth maxWidth="md">
      <DialogTitle>Объединение моделей · {dbId}</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          {others.length > 1 && (
            <TextField select label="Вторая модель" size="small" value={partner} disabled={saving}
              onChange={(event) => setPartner(event.target.value)}>
              {others.map((item) => (
                <MenuItem key={item.id} value={item.id}>№{item.id} · {item.name} · {item.vendor_name || 'Без производителя'}</MenuItem>
              ))}
            </TextField>
          )}
          {error && <Alert severity="error" action={!saving && partner
            ? <Button color="inherit" onClick={() => setRetry((n) => n + 1)}>Обновить просмотр</Button> : null}>{error}</Alert>}
          {!ready && !error && <CircularProgress size={24} />}
          {ready && (
            <>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems="stretch">
                <ModelSummary title="Скрыть из справочника" model={plan.source} />
                <Button disabled={saving} onClick={() => setReverse(!reverse)}>Поменять местами</Button>
                <ModelSummary title="Оставить в справочнике" model={plan.target} />
              </Stack>
              <Typography>Переносим карточек — {plan.move_count}. У модели №{target} станет {plan.final_count}.</Typography>
              {plan.cards.length > 0 && (
                <Box sx={{ maxHeight: 200, overflow: 'auto', overflowWrap: 'anywhere' }}>
                  {plan.cards.map((card) => (
                    <Typography key={card.id} variant="body2" sx={{ py: 0.5 }}>
                      #{card.id} · Инв. {card.inv_no || '—'} · Сер. {card.serial_no || '—'} · Количество {card.qty ?? '—'}
                    </Typography>
                  ))}
                </Box>
              )}
              <Typography variant="body2" color="text.secondary">
                Номера карточек, документы и привязки сохранятся. Архив и прежние события останутся без изменений.
                В историю каждой перенесённой карточки добавится запись об объединении.
              </Typography>
              {plan.vendor_change && (
                <Alert severity="warning">
                  <FormControlLabel control={<Checkbox checked={acceptVendor} disabled={saving}
                    onChange={(event) => setAcceptVendor(event.target.checked)} />}
                    label="Производители различаются. Подтверждаю смену производителя" />
                </Alert>
              )}
              <FormControlLabel control={<Checkbox checked={confirmed} disabled={saving}
                onChange={(event) => setConfirmed(event.target.checked)} />}
                label={`Подтверждаю объединение №${source} с №${target}. Оставить №${target}`} />
            </>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button disabled={saving} onClick={onClose}>Отмена</Button>
        <Button variant="contained" disabled={!canSave} onClick={save}>Объединить</Button>
      </DialogActions>
    </Dialog>
  );
}

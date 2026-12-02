import { useEffect, useState } from 'react';

import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';

import MyFilesRetentionPicker, { formatRetentionDaysFull } from './MyFilesRetentionPicker';

const formatExpiryDateTime = (value) => {
  const timestamp = Date.parse(String(value || ''));
  if (!Number.isFinite(timestamp)) return '';
  return new Date(timestamp).toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
};

/**
 * Extend-retention dialog for one or many files. Nothing is preselected:
 * the user must pick the new retention explicitly, mirroring the upload
 * dialog's mandatory-choice rule.
 */
export default function MyFilesRetentionDialog({ open, files, busy = false, onClose, onConfirm }) {
  const [retention, setRetention] = useState(null);

  useEffect(() => {
    if (open) setRetention(null);
  }, [open]);

  const list = Array.isArray(files) ? files : [];
  const single = list.length === 1 ? list[0] : null;
  const finiteSingle = single && Number(single.retention_days || 0) > 0;
  const currentExpiry = finiteSingle ? formatExpiryDateTime(single.expires_at) : '';
  const latestExpiry = Math.max(0, ...list.map((file) => Date.parse(String(file.expires_at || '')) || 0));
  const now = Date.now();
  const disabledOptions = [1, 3, 7, 10, 30].filter((days) =>
    list.some((file) => Number(file.retention_days) === 0)
    || now + days * 86400000 < latestExpiry);
  const canConfirm = retention !== null && !disabledOptions.includes(retention);

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        {list.length > 1 ? `Продление срока хранения (${list.length})` : 'Продление срока хранения'}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {single ? (
            <Typography variant="body2" color="text.secondary" sx={{ wordBreak: 'break-word' }}>
              {single.original_file_name || single.download_file_name || single.name || 'Файл'}
              {finiteSingle && currentExpiry ? ` — сейчас удалится ${currentExpiry}` : ''}
              {!finiteSingle ? ' — сейчас хранится бессрочно' : ''}
            </Typography>
          ) : (
            <Typography variant="body2" color="text.secondary">
              Выбрано файлов: {list.length}. Новый срок применится ко всем выбранным файлам.
            </Typography>
          )}
          <MyFilesRetentionPicker
            value={retention}
            onChange={setRetention}
            disabledOptions={disabledOptions}
            expiryHintPrefix={list.length > 1 ? 'Файлы будут удалены' : 'Новая дата удаления'}
            expiryHintSuffix="Действующие публичные ссылки сохранятся, если не были отозваны."
          />
          {disabledOptions.length > 0 ? <Typography variant="caption" color="text.secondary">
            Недоступные варианты сокращают текущий срок хранения.
          </Typography> : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Отмена</Button>
        <Button
          variant="contained"
          data-testid="my-files-retention-confirm"
          disabled={busy || !canConfirm}
          onClick={() => onConfirm(Number(retention))}
        >
          {retention === null
            ? 'Продлить'
            : Number(retention) === 0
              ? 'Сделать бессрочным'
              : `Продлить на ${formatRetentionDaysFull(retention).toLowerCase()}`}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

import { useEffect, useId, useRef, useState } from 'react';
import { Box, Button, Stack, Typography } from '@mui/material';
import AttachmentOpen from './AttachmentOpen';
import { loadPinnedReport } from '../../api/assistantReports';
import { captureBrowserAccountSession } from '../../lib/browserAccountSession';

const formatSize = (bytes) => {
  const n = Number(bytes);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
  if (n >= 1024) return `${Math.round(n / 1024)} КБ`;
  return `${n} Б`;
};

const validPin = (pin) => pin && typeof pin === 'object'
  && typeof pin.file_name === 'string' && pin.file_name
  && Number.isInteger(pin.size) && pin.size > 0
  && typeof pin.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(pin.sha256);

// The exact frozen HUB reports of one pinned mail card. Only a pending card
// offers the verified download; after a decision the names stay as a record of
// what the letter carried. Bytes are verified against the pinned size and
// SHA-256 before any browser download — never an arbitrary path or name.
export default function PinnedReports({ mail, actionId, pending = false }) {
  const titleId = useId();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const current = useRef(null);
  useEffect(() => () => current.current?.abort(), []);
  useEffect(() => {
    // A different card must never inherit this card's in-flight download.
    current.current?.abort();
    current.current = null;
    setBusy('');
    setError('');
  }, [actionId, pending]);

  const pins = Array.isArray(mail?.report_documents) ? mail.report_documents.filter(validPin) : [];
  if (!pins.length) return null;
  const scopeAll = mail.report_scope === 'all';
  const details = [
    scopeAll ? 'Все доступные базы' : '',
    mail.report_branch ? `Филиал: ${mail.report_branch}` : '',
    Number.isInteger(mail.report_period_days) ? `Период: ${mail.report_period_days} дн.` : '',
  ].filter(Boolean).join(' · ');

  const download = async (event, pin) => {
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected || current.current || !pending) return;
    const session = captureBrowserAccountSession();
    if (!session.isCurrent()) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(pin.file_name);
    setError('');
    try {
      const file = await loadPinnedReport(actionId, pin, controller.signal);
      if (!session.isCurrent() || controller.signal.aborted) return;
      const link = document.createElement('a');
      link.download = file.name;
      link.href = URL.createObjectURL(file);
      try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 10000); }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause.response?.status === 403 || cause.response?.status === 404
          ? `Отчёт ${pin.file_name} недоступен. Проверьте права и повторите.`
          : `Не удалось получить ${pin.file_name}. Проверьте доступность данных и повторите.`);
      }
    } finally {
      if (current.current === controller) current.current = null;
      if (!controller.signal.aborted) setBusy('');
    }
  };

  return (
    <Box component="section" aria-labelledby={titleId} data-testid="pinned-reports"
      sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, mt: 0.25 }}>
      <Typography id={titleId} component="h3" variant="caption"
        sx={{ fontSize: 12.5, fontWeight: 700, color: 'inherit' }}>
        Отчёты HUB — точные файлы этого письма
      </Typography>
      {details ? (
        <Typography variant="caption" sx={{ fontSize: 12, color: 'text.secondary', overflowWrap: 'anywhere' }}>
          {details}
        </Typography>
      ) : null}
      <Stack direction="row" useFlexGap flexWrap="wrap" spacing={0.75} sx={{ gap: 0.75 }}>
        {pins.map((pin) => (pending ? (
          <Stack key={pin.file_name + pin.sha256} direction="row" useFlexGap flexWrap="wrap" alignItems="center">
            <Button size="small" variant="outlined"
              disabled={Boolean(busy)}
              aria-label={`Скачать ${pin.file_name}`}
              onClick={(event) => download(event, pin)}
              sx={{ textTransform: 'none', minHeight: { xs: 44, md: 36 }, overflowWrap: 'anywhere', whiteSpace: 'normal', textAlign: 'left' }}>
              {busy === pin.file_name
                ? `Получение ${pin.file_name}…`
                : `${pin.file_name} (${formatSize(pin.size)})`}
            </Button>
            <AttachmentOpen name={pin.file_name} size={pin.size} digest={pin.sha256}
              read={(signal) => loadPinnedReport(actionId, pin, signal)} />
          </Stack>
        ) : (
          <Typography key={pin.file_name} variant="caption"
            sx={{ fontSize: 12.5, color: 'text.secondary', overflowWrap: 'anywhere', alignSelf: 'center' }}>
            {`${pin.file_name} (${formatSize(pin.size)})`}
          </Typography>
        )))}
      </Stack>
      {error ? (
        <Typography role="alert" variant="caption" sx={{ fontSize: 12.5, color: 'error.main', overflowWrap: 'anywhere' }}>
          {error}
        </Typography>
      ) : null}
    </Box>
  );
}

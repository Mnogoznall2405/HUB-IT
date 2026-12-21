import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  Checkbox,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Stack,
  Typography,
} from '@mui/material';

import chatAttachmentsAPI from '../../api/chatAttachments';
import { HISTORY_UPDATED, listDocuments, updateDocuments } from '../../api/assistantDocumentHistory';
import { sha256Hex } from '../../api/assistantDocumentTransfer';
import { buildAttachmentBlobPayload, downloadBlobFile } from '../mail/mailMessageFileActions';
import { formatFileSize } from '../../lib/myFilesPreview';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';

const MAX_DOCUMENTS = 5;
const MAX_COMBINED_BYTES = 8 * 1024 * 1024;

const casefoldName = (value) => String(value || '').trim().toLowerCase();

const ineligibleReason = (row) => {
  if (Number(row?.size || 0) > MAX_COMBINED_BYTES) return 'Файл больше 8 МБ';
  if (Number(row?.size || 0) < 1) return 'Файл пуст';
  return 'Формат не поддерживается';
};

const formatStamp = (value) => {
  const time = Date.parse(value || '');
  if (!Number.isFinite(time)) return '';
  try {
    return new Date(time).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
};

/**
 * Typed controls of one shared-history mail card: verified downloads of the pinned
 * documents and the employee-driven pick/replace/remove flow. Nothing is posted
 * automatically, on a synthetic click or for another account; a successful change
 * is always a NEW server card — this card is only ever superseded, never edited.
 */
export default function HistoryDocuments({ card, pins, pending, busy, historyScope, onBusyChange, onReplaced }) {
  const mail = card?.preview?.mail && typeof card.preview.mail === 'object' ? card.preview.mail : {};
  const scope = String(mail.history_scope || '');
  // Only the two server-defined scopes may change anything: shared needs no binding,
  // desktop needs both scoped fields — anything else is read-only.
  const scopedChange = scope === 'shared'
    || (scope === 'desktop' && Boolean(historyScope?.binding_id) && Boolean(historyScope?.opencode_session_id));
  const [account] = useState(captureBrowserAccountSession);
  const accountCurrent = useCallback(() => account.isCurrent(), [account]);
  const [downloadBusy, setDownloadBusy] = useState('');
  const [downloadError, setDownloadError] = useState('');
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState([]);
  const [nextBefore, setNextBefore] = useState(null);
  const [listState, setListState] = useState('idle');
  const [listError, setListError] = useState('');
  const [selected, setSelected] = useState(() => new Set());
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(new Set());
  const controllersRef = useRef(new Map());

  useEffect(() => {
    mountedRef.current = true;
    const controllers = controllersRef.current;
    return () => {
      mountedRef.current = false;
      controllers.forEach(({ controller }) => controller.abort());
      controllers.clear();
    };
  }, []);

  useEffect(() => {
    const abortInvalidated = () => {
      if (account.isCurrent()) return;
      // The account changed underneath this surface: nothing captured here may
      // act or display further — abort, drop the listing and leave no busy state.
      controllersRef.current.forEach(({ controller }) => controller.abort());
      controllersRef.current.clear();
      inFlightRef.current.clear();
      if (!mountedRef.current) return;
      setRows([]);
      setSelected(new Set());
      setOpen(false);
      setSubmitting(false);
      setDownloadBusy('');
      setSubmitError('');
      setDownloadError('');
      setListState('idle');
    };
    window.addEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
    return () => window.removeEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
  }, [account]);

  // A socket refresh may settle or supersede this card while the picker is open:
  // a settled card accepts no further choices.
  useEffect(() => {
    if (!pending && open) setOpen(false);
  }, [pending, open]);

  const reportBusy = useCallback((value) => {
    setSubmitting(value);
    if (typeof onBusyChange === 'function') onBusyChange(value);
  }, [onBusyChange]);

  const downloadVerified = useCallback(async ({ messageId, attachmentId, fileName, size, sha256 }, key) => {
    const controller = new AbortController();
    controllersRef.current.set(key, { controller });
    setDownloadBusy(key);
    setDownloadError('');
    try {
      const response = await chatAttachmentsAPI.downloadAttachment(messageId, attachmentId, { signal: controller.signal });
      if (!accountCurrent() || controller.signal.aborted || !mountedRef.current) return;
      const { blob } = buildAttachmentBlobPayload({ response, attachment: { name: fileName } });
      if (blob.size !== Number(size)) throw new Error('size');
      if (sha256) {
        const digest = await sha256Hex(await blob.arrayBuffer());
        if (!accountCurrent() || controller.signal.aborted || !mountedRef.current) return;
        if (digest !== String(sha256 || '').toLowerCase()) throw new Error('digest');
      }
      downloadBlobFile(blob, fileName, { preferOpenFallback: true });
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setDownloadError(error?.name === 'AbortError' || error?.code === 'ERR_CANCELED'
        ? ''
        : 'Документ изменился или недоступен. Скачивание отменено.');
    } finally {
      inFlightRef.current.delete(key);
      if (controllersRef.current.get(key)?.controller === controller) controllersRef.current.delete(key);
      if (mountedRef.current) setDownloadBusy((current) => (current === key ? '' : current));
    }
  }, [accountCurrent]);

  const startDownload = useCallback((event, target) => {
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected) return;
    if (!accountCurrent()) return;
    const key = `download:${target.attachmentId}`;
    if (!target.attachmentId || inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    void downloadVerified(target, key);
  }, [accountCurrent, downloadVerified]);

  const handlePinDownload = useCallback((event, pin) => {
    startDownload(event, {
      messageId: pin.message_id,
      attachmentId: pin.attachment_id,
      fileName: pin.file_name,
      size: pin.size,
      sha256: pin.sha256,
    });
  }, [startDownload]);

  const handleRowDownload = useCallback((event, row) => {
    startDownload(event, {
      messageId: row.message_id,
      attachmentId: row.attachment_id,
      fileName: row.file_name,
      size: row.size,
      sha256: row.sha256 || '',
    });
  }, [startDownload]);

  const loadPage = useCallback(async (before, reset) => {
    if (!accountCurrent()) return;
    const controller = new AbortController();
    const key = 'list';
    controllersRef.current.get(key)?.controller.abort();
    controllersRef.current.set(key, { controller });
    setListState('loading');
    setListError('');
    try {
      const page = await listDocuments(card.conversation_id, before || undefined, controller.signal);
      if (!accountCurrent() || controller.signal.aborted || !mountedRef.current) return;
      const items = Array.isArray(page?.items) ? page.items : [];
      setRows((current) => (reset ? items : [...current, ...items]));
      setNextBefore(page?.has_more ? page.next_before || null : null);
      setListState('ready');
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setListState('error');
      setListError('Не удалось загрузить документы чата.');
    } finally {
      if (controllersRef.current.get(key)?.controller === controller) controllersRef.current.delete(key);
    }
  }, [accountCurrent, card.conversation_id]);

  const openDialog = useCallback((event) => {
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected) return;
    if (!accountCurrent() || busy || submitting || !pending) return;
    setSelected(new Set());
    setSubmitError('');
    setRows([]);
    setNextBefore(null);
    setOpen(true);
    void loadPage(null, true);
  }, [accountCurrent, busy, submitting, pending, loadPage]);

  const closeDialog = useCallback(() => {
    if (submitting) return;
    // No half-finished page may land in a closed dialog.
    controllersRef.current.get('list')?.controller.abort();
    setOpen(false);
  }, [submitting]);

  const toggle = useCallback((attachmentId) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(attachmentId)) next.delete(attachmentId);
      else next.add(attachmentId);
      return next;
    });
    setSubmitError('');
  }, []);

  const selectedRows = rows.filter((row) => selected.has(row.attachment_id));
  const selectedNames = new Set(selectedRows.map((row) => casefoldName(row.file_name)));
  const selectedBytes = selectedRows.reduce((sum, row) => sum + Number(row.size || 0), 0);
  const selectionProblem = selectedRows.length > MAX_DOCUMENTS
    ? `Можно выбрать не больше ${MAX_DOCUMENTS} файлов.`
    : selectedNames.size !== selectedRows.length
      ? 'Имена выбранных файлов должны различаться.'
      : selectedBytes > MAX_COMBINED_BYTES
        ? 'Суммарный размер больше 8 МБ.'
        : '';

  const submit = useCallback((event, ids) => {
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected) return;
    if (!accountCurrent() || !scopedChange || submitting || busy || !pending) return;
    if (inFlightRef.current.has('submit')) return;
    inFlightRef.current.add('submit');
    const controller = new AbortController();
    controllersRef.current.set('submit', { controller });
    reportBusy(true);
    setSubmitError('');
    void (async () => {
      try {
        const result = await updateDocuments(
          card.id,
          ids,
          scope === 'desktop' ? { binding_id: historyScope?.binding_id, opencode_session_id: historyScope?.opencode_session_id } : {},
          controller.signal,
        );
        if (!accountCurrent() || controller.signal.aborted || !mountedRef.current) return;
        // The only acceptable outcome is a NEW pending card in the same conversation:
        // a repeat, a foreign or settled card or a missing echo is not proof.
        if (!result?.id || result.id === card.id || result.conversation_id !== card.conversation_id
          || result.action_type !== 'office.mail.send' || !result.message_id || result.status !== 'pending') {
          throw Object.assign(new Error('mismatch'), { code: 'HISTORY_REPLY_MISMATCH' });
        }
        setOpen(false);
        if (typeof onReplaced === 'function') onReplaced(result);
        window.dispatchEvent(new CustomEvent(HISTORY_UPDATED, { detail: { conversationId: card.conversation_id } }));
      } catch (error) {
        if (!mountedRef.current || controller.signal.aborted) return;
        if (error?.name === 'AbortError' || error?.code === 'ERR_CANCELED') return;
        const status = error?.response?.status;
        if (status === 409) {
          setSubmitError('Документы недоступны или изменились. Закройте окно и откройте выбор заново.');
        } else if (status === 403) {
          setSubmitError('Действие недоступно в этой сессии. Обновите страницу.');
        } else {
          // A lost or unverifiable reply is never a reason to repeat the write: the
          // authoritative thread reload shows what actually happened before any retry.
          window.dispatchEvent(new CustomEvent(HISTORY_UPDATED, { detail: { conversationId: card.conversation_id } }));
          setSubmitError('Ответ не получен. Проверьте состояние карточки перед повтором.');
        }
      } finally {
        inFlightRef.current.delete('submit');
        if (controllersRef.current.get('submit')?.controller === controller) controllersRef.current.delete('submit');
        if (mountedRef.current) reportBusy(false);
      }
    })();
  }, [accountCurrent, busy, card, historyScope, onReplaced, pending, reportBusy, scope, scopedChange, submitting]);

  // Revision annotations are per exact file name, newest first — but two rows of one
  // name inside a single message are never a revision pair: neither gets a mark, and
  // the employee can only examine them individually, never trust a guessed revision.
  const rowMeta = (() => {
    const meta = new Map();
    const pairCounts = new Map();
    const nameCounts = new Map();
    for (const row of rows) {
      const pairKey = `${casefoldName(row.file_name)}|${row.message_id}`;
      pairCounts.set(pairKey, (pairCounts.get(pairKey) || 0) + 1);
      const name = casefoldName(row.file_name);
      nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    }
    const ranks = new Map();
    for (const row of rows) {
      const name = casefoldName(row.file_name);
      const rank = (ranks.get(name) || 0) + 1;
      ranks.set(name, rank);
      const ambiguous = pairCounts.get(`${name}|${row.message_id}`) > 1;
      const entry = { ambiguous };
      if (!ambiguous && nameCounts.get(name) > 1) {
        if (rank === 1) entry.mark = 'latest';
        if (rank === 2) entry.mark = 'previous';
      }
      meta.set(row.attachment_id, entry);
    }
    return meta;
  })();

  const pinList = Array.isArray(pins) ? pins : [];
  const canPick = pending && scopedChange;
  const controlsBusy = busy || submitting;

  return (
    <Stack spacing={0.5} sx={{ minWidth: 0 }}>
      {pinList.length ? (
        <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap" alignItems="center" sx={{ minWidth: 0 }}>
          {pinList.map((pin) => (
            <Button
              key={pin.attachment_id}
              size="small"
              variant="text"
              aria-label={`Скачать ${pin.file_name}`}
              disabled={controlsBusy || Boolean(downloadBusy)}
              onClick={(event) => handlePinDownload(event, pin)}
              sx={{
                'textTransform': 'none',
                'minHeight': { xs: 44, sm: 36 },
                '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: 1 },
              }}
            >
              {downloadBusy === `download:${pin.attachment_id}` ? 'Проверяю…' : pinList.length === 1 ? 'Скачать' : `Скачать ${pin.file_name}`}
            </Button>
          ))}
        </Stack>
      ) : null}
      {downloadError ? (
        <Typography role="alert" sx={{ fontSize: 12.5, color: 'error.main' }}>{downloadError}</Typography>
      ) : null}
      {pending && !scopedChange ? (
        <Typography sx={{ fontSize: 12.5, color: 'text.secondary' }}>
          Вложения этого письма выбираются в исходном окне HUB Desktop.
        </Typography>
      ) : null}
      {canPick ? (
        <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap">
          <Button
            size="small"
            variant="outlined"
            disabled={controlsBusy}
            onClick={openDialog}
            sx={{ 'textTransform': 'none', '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: 1 } }}
          >
            {pinList.length ? 'Заменить вложения' : 'Выбрать из истории'}
          </Button>
          {pinList.length ? (
            <Button
              size="small"
              variant="text"
              disabled={controlsBusy}
              onClick={(event) => submit(event, [])}
              sx={{ 'textTransform': 'none', '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: 1 } }}
            >
              Убрать вложения
            </Button>
          ) : null}
        </Stack>
      ) : null}
      {submitError && !open ? (
        <Typography role="alert" sx={{ fontSize: 12.5, color: 'error.main', overflowWrap: 'anywhere' }}>
          {submitError}
        </Typography>
      ) : null}
      <Dialog open={open} onClose={closeDialog} maxWidth="sm" fullWidth aria-label="Документы общего чата">
        <DialogTitle>Документы общего чата</DialogTitle>
        <DialogContent dividers sx={{ maxHeight: 320, overflowY: 'auto' }}>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
            До 5 файлов с разными именами, всего до 8 МБ.
          </Typography>
          {listState === 'loading' && !rows.length ? (
            <Stack alignItems="center" spacing={1} sx={{ py: 2 }}>
              <CircularProgress size={22} aria-label="Загрузка документов" />
            </Stack>
          ) : listState === 'error' && !rows.length ? (
            <Stack spacing={1}>
              <Typography role="alert" color="error.main" variant="body2">{listError}</Typography>
              <Button size="small" onClick={() => void loadPage(null, true)} sx={{ alignSelf: 'flex-start', textTransform: 'none' }}>
                Повторить
              </Button>
            </Stack>
          ) : !rows.length && listState === 'ready' ? (
            <Typography variant="body2" color="text.secondary">
              В общем чате пока нет документов. Добавьте файл в чат, затем откройте выбор заново.
            </Typography>
          ) : (
            <Stack spacing={0.25} sx={{ minWidth: 0 }}>
              {rows.map((row) => {
                const disabled = !row.eligible;
                const meta = rowMeta.get(row.attachment_id) || {};
                const label = [
                  row.file_name,
                  formatFileSize(Number(row.size || 0)),
                  `Сообщение №${row.sequence}`,
                  formatStamp(row.created_at),
                  meta.ambiguous ? `ID ${String(row.attachment_id).slice(0, 8)}` : '',
                  meta.ambiguous ? 'несколько копий в одном сообщении' : '',
                  meta.mark === 'latest' ? 'актуальная версия' : '',
                  meta.mark === 'previous' ? 'предыдущая версия' : '',
                  disabled ? ineligibleReason(row) : '',
                ].filter(Boolean).join(' · ');
                return (
                  <Stack key={row.attachment_id} direction="row" alignItems="flex-start" spacing={0.25} sx={{ minWidth: 0 }}>
                    <FormControlLabel
                      disabled={disabled || submitting}
                      control={(
                        <Checkbox
                          size="small"
                          checked={selected.has(row.attachment_id)}
                          onChange={() => toggle(row.attachment_id)}
                        />
                      )}
                      label={<Box component="span" sx={{ fontSize: 13, overflowWrap: 'anywhere', minWidth: 0 }}>{label}</Box>}
                      sx={{ alignItems: 'flex-start', minWidth: 0, mr: 0, flex: 1 }}
                    />
                    {meta.ambiguous ? (
                      <Button
                        size="small"
                        variant="text"
                        aria-label={`Скачать ${row.file_name} ID ${String(row.attachment_id).slice(0, 8)}`}
                        disabled={controlsBusy || Boolean(downloadBusy)}
                        onClick={(event) => handleRowDownload(event, row)}
                        sx={{
                          'textTransform': 'none',
                          'minHeight': { xs: 44, sm: 36 },
                          'flexShrink': 0,
                          '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: 1 },
                        }}
                      >
                        {downloadBusy === `download:${row.attachment_id}` ? 'Проверяю…' : 'Скачать'}
                      </Button>
                    ) : null}
                  </Stack>
                );
              })}
              {nextBefore ? (
                <Button
                  size="small"
                  disabled={listState === 'loading'}
                  onClick={() => void loadPage(nextBefore, false)}
                  sx={{ alignSelf: 'flex-start', textTransform: 'none' }}
                >
                  {listState === 'loading' ? 'Загружаю…' : 'Показать ещё'}
                </Button>
              ) : null}
            </Stack>
          )}
          {listState === 'error' && rows.length ? (
            <Typography role="alert" color="error.main" variant="body2">{listError}</Typography>
          ) : null}
        </DialogContent>
        <DialogActions sx={{ flexWrap: 'wrap', gap: 0.5, minWidth: 0 }}>
          {submitError && open ? (
            <Typography role="alert" sx={{ fontSize: 12.5, color: 'error.main', flexBasis: '100%', overflowWrap: 'anywhere' }}>
              {submitError}
            </Typography>
          ) : null}
          {selectionProblem ? (
            <Typography role="status" sx={{ fontSize: 12.5, color: 'text.secondary', flexBasis: '100%' }}>
              {selectionProblem}
            </Typography>
          ) : null}
          <Button onClick={closeDialog} disabled={submitting} sx={{ textTransform: 'none' }}>Отмена</Button>
          <Button
            variant="contained"
            disabled={submitting || !selected.size || Boolean(selectionProblem)}
            onClick={(event) => submit(event, selectedRows.map((row) => row.attachment_id))}
            sx={{ textTransform: 'none' }}
          >
            {submitting ? 'Прикрепляю…' : 'Прикрепить'}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}

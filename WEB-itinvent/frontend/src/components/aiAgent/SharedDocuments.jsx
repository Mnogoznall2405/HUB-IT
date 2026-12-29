/* global window, document, URL, Blob */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemText from '@mui/material/ListItemText';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import { AssistantButton as Button } from './AssistantControls';

import {
  isLocalHistoryDocument,
  sha256Hex,
  uploadDigestedAssistantDocument,
} from '../../api/assistantDocumentTransfer';
import { historyDocuments } from '../../lib/opencodeHistoryDocuments';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { savedDocumentDigestPrefix } from '../../lib/pinnedSavedDocument';

const SavedDocumentMailDraft = lazy(() => import('./SavedDocumentMailDraft'));

const MAX_CANDIDATES = 32;
const LOAD_ERROR = 'Не удалось загрузить список документов.';
const RETRIEVAL_ERROR = 'Не удалось получить файл с сервера. Повторите попытку.';
const MISMATCH_ERROR = 'Полученный файл не совпал с проверенным описанием. Загрузка отменена.';
const SAVE_ERROR = 'Не удалось сохранить файл. Повторите попытку.';
const UNCERTAIN_ERROR = 'Не удалось подтвердить сохранение. Проверьте «Мои файлы» перед повторной попыткой.';
const DENIED_ERROR = 'Нет прав на сохранение в «Мои файлы».';

const formatSize = (bytes) => {
  const n = Number(bytes);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
  if (n >= 1024) return `${Math.round(n / 1024)} КБ`;
  return `${n} Б`;
};

// Curated transfer failures carry a user-safe Russian text; anything else is a raw
// exception shape and must never reach the dialog.
const curatedMessage = (error) => {
  const code = String(error?.code || '');
  if (code === 'ERR_UPLOAD_UNCERTAIN') return UNCERTAIN_ERROR;
  if (code === 'ERR_UPLOAD_DENIED') return DENIED_ERROR;
  return SAVE_ERROR;
};

/**
 * Shared-dialog document list: the only employee-facing retrieval surface for files
 * the assistant produced on the shared server runtime. Every byte is brokered by the
 * trusted portal controller (`hub-export`, host-only) and is digested here before
 * any download or «Мои файлы» write; neither the frame nor the server response ever
 * picks a path, a shell action or a filename. Reads happen exclusively on explicit
 * user clicks, guarded by the live account session.
 */
export default function SharedDocuments({ attachmentLabel = 'Прикрепить к письму', getController, sessionId, userId, onChoose, disabled = false, uploads = [], onChooseUpload, onChooserOpen, renderTrigger, reuseAssistantCopy = false }) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState('idle');
  const [rows, setRows] = useState([]);
  const [listError, setListError] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [rowError, setRowError] = useState({});
  const [saved, setSaved] = useState({});
  const [uncertain, setUncertain] = useState({});
  const mountedRef = useRef(true);
  const inFlightRef = useRef(new Set());
  const controllersRef = useRef(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const entry of controllersRef.current.values()) entry.controller.abort();
      controllersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const abortInvalidated = () => {
      for (const [key, entry] of controllersRef.current) {
        if (!entry.session.isCurrent()) {
          entry.controller.abort();
          controllersRef.current.delete(key);
        }
      }
      if (mountedRef.current) setBusyKey('');
    };
    window.addEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
    return () => window.removeEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
  }, []);

  // The surface belongs to exactly one authenticated user: a captured session whose
  // key is not the current user's id — or which lost the account race — decides nothing.
  const accountMatches = useCallback((accountSession) => (
    String(userId) === accountSession.userKey && accountSession.isCurrent()
  ), [userId]);

  const openDialog = useCallback((event) => {
    if (event?.nativeEvent?.isTrusted !== true || !event?.currentTarget?.isConnected) return;
    const controller = getController?.();
    if (!controller) return;
    const accountSession = captureBrowserAccountSession();
    if (!accountMatches(accountSession)) return;
    const key = 'list';
    controllersRef.current.get(key)?.controller.abort();
    const abort = new AbortController();
    controllersRef.current.set(key, { controller: abort, session: accountSession });
    // Merely opening the chooser is already a manual interaction: the automatic
    // pickup must never steal the decision the employee is about to make.
    if (onChoose && typeof onChooserOpen === 'function') onChooserOpen();
    setOpen(true);
    setPhase('loading');
    setListError('');
    setRowError({});
    void Promise.resolve(controller.listSharedDocuments(sessionId))
      .then((data) => {
        controllersRef.current.delete(key);
        if (!mountedRef.current || abort.signal.aborted || !accountSession.isCurrent()) return;
        if (!Array.isArray(data)) {
          setPhase('error');
          setListError(LOAD_ERROR);
          return;
        }
        setRows(historyDocuments(data, sessionId).slice(0, MAX_CANDIDATES));
        setPhase('ready');
      })
      .catch(() => {
        controllersRef.current.delete(key);
        if (!mountedRef.current || abort.signal.aborted || !accountSession.isCurrent()) return;
        setPhase('error');
        setListError(LOAD_ERROR);
      });
  }, [getController, sessionId, accountMatches, onChoose, onChooserOpen]);

  // Shared retrieval core: brokered export, exact byte count and digest verification
  // in the trusted document before anything is handed to the browser or «Мои файлы».
  const retrieveVerified = useCallback(async (doc, signal) => {
    const controller = getController?.();
    if (!controller) return null;
    const bytes = await controller.readSharedDocument(doc, signal);
    if (signal.aborted) return null;
    if (!bytes) return { error: RETRIEVAL_ERROR };
    let digest = '';
    try {
      digest = await sha256Hex(bytes);
    } catch {
      return { error: MISMATCH_ERROR };
    }
    if (signal.aborted) return null;
    if (digest !== doc.sha256 || bytes.byteLength !== doc.size) return { error: MISMATCH_ERROR };
    return { bytes };
  }, [getController]);

  const beginAction = useCallback((event, doc, action) => {
    // Actions live in the trusted portal document; a synthetic or detached click never
    // moves a single byte.
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected) return;
    if (!isLocalHistoryDocument(doc) || busyKey || inFlightRef.current.has(doc.key)) return;
    if (action === 'save' && uncertain[doc.key]) return;
    const abort = new AbortController();
    const accountSession = captureBrowserAccountSession();
    if (!accountMatches(accountSession)) {
      inFlightRef.current.delete(doc.key);
      return;
    }
    inFlightRef.current.add(doc.key);
    setBusyKey(doc.key);
    setRowError((current) => ({ ...current, [doc.key]: '' }));

    controllersRef.current.set(doc.key, { controller: abort, session: accountSession });
    const stillCurrent = () => mountedRef.current && !abort.signal.aborted && accountMatches(accountSession);

    void (async () => {
      const outcome = await retrieveVerified(doc, abort.signal).catch(() => null);
      if (!stillCurrent()) return;
      if (!outcome?.bytes) {
        const text = abort.signal.aborted ? '' : (outcome?.error || RETRIEVAL_ERROR);
        setRowError((current) => ({ ...current, [doc.key]: text }));
        return;
      }
      const bytes = outcome.bytes;
      if (action === 'download') {
        const blob = new Blob([bytes], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        try {
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = doc.fileName;
          anchor.rel = 'noopener';
          anchor.click();
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
        }
        return;
      }
      try {
        const data = await uploadDigestedAssistantDocument({
          bytes,
          fileName: doc.fileName,
          sharedDigest: reuseAssistantCopy ? doc.sha256 : undefined,
          retentionDays: 7,
          signal: abort.signal,
          accountSession,
          userId,
        });
        if (!stillCurrent()) return;
        setSaved((current) => ({ ...current, [doc.key]: { fileId: data.id } }));
      } catch (error) {
        const code = String(error?.code || '');
        if (code !== 'ERR_UPLOAD_DENIED' && code !== 'ERR_UPLOAD_ABORTED_BEFORE_SEND') {
          if (mountedRef.current) setUncertain((current) => ({ ...current, [doc.key]: true }));
        }
        if (!stillCurrent()) return;
        setRowError((current) => ({ ...current, [doc.key]: curatedMessage(error) }));
      }
    })().catch(() => {
      if (mountedRef.current) setRowError((current) => ({ ...current, [doc.key]: RETRIEVAL_ERROR }));
    }).finally(() => {
      inFlightRef.current.delete(doc.key);
      controllersRef.current.delete(doc.key);
      if (mountedRef.current) setBusyKey((current) => (current === doc.key ? '' : current));
    });
  }, [busyKey, retrieveVerified, userId, accountMatches, uncertain, reuseAssistantCopy]);

  const closeDialog = useCallback(() => {
    if (busyKey) return;
    setOpen(false);
  }, [busyKey]);

  return (
    <>
      {renderTrigger ? renderTrigger(openDialog) : (
        <Button size="small" onClick={openDialog} disabled={disabled}>{onChoose ? 'Выбрать документ диалога' : 'Документы диалога'}</Button>
      )}
      <Dialog open={open} onClose={closeDialog} maxWidth="sm" fullWidth
        PaperProps={{ sx: { borderRadius: '14px', m: { xs: 1.5, sm: 4 }, width: '100%' } }}>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, pr: 1.5 }}>
          <Box sx={{ flex: 1 }}>Документы диалога</Box>
          <IconButton aria-label="Закрыть" onClick={closeDialog} disabled={Boolean(busyKey)} size="small">
            <CloseRoundedIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent dividers>
          {phase === 'loading' || phase === 'idle' ? (
            <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><CircularProgress size={28} /></Box>
          ) : null}
          {phase === 'error' ? <Alert severity="error">{listError}</Alert> : null}
          {phase === 'ready' && rows.length === 0 && !(onChoose && uploads.length) ? (
            <Typography variant="body2" color="text.secondary">
              В последних 32 событиях диалога нет проверенных документов.
            </Typography>
          ) : null}
          {phase !== 'idle' && onChoose && uploads.length > 0 ? (
            <List dense disablePadding aria-label="Загруженные вами документы">
              {uploads.map((row, order) => (
                <ListItem key={row.key} disableGutters
                  sx={{ display: 'block', py: 0.75, borderBottom: 1, borderColor: 'divider' }}>
                  <ListItemText
                    primary={row.fileName}
                    secondary={`Файл ${order + 1} · ${formatSize(row.size)} · Загружен вами в этом диалоге`}
                    primaryTypographyProps={{ sx: { overflowWrap: 'anywhere' } }}
                  />
                  <Stack direction="row" spacing={1} sx={{ mt: 0.5, flexWrap: 'wrap' }} useFlexGap>
                    <Button size="small" variant="contained" disabled={disabled}
                      sx={{ minHeight: { xs: 44, sm: 36 }, '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 } }}
                      aria-label={`${attachmentLabel}: ${row.fileName} · ${order + 1}`}
                      onClick={(event) => {
                        // Same trusted-click contract as the generated rows: only the exact
                        // immutable approved bytes of this row reach the common upload flow.
                        if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected || !accountMatches(captureBrowserAccountSession())) return;
                        onChooseUpload?.(event, row, order);
                        closeDialog();
                      }}>
                      {attachmentLabel}
                    </Button>
                  </Stack>
                </ListItem>
              ))}
            </List>
          ) : null}
          {phase === 'ready' && rows.length > 0 ? (
          // Generated server documents stay exactly as they were.
            <List dense disablePadding>
              {rows.map((doc) => (
                <ListItem key={doc.key} disableGutters
                  sx={{ display: 'block', py: 0.75, borderBottom: 1, borderColor: 'divider' }}>
                  <ListItemText
                    primary={doc.fileName}
                    secondary={`${formatSize(doc.size)} · контрольная сумма ${savedDocumentDigestPrefix(doc.sha256)}…`}
                    primaryTypographyProps={{ sx: { overflowWrap: 'anywhere' } }}
                  />
                  {rowError[doc.key] ? (
                    <Alert severity="error" sx={{ my: 0.5 }}>{rowError[doc.key]}</Alert>
                  ) : null}
                  {uncertain[doc.key] && !rowError[doc.key] ? (
                    <Alert severity="warning" sx={{ my: 0.5 }}>{UNCERTAIN_ERROR}</Alert>
                  ) : null}
                  <Stack direction="row" spacing={1} sx={{ mt: 0.5, flexWrap: 'wrap' }} useFlexGap>
                    <Button size="small" variant="outlined" disabled={Boolean(busyKey)}
                      onClick={(event) => beginAction(event, doc, 'download')}>
                      {busyKey === doc.key ? 'Проверка…' : 'Скачать'}
                    </Button>
                    {saved[doc.key]?.fileId ? (
                      onChoose ? (
                        <Button size="small" variant="contained" disabled={disabled || Boolean(busyKey)}
                          onClick={(event) => {
                            // Same trusted-click contract as every other byte-moving surface here:
                            // the digest-verified identity of the explicit save is handed to the
                            // picker host, never anything the frame or the list payload supplied.
                            if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected || !accountMatches(captureBrowserAccountSession())) return;
                            onChoose(event, { fileId: saved[doc.key].fileId, sha256: doc.sha256, fileName: doc.fileName, size: doc.size });
                            closeDialog();
                          }}>
                          {attachmentLabel}
                        </Button>
                      ) : (
                        <Suspense fallback={null}>
                          <SavedDocumentMailDraft
                            channel="mail"
                            active
                            fileId={saved[doc.key].fileId}
                            sha256={doc.sha256}
                            fileName={doc.fileName}
                            userId={userId}
                          />
                          <SavedDocumentMailDraft
                            channel="chat"
                            active
                            fileId={saved[doc.key].fileId}
                            sha256={doc.sha256}
                            fileName={doc.fileName}
                            userId={userId}
                          />
                        </Suspense>
                      )
                    ) : (
                      <Button size="small" variant="outlined" disabled={Boolean(busyKey) || Boolean(uncertain[doc.key])}
                        onClick={(event) => beginAction(event, doc, 'save')}>
                        Сохранить в «Мои файлы»
                      </Button>
                    )}
                  </Stack>
                </ListItem>
              ))}
            </List>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button size="small" color="inherit" onClick={closeDialog} disabled={Boolean(busyKey)}>Закрыть</Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

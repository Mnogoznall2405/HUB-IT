/* global window, File */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Button,
  Checkbox,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  List,
  ListItemButton,
  ListItemText,
  Stack,
  Typography,
} from '@mui/material';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ArrowBackRoundedIcon from '@mui/icons-material/ArrowBackRounded';

import { apiClient } from '../../api/http';
import { isLocalHistoryDocument, prepareLocalHistoryFile } from '../../api/assistantDocumentTransfer';
import {
  createOpencodeFrameBridgeController,
  generateOpencodeFrameToken,
} from '../../lib/opencodeFrameBridge';
import { documentCandidates } from '../../lib/opencodeDocumentCandidates';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';

// Matches the backend AI_FILE_CONTEXT_TEXT_LIMIT default: the formatted selection is
// untrusted file context for the model, never a paste into the composer draft.
const FORMATTED_SELECTION_LIMIT = 9000;
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]{26}$/;
const MAX_SESSIONS = 32;
const MAX_EVENTS = 32;
const MAX_TITLE_CHARS = 200;
const VIEW_TIME_LIMIT_MS = 2 * 60 * 1000;

// eslint-disable-next-line no-control-regex -- display titles must be single-line printable text.
const CONTROL_CHARS = /[\u0000-\u001f]/g;

const sessionTitle = (value) => {
  if (typeof value !== 'string') return 'Без названия';
  const title = value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  if (!title) return 'Без названия';
  return title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS)}…` : title;
};

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);

// Only visible plain text may leave the archive: user turns keep their displayed text,
// assistant turns only their final text parts. Tools, reasoning, files and ids never
// enter the preview, so nothing hidden can be selected by accident.
const previewRows = (data) => {
  const rows = [];
  const chronological = [...data].reverse();
  for (const row of chronological) {
    if (row?.type === 'user') {
      const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : null;
      if (metadata && hasOwn(metadata, 'automation')) continue;
      const text = metadata?.displayText ?? row.text;
      if (typeof text !== 'string' || !text.trim()) continue;
      rows.push({ key: `u${rows.length}`, label: 'Вы', text });
    } else if (row?.type === 'assistant') {
      if (row.error || !Array.isArray(row.content)) continue;
      for (const part of row.content) {
        if (part?.type !== 'text' || typeof part.text !== 'string' || !part.text.trim()) continue;
        rows.push({ key: `a${rows.length}`, label: 'Ассистент', text: part.text });
      }
    }
  }
  return rows;
};

const formatSelection = (rows) => rows
  .map((row) => `${row.label}:\n${row.text.split('\n').map((line) => `    ${line}`).join('\n')}`)
  .join('\n\n');

function DesktopHistoryBody({
  evidence, userId, onAttach, onClose, postToHost,
}) {
  const [phase, setPhase] = useState('connecting');
  const [failure, setFailure] = useState('');
  const [sessions, setSessions] = useState([]);
  const [preview, setPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [documentBusy, setDocumentBusy] = useState('');
  const [documentError, setDocumentError] = useState('');
  const [attachBusy, setAttachBusy] = useState(false);
  const bridgeRef = useRef(null);
  const instanceIdRef = useRef('');
  const abortRef = useRef(null);
  const accountRef = useRef(null);
  const attachLockRef = useRef(false);
  const expiresRef = useRef(0);
  if (!accountRef.current) accountRef.current = captureBrowserAccountSession();

  const accountCurrent = useCallback(() => {
    const account = accountRef.current;
    return Boolean(account) && account.userKey === String(userId) && account.isCurrent();
  }, [userId]);

  // A trusted click is never enough on its own: the account must still be the one that
  // opened the archive, the effect must not be torn down and the bounded viewing window
  // (grant expiry capped at two minutes) must still be open — even when a sleeping tab
  // fires its timers late.
  const canAttach = useCallback(() => accountCurrent()
    && !abortRef.current?.signal.aborted
    && Date.now() < expiresRef.current
    && phase === 'list', [accountCurrent, phase]);

  useEffect(() => {
    const abort = new AbortController();
    abortRef.current = abort;
    const account = accountRef.current;
    const token = generateOpencodeFrameToken();
    instanceIdRef.current = token;
    const controller = createOpencodeFrameBridgeController({
      token,
      userBinding: evidence.binding,
      localHistoryOnly: true,
      getFrameWindow: () => null,
      postToHost,
      getAssistantGrant: async () => {
        const { data } = await apiClient.post('/assistant/grant', { binding_id: evidence.bindingId }, { signal: abort.signal });
        if (abort.signal.aborted) throw new Error('aborted');
        if (!account || account.userKey !== String(userId) || !account.isCurrent()) throw new Error('account-changed');
        const expiresAt = data.expiresAt ?? data.expires_at;
        if (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()) {
          throw new Error('grant-expired');
        }
        expiresRef.current = Math.min(Date.parse(expiresAt), Date.now() + VIEW_TIME_LIMIT_MS);
        return {
          grant: data.grant,
          expiresAt,
          profile: data.profile,
          ...(data.employee ? { employee: data.employee } : {}),
        };
      },
      onBridgeStatusChange: (status, detail) => {
        if (abort.signal.aborted) return;
        if (status === 'ready') {
          setPhase('loading-list');
          void Promise.resolve(controller.listLocalHistory()).then((data) => {
            if (abort.signal.aborted || !accountCurrent()) return;
            if (!Array.isArray(data)) {
              setFailure('Не удалось прочитать историю на этом компьютере.');
              setPhase('error');
              return;
            }
            const seen = new Set();
            const rows = [];
            for (const item of data) {
              if (rows.length >= MAX_SESSIONS) break;
              if (typeof item?.id !== 'string' || !SESSION_ID_PATTERN.test(item.id) || seen.has(item.id)) continue;
              seen.add(item.id);
              rows.push({ id: item.id, title: sessionTitle(item.title) });
            }
            setSessions(rows);
            setPhase('list');
          });
          return;
        }
        if (status === 'unavailable') {
          // Terminal: nothing archived may stay visible or actionable, and every late
          // response dies with the aborted controller.
          abort.abort();
          setSessions([]);
          setPreview(null);
          setSelected(new Set());
          setDocumentBusy('');
          setAttachBusy(false);
          attachLockRef.current = false;
          setFailure(detail === 'assistant-grant-expired'
            ? 'Время просмотра истории истекло. Откройте историю снова.'
            : detail === 'assistant-grant-failed'
              ? 'Не удалось подтвердить доступ к локальной истории. Войдите заново или повторите позже.'
              : detail === 'relay-session-conflict'
                ? 'В другом окне открыт другой сеанс. Закройте его и повторите попытку.'
                : 'Локальный ассистент на этом компьютере недоступен. Обновите HUB Desktop и повторите попытку.');
          setPhase('error');
        }
      },
    });
    bridgeRef.current = controller;

    // Losing the account or the session storage invalidates the archive immediately —
    // even mid-flight: nothing pending may complete into the composer afterwards.
    const invalidate = () => {
      if (accountCurrent()) return;
      abort.abort();
      controller.dispose();
      onClose();
    };
    window.addEventListener(BROWSER_ACCOUNT_EVENT, invalidate);
    window.addEventListener('storage', invalidate);

    const webview = window.chrome?.webview;
    const hostListener = (event) => controller.handleHostMessage(event?.data);
    let subscribed = false;
    if (typeof webview?.addEventListener === 'function') {
      // The listener is registered before start so no host answer can be missed.
      webview.addEventListener('message', hostListener);
      subscribed = true;
    }
    if (accountCurrent()) controller.start();
    else invalidate();

    return () => {
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, invalidate);
      window.removeEventListener('storage', invalidate);
      abort.abort();
      if (subscribed) webview.removeEventListener('message', hostListener);
      controller.dispose();
      if (bridgeRef.current === controller) bridgeRef.current = null;
    };
  }, [evidence, postToHost, userId, accountCurrent, onClose]);

  const openSession = useCallback((sessionId) => {
    const controller = bridgeRef.current;
    if (!controller || previewLoading) return;
    const signal = abortRef.current?.signal;
    setPreviewLoading(true);
    setDocumentError('');
    void Promise.resolve(controller.readLocalHistory(sessionId)).then((data) => {
      setPreviewLoading(false);
      if (signal?.aborted || !accountCurrent() || bridgeRef.current !== controller) return;
      if (!Array.isArray(data)) {
        setDocumentError('');
        setFailure('Не удалось прочитать этот диалог.');
        setPhase('error');
        return;
      }
      const bounded = data.filter((row) => row && typeof row === 'object').slice(0, MAX_EVENTS);
      setSelected(new Set());
      setPreview({
        sessionId,
        rows: previewRows(bounded),
        documents: documentCandidates(bounded, sessionId),
      });
    });
  }, [previewLoading, accountCurrent]);

  const toggleRow = useCallback((key) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const selectedRows = useMemo(
    () => (preview ? preview.rows.filter((row) => selected.has(row.key)) : []),
    [preview, selected],
  );
  const formatted = useMemo(() => formatSelection(selectedRows), [selectedRows]);
  const oversized = formatted.length > FORMATTED_SELECTION_LIMIT;

  const finishAttach = useCallback((file, signal) => {
    if (!canAttach()) return;
    attachLockRef.current = true;
    setAttachBusy(true);
    void Promise.resolve(onAttach(file)).then((accepted) => {
      attachLockRef.current = false;
      setAttachBusy(false);
      if (signal?.aborted || !accountCurrent()) return;
      // A refused file (the conversation changed underneath) keeps the preview exactly
      // as it was so nothing the employee selected is silently discarded.
      if (accepted === false) return;
      onClose();
    }).catch(() => {
      attachLockRef.current = false;
      setAttachBusy(false);
    });
  }, [canAttach, onAttach, accountCurrent, onClose]);

  const attachText = useCallback((event) => {
    if (!event.nativeEvent.isTrusted || !selectedRows.length || oversized || documentBusy
      || attachLockRef.current || !canAttach()) return;
    const file = new File([formatted], 'История HUB.md', { type: 'text/markdown' });
    finishAttach(file, abortRef.current?.signal);
  }, [selectedRows, oversized, documentBusy, canAttach, formatted, finishAttach]);

  const attachDocument = useCallback((event, candidate) => {
    if (!event.nativeEvent.isTrusted || documentBusy || attachLockRef.current || !canAttach()) return;
    const bridge = bridgeRef.current;
    if (!bridge) return;
    setDocumentBusy(candidate.key);
    setDocumentError('');
    void prepareLocalHistoryFile({
      document: candidate,
      instanceId: instanceIdRef.current,
      accountSession: accountRef.current,
      userId,
      signal: abortRef.current?.signal,
    }).then((file) => {
      setDocumentBusy('');
      if (abortRef.current?.signal.aborted || !accountCurrent() || bridgeRef.current !== bridge) return;
      finishAttach(file, abortRef.current?.signal);
    }).catch((error) => {
      setDocumentBusy('');
      if (abortRef.current?.signal.aborted) return;
      // Only the bounded transfer errors carry presentable copy; anything unexpected
      // collapses to the same fixed message instead of leaking raw exception text.
      setDocumentError(error?.code ? error.message : 'Не удалось подготовить документ.');
    });
  }, [documentBusy, canAttach, accountCurrent, userId, finishAttach]);

  const busy = Boolean(documentBusy) || attachBusy;

  let content;
  if (phase === 'connecting' || phase === 'loading-list') {
    content = (
      <Stack alignItems="center" spacing={1.5} sx={{ py: 5 }}>
        <CircularProgress size={28} aria-label="Загрузка" />
        <Typography color="text.secondary">Читаем историю на этом компьютере…</Typography>
      </Stack>
    );
  } else if (phase === 'error') {
    content = (
      <Stack spacing={1.5} sx={{ py: 3 }}>
        <Typography role="alert">{failure}</Typography>
      </Stack>
    );
  } else if (!preview) {
    content = sessions.length ? (
      <>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          {`Выберите диалог, чтобы просмотреть сообщения. Показаны до ${MAX_SESSIONS} последних диалогов. Ничто не отправляется автоматически.`}
        </Typography>
        <List disablePadding sx={{ maxHeight: 420, overflowY: 'auto' }}>
          {sessions.map((session) => (
            <ListItemButton key={session.id} onClick={() => openSession(session.id)} disabled={previewLoading}>
              <ListItemText primary={session.title} primaryTypographyProps={{ sx: { overflowWrap: 'anywhere' } }} />
            </ListItemButton>
          ))}
        </List>
      </>
    ) : (
      <Typography color="text.secondary" sx={{ py: 3 }}>На этом компьютере пока нет локальной истории.</Typography>
    );
  } else {
    content = (
      <Stack spacing={1.5}>
        <Box>
          <Button
            startIcon={<ArrowBackRoundedIcon />}
            disabled={busy}
            onClick={() => { setPreview(null); setSelected(new Set()); setDocumentError(''); }}
          >
            Назад к списку
          </Button>
        </Box>
        <Typography variant="body2" color="text.secondary">
          {`Выберите сообщения. Показаны последние ${MAX_EVENTS} события диалога. В чат попадёт только выбранный текст после отправки вложения.`}
        </Typography>
        {preview.rows.length ? (
          <List disablePadding sx={{ maxHeight: 380, overflowY: 'auto' }}>
            {preview.rows.map((row) => (
              <Box key={row.key} component="label" sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.5, py: 0.5, cursor: 'pointer' }}>
                <Checkbox
                  checked={selected.has(row.key)}
                  onChange={() => toggleRow(row.key)}
                  disabled={busy}
                  sx={{ mt: -0.5 }}
                  inputProps={{ 'aria-label': `${row.label}: ${row.text.slice(0, 80)}` }}
                />
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="caption" color="text.secondary">{row.label}</Typography>
                  <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.text}</Typography>
                </Box>
              </Box>
            ))}
          </List>
        ) : (
          <Typography color="text.secondary">В этом диалоге нет сообщений, которые можно показать.</Typography>
        )}
        {preview.documents.length ? (
          <Stack spacing={1}>
            <Typography variant="body2" color="text.secondary">
              Документы из этого диалога. Сохранится копия на компьютере. В чат файл попадёт только после отправки.
            </Typography>
            {preview.documents.map((candidate) => (
              <Stack key={candidate.key} direction="row" spacing={1} alignItems="center" sx={{ flexWrap: 'wrap' }}>
                <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{candidate.fileName}</Typography>
                <Typography variant="caption" color="text.secondary">sha256 {candidate.sha256.slice(0, 8)}…</Typography>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={busy}
                  onClick={(event) => attachDocument(event, candidate)}
                >
                  {documentBusy === candidate.key ? 'Сохраняем копию…' : 'Сохранить копию и прикрепить'}
                </Button>
              </Stack>
            ))}
          </Stack>
        ) : null}
        {documentError ? <Typography role="alert" color="error" variant="body2">{documentError}</Typography> : null}
      </Stack>
    );
  }

  return (
    <>
      <DialogContent dividers sx={{ minHeight: 220 }}>{content}</DialogContent>
      {preview && phase !== 'error' ? (
        <DialogActions>
          {oversized ? (
            <Typography variant="caption" color="error" sx={{ mr: 'auto' }}>
              Выбрано слишком много текста: вложение не может превышать {FORMATTED_SELECTION_LIMIT} символов.
            </Typography>
          ) : null}
          <Button onClick={onClose}>Отмена</Button>
          <Button variant="contained" disabled={!selectedRows.length || oversized || busy} onClick={attachText}>
            Прикрепить к сообщению
          </Button>
        </DialogActions>
      ) : (
        <DialogActions>
          <Button onClick={onClose}>Отмена</Button>
        </DialogActions>
      )}
    </>
  );
}

/**
 * In-thread migration of the private local assistant history. The dialog is the only
 * reader: nothing is uploaded, pasted into the composer or sent anywhere until the
 * employee attaches a selection and confirms the ordinary file send. The binding
 * check is placed inside the dialog through a render prop so a lost account/session
 * never shows a stale preview.
 */
export default function DesktopHistoryDialog({
  userId, onAttach, onClose, postToHost, renderBinding,
}) {
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="md" aria-labelledby="desktop-history-dialog-title">
      <DialogTitle id="desktop-history-dialog-title" sx={{ display: 'flex', alignItems: 'center', pr: 1 }}>
        <Box sx={{ flex: 1 }}>История на этом компьютере</Box>
        <IconButton aria-label="Закрыть" onClick={onClose} size="small">
          <CloseRoundedIcon />
        </IconButton>
      </DialogTitle>
      {renderBinding((evidence) => (
        <DesktopHistoryBody
          key={evidence.bindingId}
          evidence={evidence}
          userId={userId}
          onAttach={onAttach}
          onClose={onClose}
          postToHost={postToHost}
        />
      ))}
    </Dialog>
  );
}

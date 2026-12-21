import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { AssistantButton as Button, AssistantPanel } from './AssistantControls';

import {
  ERR_COPY_UNAVAILABLE,
  ERR_DOCUMENT_MISMATCH,
  ERR_UPLOAD_ABORTED_BEFORE_SEND,
  ERR_UPLOAD_DENIED,
  ERR_UPLOAD_UNCERTAIN,
  uploadVerifiedAssistantDocument,
  validateSavedDocumentReceipt,
} from '../../api/assistantDocumentTransfer';
import { formatMyFilesRetentionLabel, myFilesRetentionOptions } from '../../api/myFilesRetention';
import { shareDocument } from '../../api/assistantDocumentHistory';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { savedDocumentDigestPrefix } from '../../lib/pinnedSavedDocument';
const SavedDocumentMailDraft = lazy(() => import('./SavedDocumentMailDraft'));
const SavedDocumentPdf = lazy(() => import('./SavedDocumentPdf'));

const MAX_ROWS = 8;
// Terminal identities are ledgered so an evicted completed/locked row can never be
// resurrected blank (and re-uploaded) by a repeated host receipt.
const MAX_COMPLETED_KEYS = 32;
const DEFAULT_RETENTION_DAYS = 7;

const receiptKey = (receipt) => [receipt.sessionId, receipt.messageId, receipt.toolId, receipt.sha256].join('|');

const formatSize = (bytes) => {
  const n = Number(bytes);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
  if (n >= 1024) return `${Math.round(n / 1024)} КБ`;
  return `${n} Б`;
};

const STATUS_TEXT = {
  pending: 'Выберите сохранённую копию документа на этом компьютере, затем подтвердите сохранение.',
  changed: 'Выбранный файл не совпадает с сохранённой копией. Выберите файл заново.',
  queued: 'Файл принят и поставлен в очередь на проверку. Он появится в «Мои файлы» после проверки.',
  ready: 'Копия проверена и сохранена в «Мои файлы».',
  failed: 'Не удалось подтвердить сохранение. Проверьте «Мои файлы», прежде чем повторять.',
  stale: 'Документ изменился. Откройте актуальную версию в «Моих файлах».',
};

/**
 * Portal consumer of the trusted host `opencode.documentSaved` receipt. Renders one
 * compact row per receipt. A trusted click reads the saved copy from Desktop;
 * older hosts use a native file chooser. Nothing
 * is sent on receipt, on file selection or on a synthetic click.
 *
 * Mounted keyed by the frame session token, so an account/session reload fully resets
 * it; unmounting aborts every in-flight upload.
 */
export default function SavedDocumentTransfer({ instanceId, userId, readDocumentMail, activeSessionId, onDocumentsChange }) {
  const [rows, setRows] = useState([]);
  const [collapsed, setCollapsed] = useState(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(new Set());
  // key -> { controller, session }: the session captured at click time travels with
  // its controller, so a no-op account event (same account, same generation) never
  // aborts a healthy upload — only a genuinely invalidated session does.
  const controllersRef = useRef(new Map());
  const completedKeysRef = useRef([]);

  const rememberTerminalKey = useCallback((key) => {
    const ledger = completedKeysRef.current;
    if (ledger.includes(key)) return;
    ledger.push(key);
    if (ledger.length > MAX_COMPLETED_KEYS) ledger.splice(0, ledger.length - MAX_COMPLETED_KEYS);
  }, []);

  const patchRow = useCallback((key, patch) => {
    if (!mountedRef.current) return;
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }, []);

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
    if (typeof onDocumentsChange !== 'function') return undefined;
    const documents = rows
      .filter((row) => row.result?.fileId && row.result?.sha256 && row.status !== 'stale' && row.status !== 'failed' && row.status !== 'changed')
      .map((row) => ({
        fileId: row.result.fileId,
        sha256: row.result.sha256,
        fileName: row.receipt.fileName,
        size: row.receipt.size,
        sessionId: row.receipt.sessionId,
        instanceId,
      }));
    onDocumentsChange(documents);
    // Unmounting (frame reload, account switch) must never leave stale identities behind.
    return () => onDocumentsChange([]);
  }, [rows, instanceId, onDocumentsChange]);

  useEffect(() => {
    const abortInvalidated = () => {
      controllersRef.current.forEach(({ controller, session }) => {
        if (!session.isCurrent()) controller.abort();
      });
    };
    window.addEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
    return () => window.removeEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
  }, []);

  useEffect(() => {
    const webview = window.chrome?.webview;
    if (typeof webview?.addEventListener !== 'function') return undefined;
    const listener = (event) => {
      const receipt = validateSavedDocumentReceipt(event?.data, instanceId);
      if (!receipt) return;
      const key = receiptKey(receipt);
      if (completedKeysRef.current.includes(key)) return;
      if (activeSessionId === undefined || receipt.sessionId === activeSessionId) setCollapsed(false);
      setRows((current) => {
        // Identical repeats preserve per-receipt completion/busy state and never
        // re-trigger anything: the receipt row identity is stable by construction.
        if (current.some((row) => row.key === key)) return current;
        const row = {
          key,
          receipt,
          manual: !receipt.receiptId,
          status: 'pending',
          busy: false,
          locked: false,
          detail: '',
          file: null,
          pickerVersion: 0,
          result: null,
          retentionDays: DEFAULT_RETENTION_DAYS,
        };
        if (current.length < MAX_ROWS) return [row, ...current];
        // Overflow: an in-flight row must never be evicted only for the same receipt to
        // come back blank later. Evict the oldest non-busy row; when every row is
        // protected, discard the incoming receipt instead.
        let evictIndex = -1;
        for (let index = current.length - 1; index >= 0; index -= 1) {
          if (!current[index].busy && !current[index].sharing) { evictIndex = index; break; }
        }
        if (evictIndex === -1) return current;
        return [row, ...current.filter((_, index) => index !== evictIndex)];
      });
    };
    webview.addEventListener('message', listener);
    return () => webview.removeEventListener('message', listener);
  }, [instanceId, activeSessionId]);

  const handleFilePicked = useCallback((key, event) => {
    const file = event.target.files?.[0] || null;
    if (!file) return;
    setRows((current) => current.map((row) => (row.key === key && !row.busy && !row.locked && !row.result
      ? { ...row, file, detail: '', status: 'pending' }
      : row)));
  }, []);

  const handleRetentionChange = useCallback((key, event) => {
    const days = Number(event.target.value);
    setRows((current) => current.map((row) => (row.key === key ? { ...row, retentionDays: days } : row)));
  }, []);

  const handleSaveClick = useCallback((event, row) => {
    // The button lives in the trusted portal document; a synthetic click must never send.
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected) return;
    if ((row.manual && !row.file) || row.busy || row.locked || row.result) return;
    // Synchronous re-entrancy guard: a double click in the same tick must not start
    // two uploads.
    if (inFlightRef.current.has(row.key)) return;
    inFlightRef.current.add(row.key);

    const controller = new AbortController();
    const accountSession = captureBrowserAccountSession();
    controllersRef.current.set(row.key, { controller, session: accountSession });
    patchRow(row.key, { busy: true, detail: '' });

    void uploadVerifiedAssistantDocument({
      file: row.file,
      receipt: row.receipt,
      retentionDays: row.retentionDays,
      signal: controller.signal,
      accountSession,
      userId,
    }).then((data) => {
      rememberTerminalKey(row.key);
      patchRow(row.key, {
        busy: false,
        status: data.status === 'ready' ? 'ready' : 'queued',
        detail: '',
        // The exact bytes are server-side now: release the picked File and keep only
        // the nonempty returned identity plus the verified hash for follow-up workflows.
        file: null,
        result: { fileId: data.id, sha256: row.receipt.sha256 },
      });
    }).catch((error) => {
      if (!mountedRef.current) return;
      if (error?.code === ERR_UPLOAD_ABORTED_BEFORE_SEND || error?.code === 'ERR_UPLOAD_CANCELLED') {
        patchRow(row.key, { busy: false, status: 'pending', detail: 'Загрузка отменена.' });
      } else if (error?.code === ERR_DOCUMENT_MISMATCH || error?.code === ERR_COPY_UNAVAILABLE) {
        // Remount only this picker: clearing row.file alone leaves the native selection
        // intact and the browser may not fire change when the same path is picked again.
        patchRow(row.key, {
          busy: false, manual: true, file: null, pickerVersion: row.pickerVersion + 1,
          status: 'changed', detail: error.message,
        });
      } else if (error?.code === ERR_UPLOAD_DENIED) {
        rememberTerminalKey(row.key);
        patchRow(row.key, { busy: false, status: 'failed', locked: true, detail: error.message });
      } else if (error?.code === ERR_UPLOAD_UNCERTAIN || error?.code === 'ERR_CANCELED' || error?.name === 'AbortError') {
        // A cancellation can only reach a still-mounted row when it happened mid-flight
        // (pre-send aborts carry their own marker), so the outcome is unknown either way.
        rememberTerminalKey(row.key);
        patchRow(row.key, {
          busy: false,
          status: 'failed',
          locked: true,
          detail: typeof error?.message === 'string' && error.message && error.code === ERR_UPLOAD_UNCERTAIN
            ? error.message
            : STATUS_TEXT.failed,
        });
      } else {
        // Everything else (receipt/retention/account validation, pre-send abort) fails
        // before a single byte reaches the wire: the row stays correctable.
        patchRow(row.key, {
          busy: false,
          status: 'failed',
          detail: typeof error?.message === 'string' ? error.message : '',
        });
      }
    }).finally(() => {
      inFlightRef.current.delete(row.key);
      controllersRef.current.delete(row.key);
    });
  }, [patchRow, rememberTerminalKey, userId]);

  const handleShareClick = useCallback((event, row) => {
    // Explicit employee publishing into the shared assistant conversation: only a
    // trusted click on the live button of an active, verified, non-stale row.
    if (!event.nativeEvent.isTrusted || !event.currentTarget.isConnected) return;
    if (!row.result?.fileId || row.busy || row.sharing || row.shared || row.locked || row.status === 'stale') return;
    const key = `share:${row.key}`;
    if (inFlightRef.current.has(key)) return;
    const accountSession = captureBrowserAccountSession();
    if (!accountSession.isCurrent() || accountSession.userKey !== String(userId)) return;
    inFlightRef.current.add(key);
    const controller = new AbortController();
    controllersRef.current.set(key, { controller, session: accountSession });
    patchRow(row.key, { sharing: true, shareError: '' });
    const stillMine = () => mountedRef.current && accountSession.isCurrent() && accountSession.userKey === String(userId);
    void shareDocument({ fileId: row.result.fileId, sha256: row.result.sha256 }, controller.signal)
      .then((data) => {
        if (!stillMine()) return;
        if (!data?.message_id || !data?.conversation_id) {
          patchRow(row.key, { sharing: false, shareError: 'Ответ не получен. Проверьте чат перед повтором.' });
          return;
        }
        patchRow(row.key, { sharing: false, shared: true, shareError: '' });
      })
      .catch((error) => {
        if (!stillMine()) return;
        if (error?.name === 'AbortError' || error?.code === 'ERR_CANCELED') {
          patchRow(row.key, { sharing: false });
          return;
        }
        patchRow(row.key, {
          sharing: false,
          shareError: error?.response?.status === 409
            ? 'Файл ещё не готов или изменён. Проверьте его в «Моих файлах» и повторите.'
            : 'Не удалось добавить документ в общий чат. Попробуйте ещё раз.',
        });
      })
      .finally(() => {
        inFlightRef.current.delete(key);
        controllersRef.current.delete(key);
      });
  }, [patchRow, userId]);

  if (!rows.length) return null;

  // A conversation switch changes visibility, not the frame's bounded receipt ledger.
  const visible = (row) => activeSessionId === undefined || row.receipt.sessionId === activeSessionId;
  const count = rows.filter(visible).length;

  return (
    <AssistantPanel component="section" aria-label="Сохранённые документы ассистента" elevation={0}
      hidden={!count} sx={{ display: count ? undefined : 'none' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <Typography variant="subtitle2">Сохранённые документы</Typography>
        <Button aria-expanded={!collapsed} disabled={!count} onClick={() => setCollapsed((value) => !value)}>
          {collapsed ? `Показать (${count})` : 'Свернуть'}
        </Button>
      </Box>
      <Box hidden={collapsed}>
      {rows.map((row) => {
        const active = visible(row);
        const fingerprint = `SHA-256: ${savedDocumentDigestPrefix(row.receipt.sha256)}…`;
        const documentLabel = `${row.receipt.fileName}, ${fingerprint}`;
        const inactive = !active || row.busy || row.locked || Boolean(row.result);
        const markVerified = () => patchRow(row.key, { status: 'ready' });
        const markStale = () => patchRow(row.key, { status: 'stale' });
        const canSave = (!row.manual || Boolean(row.file)) && !inactive;
        const pendingText = row.manual && !row.file ? STATUS_TEXT.pending : 'Перед загрузкой проверим содержимое сохранённой копии.';
        return (
          <Box key={row.key} role="group" aria-hidden={!active} aria-label={active ? documentLabel : undefined}
            data-testid={`saved-document-row-${row.key}`}
            sx={{ display: active ? 'flex' : 'none', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 1, py: 0.5 }}>
            <Typography component="span" variant="body2" sx={{ flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere' }}>
              {`${row.receipt.fileName} (${formatSize(row.receipt.size)})`}
              <Typography component="span" variant="caption" color="text.secondary" sx={{ display: 'block', fontFamily: 'monospace' }}>
                {fingerprint}
              </Typography>
            </Typography>
            {row.manual && !row.result ? (
              <Box component="label" data-testid={`saved-document-picker-${row.key}`}
                sx={{ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, maxWidth: 260 }}>
                <Typography component="span" variant="caption" color="text.secondary">
                  Выберите сохранённый файл
                </Typography>
                <input
                  key={row.pickerVersion}
                  type="file"
                  aria-label={active ? `Выберите сохранённый файл: ${documentLabel}` : undefined}
                  data-testid={`saved-document-input-${row.key}`}
                  onChange={inactive ? undefined : (event) => handleFilePicked(row.key, event)}
                  disabled={inactive}
                  style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                />
              </Box>
            ) : null}
            {row.file && !row.result ? (
              <Typography component="span" variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                {row.file.name}
              </Typography>
            ) : null}
            {active && !row.result && <TextField
              select
              size="small"
              label="Срок хранения"
              value={row.retentionDays}
              onChange={(event) => handleRetentionChange(row.key, event)}
              disabled={inactive}
              sx={{ minWidth: 130 }}
            >
              {myFilesRetentionOptions.map((days) => (
                <MenuItem key={days} value={days}>{formatMyFilesRetentionLabel(days)}</MenuItem>
              ))}
            </TextField>}
            {active && !row.result && <Button
              variant="contained"
              size="small"
              aria-label={`Сохранить в Мои файлы: ${documentLabel}`}
              disabled={!canSave}
              onClick={(event) => handleSaveClick(event, row)}
              sx={{ textTransform: 'none' }}
            >
              {row.busy ? <CircularProgress size={16} color="inherit" /> : null}
              Сохранить в Мои файлы
            </Button>}
            {active && row.busy ? (
              <Button type="button" size="small" aria-label={`Отменить загрузку ${documentLabel}`}
                onClick={(event) => event.currentTarget.isConnected && controllersRef.current.get(row.key)?.controller.abort()}>
                Отменить загрузку
              </Button>
            ) : null}
            {row.result?.fileId ? (
              <Suspense fallback={<span role="status">Загружаю действия…</span>}>
                {active && row.status !== 'stale' && /\.(docx|xlsx|pptx)$/i.test(row.receipt.fileName) ? (
                  <SavedDocumentPdf fileId={row.result.fileId} fileName={row.receipt.fileName} sha256={row.result.sha256} userId={userId} onVerified={markVerified} onStale={markStale} />
                ) : null}
                <SavedDocumentMailDraft
                  channel="mail"
                  active={active}
                  readSuggestion={readDocumentMail && (() => readDocumentMail(row.receipt))}
                  onVerified={markVerified}
                  fileId={row.result.fileId}
                  sha256={row.result.sha256}
                  fileName={row.receipt.fileName}
                  userId={userId}
                />
                <SavedDocumentMailDraft
                  channel="chat"
                  active={active}
                  onVerified={markVerified}
                  fileId={row.result.fileId}
                  sha256={row.result.sha256}
                  fileName={row.receipt.fileName}
                  userId={userId}
                />
              </Suspense>
            ) : null}
            {active && row.result?.fileId && row.status !== 'stale' && !row.shared ? (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }}>
                <Button
                  size="small"
                  variant="outlined"
                  aria-label={`Добавить в общий чат: ${documentLabel}`}
                  disabled={Boolean(row.sharing) || row.busy}
                  onClick={(event) => handleShareClick(event, row)}
                  sx={{ textTransform: 'none', alignSelf: 'flex-start' }}
                >
                  {row.sharing ? <CircularProgress size={16} color="inherit" /> : null}
                  Добавить в общий чат
                </Button>
                <Typography component="span" variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                  В чате останется отдельная копия, даже когда срок хранения в «Моих файлах» истечёт.
                </Typography>
                {row.shareError ? (
                  <Typography component="span" variant="caption" role="alert" color="error.main" sx={{ overflowWrap: 'anywhere' }}>
                    {row.shareError}
                  </Typography>
                ) : null}
              </Box>
            ) : null}
            {row.shared ? (
              <Typography component="div" variant="caption" role="status" color="text.secondary" sx={{ flexBasis: '100%' }}>
                Документ добавлен в общий чат.
              </Typography>
            ) : null}
            <Typography component="div" variant="caption" role="status"
              color={row.status === 'failed' || row.status === 'changed' || row.status === 'stale' ? 'error.main' : 'text.secondary'}
              sx={{ flexBasis: '100%' }}>
              {row.busy ? 'Сохраняем документ…' : row.detail || (row.status === 'pending' ? pendingText : STATUS_TEXT[row.status])}
            </Typography>
          </Box>
        );
      })}
      </Box>
    </AssistantPanel>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import CircularProgress from '@mui/material/CircularProgress';
import FormControlLabel from '@mui/material/FormControlLabel';
import Typography from '@mui/material/Typography';
import { AssistantButton as Button } from './AssistantControls';

import chatAiActionsAPI from '../../api/chatAiActions';
import {
  ERR_UPLOAD_ABORTED_BEFORE_SEND,
  ERR_UPLOAD_DENIED,
  ERR_UPLOAD_UNCERTAIN,
  prepareLocalHistoryFile,
  sha256Hex,
  uploadDigestedAssistantDocument,
  validateAttachableDocumentFile,
} from '../../api/assistantDocumentTransfer';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { generatedMailDocuments, MAIL_MATCH_PENDING } from '../../lib/opencodeMailUploads';
import FullReports from './FullReports';
import SharedDocuments from './SharedDocuments';

const ATTACH_RETENTION_DAYS = 7;
const CONFLICT_TEXT = 'Файл ещё не готов, изменён или недоступен. Проверьте его в «Моих файлах» и повторите.';
const DENIED_TEXT = 'Действие недоступно. Проверьте свои права и обновите страницу.';
const UNCERTAIN_TEXT = 'Не удалось подтвердить прикрепление. Проверьте чат ассистента и «Мои файлы» перед повторной попыткой.';
const ATTACH_INVALID_TEXT = 'Не удалось подтвердить прикрепление. Проверьте чат ассистента — возможно, документ уже прикреплён.';
const BUNDLE_MAX_FILES = 5;
const BUNDLE_MAX_BYTES = 8 * 1024 * 1024;
const TYPE_ERROR_TEXT = 'Выберите файл docx, xlsx, pptx, pdf, txt, csv, tsv, png, jpg, jpeg, webp или gif размером до 8 МБ.';

const formatSize = (bytes) => {
  const n = Number(bytes);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
  if (n >= 1024) return `${Math.round(n / 1024)} КБ`;
  return `${n} Б`;
};

// Strict success shape: anything else means the attach outcome is unknown and the
// employee must look at the chat instead of retrying blindly.
const parseAttachReply = (data) => {
  const valid = data && typeof data.id === 'string' && data.id.length > 0
    && data.status === 'pending'
    && typeof data.conversation_id === 'string' && data.conversation_id.length > 0
    && typeof data.message_id === 'string' && data.message_id.length > 0;
  return valid ? { id: data.id } : null;
};

/**
 * In addition to exact-turn composer uploads, the employee can explicitly
 * attach an already saved «Мои файлы» document directly, or pick a local file that
 * is first uploaded as an exact digested snapshot (7-day retention) and only then
 * attached. Nothing here confirms or sends the mail: the new card still requires
 * the explicit portal confirmation. No request fires on file selection or on a
 * synthetic click.
 */
export default function DesktopMailAttachment({ actionId, bindingId, opencodeSessionId, userId, documents = [], getSharedController, getReportController, localInstanceId, requiredCount, uploadView = null, onAttached }) {
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [detail, setDetail] = useState('');
  const [pickedFiles, setPickedFiles] = useState([]);
  const [pickerVersion, setPickerVersion] = useState(0);
  // The verified identity of an already uploaded file survives a 409 so an explicit
  // retry never re-uploads the bytes.
  const [uploaded, setUploaded] = useState(null);
  // The verified identities of one uploaded bundle survive a definite 409 as a whole:
  // an explicit retry re-attaches exactly the same primary+extras, never re-uploads.
  const [uploadedBundle, setUploadedBundle] = useState(null);
  const [reportDocs, setReportDocs] = useState(null);
  const [reportSelected, setReportSelected] = useState(() => new Set());
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const controllerRef = useRef(null);
  // Once the employee starts any manual path the automatic pickup never writes:
  // the human choice always wins over the in-flight automation.
  const manualStartedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.controller.abort();
    };
  }, []);

  useEffect(() => {
    const abortInvalidated = () => {
      const active = controllerRef.current;
      if (active && !active.session.isCurrent()) active.controller.abort();
    };
    window.addEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
    return () => window.removeEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
  }, []);

  const patch = useCallback((state) => {
    if (mountedRef.current) {
      if ('busy' in state) setBusy(state.busy);
      if ('locked' in state) setLocked(state.locked);
      if ('detail' in state) setDetail(state.detail);
      if ('uploaded' in state) setUploaded(state.uploaded);
    }
  }, []);

  const attachIdentity = useCallback(async ({ fileId, sha256, extras = [], signal }) => {
    const data = await chatAiActionsAPI.attachDesktopMailDocument(actionId, {
      file_id: fileId,
      sha256,
      binding_id: bindingId,
      opencode_session_id: opencodeSessionId,
      ...(extras.length ? { additional_documents: extras.map((extra) => ({ file_id: extra.fileId, sha256: extra.sha256 })) } : {}),
    }, signal);
    const reply = parseAttachReply(data);
    if (!reply) {
      const error = new Error(ATTACH_INVALID_TEXT);
      error.code = 'ERR_ATTACH_UNCERTAIN';
      throw error;
    }
    return reply;
  }, [actionId, bindingId, opencodeSessionId]);

  const finish = useCallback((reply) => {
    patch({ busy: false, locked: true, detail: 'Документ прикреплён. Проверьте новую карточку.' });
    if (typeof onAttached === 'function') onAttached(reply.id);
  }, [onAttached, patch]);

  const fail = useCallback((error) => {
    if (!mountedRef.current) return;
    if (error?.code === ERR_UPLOAD_ABORTED_BEFORE_SEND || error?.code === 'ERR_UPLOAD_CANCELLED') {
      // The upload contract proves nothing was sent for these two markers only.
      patch({ busy: false, detail: 'Действие отменено.' });
      return;
    }
    if (error?.code === 'ERR_CANCELED' || error?.name === 'AbortError') {
      patch({ busy: false, locked: true, detail: UNCERTAIN_TEXT });
      return;
    }
    if (error?.code === 'ERR_BUNDLE_VERIFY' || error?.code === 'ERR_BUNDLE_INVALID') {
      // Definite failure proven before any write: the employee corrects the choice.
      patch({ busy: false, detail: typeof error?.message === 'string' && error.message ? error.message : 'Проверьте выбранные файлы.' });
      return;
    }
    if (error?.response?.status === 409) {
      // Definite server conflict: the upload (when there was one) is not repeated —
      // the verified identity stays for an explicit retry.
      patch({ busy: false, detail: CONFLICT_TEXT });
      return;
    }
    if (error?.response?.status === 403 || error?.code === ERR_UPLOAD_DENIED) {
      patch({ busy: false, locked: true, detail: DENIED_TEXT });
      return;
    }
    if (error?.code === ERR_UPLOAD_UNCERTAIN || error?.code === 'ERR_ATTACH_UNCERTAIN') {
      patch({ busy: false, locked: true, detail: typeof error?.message === 'string' && error.message ? error.message : UNCERTAIN_TEXT });
      return;
    }
    // Everything else reaches here only when the outcome cannot be proven clean.
    patch({ busy: false, locked: true, detail: UNCERTAIN_TEXT });
  }, [patch]);

  // The in-flight automatic scan itself: opening the chooser or touching the local
  // picker cancels the scan, not just its result — the human decision always wins.
  const scanRef = useRef(null);
  const handleChooserOpen = useCallback(() => {
    manualStartedRef.current = true;
    scanRef.current?.abort();
  }, []);

  const begin = useCallback((event) => {
    // The button lives in the trusted portal document: a synthetic click must never send.
    if (!event?.nativeEvent?.isTrusted || !event?.currentTarget?.isConnected) return null;
    if (inFlightRef.current) return null;
    handleChooserOpen();
    inFlightRef.current = true;
    const controller = new AbortController();
    const session = captureBrowserAccountSession();
    controllerRef.current = { controller, session };
    setBusy(true);
    setDetail('');
    return { controller, session };
  }, [handleChooserOpen]);

  const end = useCallback(() => {
    inFlightRef.current = false;
    controllerRef.current = null;
  }, []);

  const accountUsable = useCallback((session) => session
    && session.userKey === String(userId) && session.isCurrent(), [userId]);

  const handleSavedDocumentClick = useCallback((event, document) => {
    if (busy || locked) return;
    const attempt = begin(event);
    if (!attempt) return;
    const { controller, session } = attempt;
    if (!accountUsable(session)) {
      end();
      patch({ busy: false, detail: 'Сессия изменилась. Повторите действие в своём аккаунте.' });
      return;
    }
    void attachIdentity({ fileId: document.fileId, sha256: document.sha256, signal: controller.signal })
      .then((reply) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        if (!accountUsable(session)) return;
        finish(reply);
      })
      .catch((error) => {
        // Aborts of this write are never a proven-clean cancellation: unmounting
        // discards the state anyway, and anything still mounted must lock.
        fail(error);
      })
      .finally(end);
  }, [begin, end, busy, locked, accountUsable, attachIdentity, finish, fail]);

  const handleRetryClick = useCallback((event) => {
    if (!uploaded) return;
    handleSavedDocumentClick(event, uploaded);
  }, [handleSavedDocumentClick, uploaded]);

  const handlePickedFile = useCallback((event) => {
    handleChooserOpen();
    const files = [...(event.target.files || [])];
    if (!files.length) return;
    if (files.length > BUNDLE_MAX_FILES || files.some((file) => !validateAttachableDocumentFile(file))) {
      setPickedFiles([]);
      setUploaded(null);
      setUploadedBundle(null);
      setDetail(files.length > BUNDLE_MAX_FILES ? `Не больше ${BUNDLE_MAX_FILES} файлов в одном письме.` : TYPE_ERROR_TEXT);
      setPickerVersion((version) => version + 1);
      return;
    }
    setDetail('');
    setUploaded(null);
    setUploadedBundle(null);
    setPickedFiles(files);
  }, [handleChooserOpen]);

  // The one verified upload+attach sequence, shared by the explicit click path and
  // the automatic composer-upload pickup. Bytes are digested before the single My
  // Files write; only the verified identity is ever attached. `retryConflict` bounds
  // the attach repetition of the definite queued/processing 409 to the automatic
  // flow — never a re-upload, never a retry of an uncertain write.
  // Digest + upload of exactly one file's bytes. The attach never happens here.
  const uploadOne = useCallback(async (file, { controller, session }) => {
    if (!accountUsable(session)) {
      const error = new Error('Сессия изменилась. Повторите действие в своём аккаунте.');
      error.code = ERR_UPLOAD_ABORTED_BEFORE_SEND;
      throw error;
    }
    const bytes = await file.arrayBuffer();
    const digest = await sha256Hex(bytes);
    if (!accountUsable(session)) {
      const error = new Error('Сессия изменилась. Повторите действие в своём аккаунте.');
      error.code = ERR_UPLOAD_ABORTED_BEFORE_SEND;
      throw error;
    }
    const data = await uploadDigestedAssistantDocument({
      bytes,
      fileName: file.name,
      retentionDays: ATTACH_RETENTION_DAYS,
      signal: controller.signal,
      accountSession: session,
      userId,
    });
    // The exact snapshot is server-side now: keep only its verified identity.
    return { fileId: data.id, sha256: digest, fileName: file.name, size: bytes.byteLength };
  }, [accountUsable, userId]);

  // The one bounded attach loop shared by every flow: only the server's explicit
  // queued/processing verdict is retriable, never a re-upload, never a retry of an
  // uncertain write. identities[0] is the primary pin, the rest become extras.
  const attachWithRetry = useCallback(async (identities, { controller, session }, { retryConflict = false } = {}) => {
    const primary = identities[0];
    const extras = identities.slice(1);
    if (!mountedRef.current || controller.signal.aborted || !accountUsable(session)) return null;
    const delays = retryConflict ? [0, 500, 1000, 2000, 3000, 4000, 5000] : [0];
    let conflict = null;
    for (const delay of delays) {
      if (delay) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      if (!mountedRef.current || controller.signal.aborted || !accountUsable(session)) return null;
      try {
        return await attachIdentity({ fileId: primary.fileId, sha256: primary.sha256, extras, signal: controller.signal });
      } catch (error) {
        // The only retriable conflict is the server's explicit processing verdict in
        // the attach response body: any other 409 — and any upload failure — is final.
        if (error?.response?.status !== 409
          || !['queued', 'processing'].includes(error.response.data?.status)) throw error;
        conflict = error;
      }
    }
    throw conflict;
  }, [accountUsable, attachIdentity]);

  // The one verified upload+attach sequence, shared by the explicit click path and
  // the automatic composer-upload pickup. Bytes are digested before the single My
  // Files write; only the verified identity is ever attached.
  const uploadAndAttach = useCallback(async (file, attempt, options = {}) => {
    const identity = await uploadOne(file, attempt);
    if (mountedRef.current) setUploaded(identity);
    return attachWithRetry([identity], attempt, options);
  }, [uploadOne, attachWithRetry]);

  // Bundle validation before any write: type/size per file, at most 5 files, 8 MiB
  // in total, unique case-insensitive names and the exact required count when set.
  // Every failure here is definite and pre-write, so the employee may retry explicitly.
  const validateBundle = useCallback((files) => {
    if (!Array.isArray(files) || !files.length) return 'Выберите хотя бы один файл.';
    if (files.length > BUNDLE_MAX_FILES) return `Не больше ${BUNDLE_MAX_FILES} файлов в одном письме.`;
    if (files.some((file) => !validateAttachableDocumentFile(file))) return TYPE_ERROR_TEXT;
    if (files.reduce((sum, file) => sum + file.size, 0) > BUNDLE_MAX_BYTES) return 'Общий размер файлов превышает 8 МБ. Уменьшите набор.';
    const names = new Set();
    for (const file of files) {
      const key = file.name.toLowerCase();
      if (names.has(key)) return 'Файлы с одинаковыми именами нельзя прикрепить одним письмом. Переименуйте один из них.';
      names.add(key);
    }
    if (requiredCount && files.length !== requiredCount) {
      return `Для этого письма нужно ровно ${requiredCount} файла(ов) — выбрано ${files.length}. Ничего не отправлено.`;
    }
    return null;
  }, [requiredCount]);

  // The exact bundle contract: trusted click only; loadFiles verifies every byte
  // before the first write; uploads are sequential; the attach fires exactly once
  // with the primary pin and all extras — never partially, never confirmed here.
  const handleBundle = useCallback((event, loadFiles) => {
    if (busy || locked) return;
    const attempt = begin(event);
    if (!attempt) return;
    const { controller, session } = attempt;
    void (async () => {
      if (!accountUsable(session)) {
        const error = new Error('Сессия изменилась. Повторите действие в своём аккаунте.');
        error.code = ERR_UPLOAD_ABORTED_BEFORE_SEND;
        throw error;
      }
      let files;
      try {
        files = await loadFiles(controller.signal, session);
      } catch (cause) {
        if (cause?.code === 'ERR_BUNDLE_VERIFY' || controller.signal.aborted || !accountUsable(session)) throw cause;
        // A read-only download failure proves nothing was written: the employee may
        // correct the choice and retry instead of facing an uncertain-send lock.
        const error = new Error(cause?.response?.status === 403
          ? 'Нет доступа к выбранному отчёту. Проверьте права.'
          : 'Не удалось получить все документы. Проверьте филиал и выбранные файлы. Письмо не отправлено.');
        error.code = 'ERR_BUNDLE_VERIFY';
        throw error;
      }
      if (!mountedRef.current || controller.signal.aborted || !accountUsable(session)) return null;
      const invalid = validateBundle(files);
      if (invalid) {
        const error = new Error(invalid);
        error.code = 'ERR_BUNDLE_INVALID';
        throw error;
      }
      const identities = [];
      for (const file of files) {
        identities.push(await uploadOne(file, { controller, session }));
      }
      if (mountedRef.current) setUploadedBundle(identities);
      return await attachWithRetry(identities, { controller, session }, { retryConflict: true });
    })().then((reply) => {
      if (!reply) return;
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!accountUsable(session)) return;
      finish(reply);
    }).catch((error) => {
      fail(error);
    }).finally(end);
  }, [begin, end, busy, locked, accountUsable, validateBundle, uploadOne, attachWithRetry, finish, fail]);

  // An explicit retry after a definite 409 reuses the whole retained bundle:
  // the bytes are already server-side and must never be uploaded twice.
  const handleBundleRetryClick = useCallback((event) => {
    if (!uploadedBundle?.length || busy || locked) return;
    const attempt = begin(event);
    if (!attempt) return;
    const { controller, session } = attempt;
    void attachWithRetry(uploadedBundle, { controller, session }).then((reply) => {
      if (!reply) return;
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!accountUsable(session)) return;
      finish(reply);
    }).catch((error) => {
      fail(error);
    }).finally(end);
  }, [begin, end, busy, locked, uploadedBundle, accountUsable, attachWithRetry, finish, fail]);

  // Verified bytes of the selected generated reports: local instances read the
  // native saved copy through prepareLocalHistoryFile, shared sessions export via
  // the bridge — both prove size and SHA-256 before any write is even initiated.
  const handleAttachReports = useCallback((event) => {
    const docs = (reportDocs || []).filter((doc) => reportSelected.has(doc.key));
    handleBundle(event, async (signal, session) => {
      const bridge = getReportController?.();
      const files = [];
      for (const doc of docs) {
        if (signal.aborted || !accountUsable(session)) {
          const error = new Error('Операция отменена.');
          error.code = ERR_UPLOAD_ABORTED_BEFORE_SEND;
          throw error;
        }
        let file = null;
        if (localInstanceId) {
          file = await prepareLocalHistoryFile({
            document: doc, instanceId: localInstanceId, accountSession: session, userId, signal,
          });
        } else {
          const bytes = await bridge?.readSharedDocument?.(doc, signal);
          if (bytes && bytes.byteLength === doc.size && await sha256Hex(bytes) === String(doc.sha256).toLowerCase()) {
            file = new File([bytes], doc.fileName, { type: 'application/octet-stream' });
          }
        }
        if (!file) {
          const error = new Error(`Документ ${doc.fileName} изменился или недоступен. Ничего не отправлено.`);
          error.code = 'ERR_BUNDLE_VERIFY';
          throw error;
        }
        files.push(file);
      }
      return files;
    });
  }, [handleBundle, reportDocs, reportSelected, getReportController, localInstanceId, accountUsable, userId]);

  const handleUploadAndAttach = useCallback((event) => {
    // An explicit retry after a definite 409 reuses the stored identity: the bytes are
    // already server-side and must never be uploaded twice.
    if (uploaded) {
      handleRetryClick(event);
      return;
    }
    if (uploadedBundle?.length) {
      handleBundleRetryClick(event);
      return;
    }
    if (busy || locked || !pickedFiles.length) return;
    if (pickedFiles.length === 1 && (!requiredCount || requiredCount === 1)) {
      // The legacy single-file path: one verified snapshot, one attach, no extras.
      const attempt = begin(event);
      if (!attempt) return;
      const { controller, session } = attempt;
      void uploadAndAttach(pickedFiles[0], { controller, session }).then((reply) => {
        if (!reply) return;
        if (!mountedRef.current || controller.signal.aborted) return;
        if (!accountUsable(session)) return;
        finish(reply);
      }).catch((error) => {
        fail(error);
      }).finally(end);
      return;
    }
    handleBundle(event, async () => pickedFiles);
  }, [begin, end, busy, locked, pickedFiles, uploaded, uploadedBundle, requiredCount, accountUsable,
    uploadAndAttach, fail, finish, handleRetryClick, handleBundleRetryClick, handleBundle]);

  // Metadata-only scan of the exact turn that produced this card: the documents
  // OpenCode generated there are listed by name for the employee's explicit bundle
  // choice. Bounded retries while the turn materializes; bytes never move here.
  useEffect(() => {
    if (!getReportController || locked) return undefined;
    const session = captureBrowserAccountSession();
    if (!accountUsable(session)) return undefined;
    let cancelled = false;
    const timers = [];
    const delays = [0, 1500, 4000, 8000];
    const scan = async (step) => {
      if (cancelled || !mountedRef.current || !accountUsable(session)) return;
      let rows = null;
      try {
        rows = await getReportController()?.listReportDocuments?.(opencodeSessionId);
      } catch {
        rows = null;
      }
      if (cancelled || !mountedRef.current || !accountUsable(session)) return;
      const result = Array.isArray(rows) ? generatedMailDocuments(rows, opencodeSessionId, actionId) : null;
      if (result === MAIL_MATCH_PENDING) {
        if (step + 1 < delays.length && !cancelled) {
          timers.push(setTimeout(() => { void scan(step + 1); }, delays[step + 1] - delays[step]));
        }
        return;
      }
      if (!Array.isArray(result) || !result.length) {
        setReportDocs([]);
        return;
      }
      setReportDocs(result);
      // Preselection exists only for the unambiguous exact match: unique names and
      // precisely the required count (or every document when no count was pinned).
      const names = new Set(result.map((doc) => doc.fileName.toLowerCase()));
      if (names.size === result.length && (requiredCount ? result.length === requiredCount : true)) {
        setReportSelected(new Set(result.map((doc) => doc.key)));
      }
    };
    void scan(0);
    return () => {
      cancelled = true;
      timers.forEach((timer) => clearTimeout(timer));
    };
  }, [getReportController, opencodeSessionId, actionId, locked, accountUsable, requiredCount]);

  // Automatic pickup of the one immutable composer upload for exactly this waiting
  // card. The controller's claim is the exact-turn matcher — nothing here decides
  // which file belongs, and a human interaction always cancels the automation.
  const retryClaimRef = useRef(null);
  const lastUploadView = useRef(uploadView);
  useEffect(() => {
    const bridge = getSharedController?.();
    const controller = new AbortController();
    const session = captureBrowserAccountSession();
    if (!bridge?.claimMailUpload || !accountUsable(session) || locked) return undefined;
    if ((requiredCount ?? 0) > 1) return undefined;
    if (manualStartedRef.current) return undefined;
    scanRef.current = controller;
    let cancelled = false;
    let scanning = false;
    let retryRequested = false;
    const scan = async () => {
      if (scanning) { retryRequested = true; return; }
      if (cancelled || controller.signal.aborted || !accountUsable(session) || inFlightRef.current || manualStartedRef.current || scanRef.current !== controller) return;
      scanning = true;
      let file = null;
      try {
        file = await bridge.claimMailUpload(opencodeSessionId, actionId, controller.signal);
      } catch { /* History can be unavailable. The manual picker remains usable. */ }
      scanning = false;
      if (cancelled || controller.signal.aborted || !mountedRef.current || !accountUsable(session) || inFlightRef.current || manualStartedRef.current) return;
      if (!file) {
        if (retryRequested) { retryRequested = false; void scan(); }
        return;
      }
      // The scan hand-off ends here: the upload itself is tracked by controllerRef,
      // and reopening the chooser mid-write must not kill a write already in flight.
      if (scanRef.current === controller) scanRef.current = null;
      inFlightRef.current = true;
      controllerRef.current = { controller, session };
      setBusy(true);
      setDetail('');
      void uploadAndAttach(file, { controller, session }, { retryConflict: true }).then((reply) => {
        if (!reply) return;
        if (!mountedRef.current || controller.signal.aborted || !accountUsable(session)) return;
        finish(reply);
      }).catch((error) => {
        fail(error);
      }).finally(end);
    };
    retryClaimRef.current = scan;
    void scan();
    return () => {
      retryClaimRef.current = null;
      cancelled = true;
      if (scanRef.current === controller) scanRef.current = null;
      controller.abort();
    };
  }, [getSharedController, opencodeSessionId, actionId, locked, accountUsable, uploadAndAttach, finish, fail, end, requiredCount]);

  // A settled /view of this exact session is only an invalidation trigger for one
  // fresh exact-turn proof read: it never grants an upload, and the coalesced scan
  // above never aborts an in-flight write.
  useEffect(() => {
    if (lastUploadView.current === uploadView) return;
    lastUploadView.current = uploadView;
    if (uploadView?.sessionId === opencodeSessionId) void retryClaimRef.current?.();
  }, [uploadView, opencodeSessionId]);

  // Employee pick of one composer-uploaded original inside the document chooser:
  // an explicit trusted click through exactly the same verified flow as a local file.
  const handleChooseUpload = useCallback((event, row) => {
    if (busy || locked || typeof row?.key !== 'string') return;
    const attempt = begin(event);
    if (!attempt) return;
    const { controller, session } = attempt;
    // The exact same immutable File object the employee saw, claimed once through the
    // controller: a stale, expired, switched or already-consumed row moves no bytes.
    const file = accountUsable(session) && getSharedController?.()?.claimSelectedMailUpload?.(opencodeSessionId, actionId, row);
    if (!file || file !== row.file) {
      end();
      patch({ busy: false, detail: 'Этот документ диалога больше недоступен. Загрузите файл заново.' });
      return;
    }
    void uploadAndAttach(file, { controller, session }, { retryConflict: true }).then((reply) => {
      if (!reply) return;
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!accountUsable(session)) return;
      finish(reply);
    }).catch((error) => {
      fail(error);
    }).finally(end);
  }, [begin, end, busy, locked, accountUsable, uploadAndAttach, fail, finish, getSharedController, opencodeSessionId, actionId, patch]);

  const uploadRows = (() => {
    try {
      return getSharedController?.()?.listMailUploads?.(opencodeSessionId) ?? [];
    } catch {
      return [];
    }
  })();

  const ready = Array.isArray(documents) ? documents.filter((document) => document
    && typeof document.fileId === 'string' && document.fileId
    && typeof document.sha256 === 'string' && document.sha256
    && typeof document.fileName === 'string' && document.fileName) : [];
  const canInteract = !busy && !locked;
  const canStartBundle = canInteract && !uploaded && !uploadedBundle?.length;
  const selectedReportBytes = (reportDocs || []).reduce((sum, doc) => sum + (reportSelected.has(doc.key) ? doc.size : 0), 0);
  const reportSelectionInvalid = reportSelected.size > BUNDLE_MAX_FILES
    || (requiredCount ? reportSelected.size !== requiredCount : false)
    || selectedReportBytes > BUNDLE_MAX_BYTES;

  return (
    <Box component="section" aria-label="Прикрепление документа к письму" data-testid="desktop-mail-attachment"
      sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, pt: 0.5 }}>
      <Typography variant="caption" color="text.secondary">
        Прикрепите все файлы к одному письму. До 5 файлов, общий размер до 8 МБ.
        {requiredCount ? ` Требуемое число файлов: ${requiredCount}.` : ''}
      </Typography>
      <Box>
        <FullReports onAttach={handleBundle} disabled={!canStartBundle} requiredCount={requiredCount}
          onChooserOpen={handleChooserOpen} />
      </Box>
      {(requiredCount ?? 0) > 1 ? null : ready.map((document) => (
        <Button key={`${document.fileId}:${document.sha256}`} size="small" variant="outlined"
          disabled={!canInteract}
          aria-label={`Прикрепить ${document.fileName}`}
          onClick={(event) => handleSavedDocumentClick(event, document)}
          sx={{ textTransform: 'none', justifyContent: 'flex-start', overflowWrap: 'anywhere', minWidth: 0, whiteSpace: 'normal', textAlign: 'left' }}>
          {`Прикрепить ${document.fileName} (${formatSize(document.size)})`}
        </Button>
      ))}
      {getSharedController && (requiredCount ?? 0) <= 1 && (
        <SharedDocuments getController={getSharedController} sessionId={opencodeSessionId} userId={userId}
          onChoose={handleSavedDocumentClick} disabled={!canInteract}
          uploads={uploadRows} onChooseUpload={handleChooseUpload}
          onChooserOpen={handleChooserOpen} />
      )}
      {reportDocs?.length ? (
        <Box component="fieldset" data-testid="desktop-mail-report-docs"
          sx={{ border: 0, m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }}>
          <Typography component="legend" variant="caption" color="text.secondary" sx={{ px: 0 }}>
            Документы, созданные ассистентом в этом запросе — отметьте все нужные:
          </Typography>
          {reportDocs.map((doc) => (
            <FormControlLabel
              key={doc.key}
              sx={{ minWidth: 0, overflowWrap: 'anywhere', alignItems: 'flex-start' }}
              control={(
                <Checkbox
                  size="small"
                  checked={reportSelected.has(doc.key)}
                  disabled={!canStartBundle}
                  onChange={(event) => {
                    setReportSelected((current) => {
                      const next = new Set(current);
                      if (event.target.checked) next.add(doc.key);
                      else next.delete(doc.key);
                      return next;
                    });
                  }}
                />
              )}
              label={`${doc.fileName} (${formatSize(doc.size)})`}
            />
          ))}
          {selectedReportBytes > BUNDLE_MAX_BYTES ? (
            <Typography component="span" variant="caption" color="error.main" sx={{ overflowWrap: 'anywhere' }}>
              Общий размер выбранных файлов больше 8 МБ — снимите лишние.
            </Typography>
          ) : null}
          <Box>
            <Button size="small" variant="contained"
              disabled={!canStartBundle || !reportSelected.size || reportSelectionInvalid}
              onClick={handleAttachReports}
              sx={{ textTransform: 'none' }}>
              {localInstanceId
                ? 'Передать с компьютера в «Мои файлы» на 7 дней и прикрепить выбранные'
                : 'Сохранить в «Мои файлы» на 7 дней и прикрепить выбранные'}
            </Button>
          </Box>
        </Box>
      ) : null}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
        <Box component="label" sx={{ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, maxWidth: 260 }}>
          <Typography component="span" variant="caption" color="text.secondary">
            Или выберите файл на этом компьютере
          </Typography>
          <input
            key={pickerVersion}
            type="file"
            multiple={requiredCount !== 1}
            accept=".docx,.xlsx,.pptx,.pdf,.txt,.csv,.tsv,.png,.jpg,.jpeg,.webp,.gif"
            aria-label="Выберите документ для прикрепления"
            data-testid="desktop-mail-attachment-input"
            onClick={handleChooserOpen}
            onChange={canInteract ? handlePickedFile : undefined}
            disabled={!canInteract}
            style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
          />
        </Box>
        <Button size="small" variant="contained"
          disabled={!canInteract || (!pickedFiles.length && !uploaded && !uploadedBundle?.length)}
          onClick={handleUploadAndAttach}
          sx={{ textTransform: 'none' }}>
          {busy ? <CircularProgress size={16} color="inherit" /> : null}
          {uploaded || uploadedBundle?.length ? 'Повторить прикрепление' : 'Сохранить в «Мои файлы» на 7 дней и прикрепить'}
        </Button>
      </Box>
      {pickedFiles.length > 0 && canInteract ? (
        <Typography component="span" variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere', minWidth: 0 }}>
          {pickedFiles.map((file) => `${file.name} (${formatSize(file.size)})`).join(' · ')}
        </Typography>
      ) : null}
      {uploadedBundle?.length && canInteract ? (
        <Typography component="span" variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere', minWidth: 0 }}>
          {`Загружено в «Мои файлы»: ${uploadedBundle.map((item) => item.fileName).join(' · ')} — повтор только прикрепления, без новой загрузки.`}
        </Typography>
      ) : null}
      <Typography component="div" variant="caption" role="status"
        color={locked ? 'error.main' : 'text.secondary'}>
        {busy ? 'Прикрепляем документ…' : detail}
      </Typography>
    </Box>
  );
}

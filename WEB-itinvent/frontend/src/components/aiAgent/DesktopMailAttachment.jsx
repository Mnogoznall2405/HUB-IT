import { useCallback, useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import CircularProgress from '@mui/material/CircularProgress';
import FormControlLabel from '@mui/material/FormControlLabel';
import Typography from '@mui/material/Typography';
import { visuallyHidden } from '@mui/utils';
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
import { editedAttachment, generatedMailDocuments, MAIL_MATCH_PENDING, previousAttachments } from '../../lib/opencodeMailUploads';
import { formatFileSize as formatSize } from '../../lib/myFilesPreview';
import AttachmentOpen from './AttachmentOpen';
import SharedDocuments from './SharedDocuments';

const ATTACH_RETENTION_DAYS = 7;
const CONFLICT_TEXT = 'Файл ещё не готов, изменён или недоступен. Проверьте его в «Моих файлах» и повторите.';
const DENIED_TEXT = 'Действие недоступно. Проверьте свои права и обновите страницу.';
const UNCERTAIN_TEXT = 'Не удалось подтвердить прикрепление. Проверьте чат ассистента и «Мои файлы» перед повторной попыткой.';
const ATTACH_INVALID_TEXT = 'Не удалось подтвердить прикрепление. Проверьте чат ассистента — возможно, документ уже прикреплён.';
const BUNDLE_MAX_FILES = 5;
const BUNDLE_MAX_BYTES = 8 * 1024 * 1024;
const TASK_ACCEPT = '.docx,.xlsx,.pptx,.pdf,.txt,.png,.jpg,.jpeg';
const TASK_TYPE_ERROR = 'Для задачи или заявки выберите DOCX, XLSX, PPTX, PDF, TXT, PNG или JPEG размером до 8 МБ.';
const validTaskName = (name) => /\.(?:docx|xlsx|pptx|pdf|txt|png|jpe?g)$/i.test(name);
const TYPE_ERROR_TEXT = 'Выберите файл docx, xlsx, pptx, pdf, txt, csv, tsv, png, jpg, jpeg, webp или gif размером до 8 МБ.';

// Strict success shape: anything else means the attach outcome is unknown and the
// employee must look at the chat instead of retrying blindly.
const parseAttachReply = (data, actionType, parentId) => {
  const valid = data && typeof data.id === 'string' && data.id.length > 0
    && data.id !== parentId && data.status === 'pending'
    && (data.action_type === actionType || (actionType === 'office.mail.send' && data.action_type == null))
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
export default function DesktopMailAttachment({ foreground = true, actionId, actionType = 'office.mail.send', bindingId, opencodeSessionId, userId, documents = [], getSharedController, getReportController, localInstanceId, requiredCount, uploadView = null, onAttached, onBusyChange, onCheckAttachment }) {
  const taskTarget = actionType === 'office.task.create' ? 'задаче'
    : actionType === 'helpdesk.request.create' ? 'заявке' : null;
  const destination = taskTarget || 'письму';
  const typeError = taskTarget ? TASK_TYPE_ERROR : TYPE_ERROR_TEXT;
  const supportsFile = useCallback((file) => validateAttachableDocumentFile(file)
    && (!taskTarget || validTaskName(file.name)), [taskTarget]);
  const [busy, setBusy] = useState(false);
  // The old action is already cancelled on the server while its replacement loads.
  const [replaced, setReplaced] = useState(false);
  const [unresolved, setUnresolved] = useState(false);
  const [retryOnly, setRetryOnly] = useState(false);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    onBusyChange?.(busy || replaced || unresolved);
    return () => onBusyChange?.(false);
  }, [busy, replaced, unresolved, onBusyChange]);
  const [locked, setLocked] = useState(false);
  const [detail, setDetail] = useState('');
  const pickerRef = useRef(null);
  const sharedReports = useRef(new WeakSet());
  const [pickedFiles, setPickedFiles] = useState([]);
  const [pickerVersion, setPickerVersion] = useState(0);
  // The verified identity of an already uploaded file survives a 409 so an explicit
  // retry never re-uploads the bytes.
  const [uploaded, setUploaded] = useState(null);
  // The verified identities of one uploaded bundle survive a definite 409 as a whole:
  // an explicit retry re-attaches exactly the same primary+extras, never re-uploads.
  const [uploadedBundle, setUploadedBundle] = useState(null);
  const [scanVersion, setScanVersion] = useState(0);
  const attemptedReceipt = useRef(false);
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
    try {
      const data = await chatAiActionsAPI.attachDesktopMailDocument(actionId, {
        file_id: fileId,
        sha256,
        binding_id: bindingId,
        opencode_session_id: opencodeSessionId,
        ...(extras.length ? { additional_documents: extras.map((extra) => ({ file_id: extra.fileId, sha256: extra.sha256 })) } : {}),
      }, signal);
      const reply = parseAttachReply(data, actionType, actionId);
      if (!reply) {
        const error = new Error(ATTACH_INVALID_TEXT);
        error.code = 'ERR_ATTACH_UNCERTAIN';
        throw error;
      }
      return reply;
    } catch (error) {
      // If the server may have replaced this card, do not offer cancellation of its old ID.
      if (mountedRef.current && ![403, 409].includes(error?.response?.status)) setUnresolved(true);
      throw error;
    }
  }, [actionId, bindingId, opencodeSessionId, actionType]);

  const finish = useCallback((reply) => {
    setReplaced(true);
    patch({ busy: false, locked: true, detail: requiredCount > 1 ? 'Файлы прикреплены. Проверьте карточку.' : 'Документ прикреплён. Проверьте карточку.' });
    if (typeof onAttached === 'function') onAttached(reply.id);
  }, [onAttached, patch, requiredCount]);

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

  const reconcile = async () => {
    if (checking || !unresolved || !onCheckAttachment) return;
    const session = captureBrowserAccountSession();
    if (!accountUsable(session)) return;
    setChecking(true);
    try {
      const rows = await onCheckAttachment();
      if (!mountedRef.current || !accountUsable(session)) return;
      const current = rows?.find((row) => row.action_card?.id === actionId)?.action_card;
      const target = taskTarget ? current?.preview?.task : current?.preview?.mail;
      if (current?.status === 'pending' && current.action_type === actionType
        && target?.requires_attachment === true && !target.saved_document) {
        setUnresolved(false);
        // Reattach the same saved identities only on a fresh user click. Never upload again on a read.
        const retained = Boolean(uploaded || uploadedBundle?.length);
        setLocked(!retained);
        setRetryOnly(retained);
        setDetail(retained
          ? 'Карточка всё ещё ждёт вложений. Нажмите «Повторить прикрепление». Копии уже сохранены.'
          : 'Карточка всё ещё ждёт вложений. Проверьте файлы и отмените черновик перед новой попыткой.');
      }
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  };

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
    if (taskTarget && !validTaskName(document.fileName)) {
      end();
      patch({ busy: false, detail: TASK_TYPE_ERROR });
      return;
    }
    // A prior 409 may belong to another source. Retain the identity of this attempt only.
    setUploaded({ fileId: document.fileId, sha256: document.sha256, fileName: document.fileName, size: document.size });
    setUploadedBundle(null);
    setPickedFiles([]);
    setReportSelected(new Set());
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
  }, [begin, end, busy, locked, accountUsable, attachIdentity, finish, fail, taskTarget, patch]);

  const handleRetryClick = useCallback((event) => {
    if (!uploaded) return;
    handleSavedDocumentClick(event, uploaded);
  }, [handleSavedDocumentClick, uploaded]);

  const handlePickedFile = useCallback((event) => {
    handleChooserOpen();
    const files = [...(event.target.files || [])];
    if (!files.length) return;
    if (files.length > BUNDLE_MAX_FILES || files.some((file) => !supportsFile(file))) {
      setPickedFiles([]);
      setUploaded(null);
      setUploadedBundle(null);
      setDetail(files.length > BUNDLE_MAX_FILES ? `Не больше ${BUNDLE_MAX_FILES} файлов в одной карточке.` : typeError);
      setPickerVersion((version) => version + 1);
      return;
    }
    setDetail('');
    setUploaded(null);
    setUploadedBundle(null);
    setPickedFiles(files);
  }, [handleChooserOpen, supportsFile, typeError]);

  // The one verified upload+attach sequence, shared by the explicit click path and
  // the automatic composer-upload pickup. Bytes are digested before the single My
  // Files write; only the verified identity is ever attached. `retryConflict` bounds
  // the attach repetition of the definite queued/processing 409 to the automatic
  // flow — never a re-upload, never a retry of an uncertain write.
  // Digest + upload of exactly one file's bytes. The attach never happens here.
  const uploadOne = useCallback(async (file, { controller, session, allowed }) => {
    if (!supportsFile(file)) throw Object.assign(new Error(typeError), { code: 'ERR_BUNDLE_INVALID' });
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
    const bridge = (getSharedController || getReportController)?.();
    if (allowed?.() === false || ((getSharedController || getReportController) && !bridge)
      || bridge?.canAttachDocument?.(opencodeSessionId, actionType) === false) {
      throw Object.assign(new Error(DENIED_TEXT), { code: ERR_UPLOAD_DENIED });
    }
    const data = await uploadDigestedAssistantDocument({
      bytes,
      fileName: file.name,
      sharedDigest: sharedReports.current.has(file) ? digest : undefined,
      canSave: () => !localInstanceId && !!bridge && bridge === (getSharedController || getReportController)?.()
        && (getSharedController
          ? bridge.canAttachDocument?.(opencodeSessionId, actionType) === true
          : bridge.canAttachDocument?.(opencodeSessionId, actionType) !== false),
      retentionDays: ATTACH_RETENTION_DAYS,
      signal: controller.signal,
      accountSession: session,
      userId,
    });
    // The exact snapshot is server-side now: keep only its verified identity.
    return { fileId: data.id, sha256: digest, fileName: file.name, size: bytes.byteLength };
  }, [accountUsable, userId, supportsFile, typeError, getSharedController, getReportController, opencodeSessionId, actionType, localInstanceId]);

  // The one bounded attach loop shared by every flow: only the server's explicit
  // queued/processing verdict is retriable, never a re-upload, never a retry of an
  // uncertain write. identities[0] is the primary pin, the rest become extras.
  const attachWithRetry = useCallback(async (identities, { controller, session, allowed }, { retryConflict = false } = {}) => {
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
      if (allowed?.() === false) throw Object.assign(new Error(DENIED_TEXT), { code: ERR_UPLOAD_DENIED });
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
  const uploadAndAttach = useCallback(async (fileOrBundle, attempt, options = {}) => {
    const { controller, session, allowed } = attempt;
    const bundle = Array.isArray(fileOrBundle);
    const files = bundle ? fileOrBundle : [fileOrBundle];
    const identities = [];
    try {
      for (const [index, file] of files.entries()) {
        if (!mountedRef.current || controller.signal.aborted || !accountUsable(session)) return null;
        if (allowed?.() === false) throw Object.assign(new Error(DENIED_TEXT), { code: ERR_UPLOAD_DENIED });
        const doc = options.docs?.[index];
        const upload = () => uploadOne(file, attempt);
        const identity = doc && options.bridge?.shareEditedUpload
          ? await options.bridge.shareEditedUpload(opencodeSessionId, doc.key + ':' + doc.sha256, upload)
          : await upload();
        if (doc && (identity?.sha256 !== doc.sha256 || identity?.fileName !== doc.fileName || identity?.size !== doc.size)) {
          throw Object.assign(new Error(UNCERTAIN_TEXT), { code: ERR_UPLOAD_UNCERTAIN });
        }
        identities.push(identity);
      }
    } catch (error) {
      if (!identities.length || !accountUsable(session)) throw error;
      const reason = error?.code === ERR_UPLOAD_DENIED ? DENIED_TEXT : 'Проверьте остальные файлы перед повтором.';
      patch({
        busy: false, locked: true,
        detail: 'Ничего не отправлено. В разделе «Мои файлы» уже есть ' +
          identities.map((file) => file.fileName).join(', ') + '. ' + reason,
      });
      return null;
    }
    if (mountedRef.current && accountUsable(session)) {
      setUploadedBundle(bundle ? identities : null);
      setUploaded(bundle ? null : identities[0]);
    }
    return attachWithRetry(identities, attempt, options);
  }, [uploadOne, attachWithRetry, opencodeSessionId, accountUsable, patch]);

  // Bundle validation before any write: type/size per file, at most 5 files, 8 MiB
  // in total, unique case-insensitive names and the exact required count when set.
  // Every failure here is definite and pre-write, so the employee may retry explicitly.
  const validateBundle = useCallback((files) => {
    if (!Array.isArray(files) || !files.length) return 'Выберите хотя бы один файл.';
    if (files.length > BUNDLE_MAX_FILES) return `Не больше ${BUNDLE_MAX_FILES} файлов в одной карточке.`;
    if (files.some((file) => !supportsFile(file))) return typeError;
    if (files.reduce((sum, file) => sum + file.size, 0) > BUNDLE_MAX_BYTES) return 'Общий размер файлов превышает 8 МБ. Уменьшите набор.';
    const names = new Set();
    for (const file of files) {
      const key = file.name.toLowerCase();
      if (names.has(key)) return 'Файлы с одинаковыми именами нельзя прикрепить вместе. Переименуйте один из них.';
      names.add(key);
    }
    if (requiredCount && files.length !== requiredCount) {
      return `Для карточки нужно ровно ${requiredCount}. Сейчас выбрано ${files.length}. Ничего не отправлено.`;
    }
    return null;
  }, [requiredCount, supportsFile, typeError]);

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
          : 'Не удалось получить все документы. Проверьте филиал и выбранные файлы. Ничего не отправлено.');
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
      return uploadAndAttach(files, attempt, { retryConflict: true });
    })().then((reply) => {
      if (!reply) return;
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!accountUsable(session)) return;
      finish(reply);
    }).catch((error) => {
      fail(error);
    }).finally(end);
  }, [begin, end, busy, locked, accountUsable, validateBundle, uploadAndAttach, finish, fail]);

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

  const readReport = useCallback(async (doc, signal, session) => {
    if (signal.aborted || !accountUsable(session)) return null;
    if (localInstanceId) {
      return prepareLocalHistoryFile({
        document: doc, instanceId: localInstanceId, accountSession: session, userId, signal,
      });
    }
    const bytes = await getReportController?.()?.readSharedDocument?.(doc, signal);
    if (!bytes || bytes.byteLength !== doc.size || await sha256Hex(bytes) !== doc.sha256.toLowerCase()) return null;
    const file = new File([bytes], doc.fileName, { type: 'application/octet-stream' });
    sharedReports.current.add(file);
    return file;
  }, [getReportController, localInstanceId, accountUsable, userId]);

  const handleAttachReports = useCallback((event) => {
    const docs = (reportDocs || []).filter((doc) => reportSelected.has(doc.key));
    handleBundle(event, async (signal, session) => {
      const files = [];
      for (const doc of docs) {
        if (signal.aborted || !accountUsable(session)) {
          const error = new Error('Операция отменена.');
          error.code = ERR_UPLOAD_ABORTED_BEFORE_SEND;
          throw error;
        }
        const file = await readReport(doc, signal, session);
        if (!file) {
          const error = new Error(`Документ ${doc.fileName} изменился или недоступен. Ничего не отправлено.`);
          error.code = 'ERR_BUNDLE_VERIFY';
          throw error;
        }
        files.push(file);
      }
      return [...files, ...pickedFiles];
    });
  }, [handleBundle, reportDocs, reportSelected, pickedFiles, readReport, accountUsable]);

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

  // List verified receipts only after matching the card to its own completed turn.
  useEffect(() => {
    if (!foreground || !getReportController || locked) return undefined;
    const session = captureBrowserAccountSession();
    if (!accountUsable(session)) return undefined;
    let cancelled = false;
    const timers = [];
    const delays = [0, 1500, 4000, 8000];
    const scan = async (step) => {
      if (cancelled || !mountedRef.current || !accountUsable(session)) return;
      let rows = null;
      try {
        rows = await getReportController()?.listReportDocuments?.(opencodeSessionId, actionType);
      } catch {
        rows = null;
      }
      if (cancelled || !mountedRef.current || !accountUsable(session)) return;
      const complete = Array.isArray(rows) ? rows.length < 32 : rows?.complete === true;
      if (!Array.isArray(rows)) rows = rows?.rows ?? null;
      const result = generatedMailDocuments(rows, opencodeSessionId, actionId, actionType, true, complete);
      const auto = complete && getSharedController && !localInstanceId && [1, 2].includes(requiredCount);
      const edited = auto && requiredCount === 1 && editedAttachment(rows, opencodeSessionId, actionId, actionType);
      const docs = edited ? [edited] : auto
        ? previousAttachments(rows, opencodeSessionId, actionId, actionType, result, requiredCount) : null;
      if (docs && !manualStartedRef.current && !inFlightRef.current && !attemptedReceipt.current) {
        const controller = new AbortController();
        const bridge = getSharedController();
        const allowed = () => Boolean(bridge && bridge === getSharedController()
          && bridge.canAttachDocument?.(opencodeSessionId, actionType) === true);
        const live = () => !cancelled && mountedRef.current && accountUsable(session)
          && !manualStartedRef.current && !inFlightRef.current && !controller.signal.aborted && allowed();
        const files = [];
        if (docs.reduce((sum, doc) => sum + doc.size, 0) <= BUNDLE_MAX_BYTES
          && (!taskTarget || docs.every((doc) => validTaskName(doc.fileName)))) {
          for (const doc of docs) {
            if (!live()) break;
            let file;
            try { file = await readReport(doc, controller.signal, session); } catch { /* Keep the manual picker. */ }
            if (!file) break;
            files.push(file);
          }
        }
        if (cancelled || !mountedRef.current || !accountUsable(session)) return;
        const verified = files.length === docs.length && !validateBundle(files);
        if (!verified && live()) {
          setDetail('Не удалось проверить файл из диалога. Выберите вложение вручную.');
        }
        if (verified && live()) {
          attemptedReceipt.current = true;
          scanRef.current?.abort();
          inFlightRef.current = true;
          controllerRef.current = { controller, session };
          setBusy(true);
          setDetail('');
          void uploadAndAttach(files.length === 1 ? files[0] : files, { controller, session, allowed },
            { retryConflict: true, bridge, docs }).then((reply) => {
            if (reply && mountedRef.current && !controller.signal.aborted && accountUsable(session)) finish(reply);
          }).catch(fail).finally(end);
          return;
        }
      }
      if (result === MAIL_MATCH_PENDING || rows == null) {
        if (step + 1 < delays.length && !cancelled) {
          timers.push(setTimeout(() => { void scan(step + 1); }, delays[step + 1] - delays[step]));
        } else {
          setReportDocs([]);
          setReportSelected(new Set());
        }
        return;
      }
      if (!Array.isArray(result) || !result.length) {
        setReportDocs([]);
        setReportSelected(new Set());
        return;
      }
      setReportDocs(result);
      // Preselection exists only for the unambiguous exact match: unique names and
      // precisely the required count. Uncounted replies require a choice for multiple documents.
      const exact = complete ? result.filter((doc) => !doc.earlier && !doc.manualOnly) : [];
      const names = new Set(exact.map((doc) => doc.fileName.toLowerCase()));
      if (manualStartedRef.current) {
        setReportSelected((current) => new Set(result.filter((doc) => current.has(doc.key)).map((doc) => doc.key)));
      } else {
        const matches = names.size === exact.length && exact.length <= BUNDLE_MAX_FILES
          && (requiredCount ? exact.length === requiredCount : actionType === 'office.mail.send' || exact.length === 1);
        setReportSelected(new Set(matches ? exact.map((doc) => doc.key) : []));
      }
    };
    void scan(0);
    return () => {
      cancelled = true;
      timers.forEach((timer) => clearTimeout(timer));
    };
  }, [foreground, getReportController, opencodeSessionId, actionId, actionType, locked, accountUsable, requiredCount, scanVersion,
    getSharedController, localInstanceId, readReport, validateBundle, uploadAndAttach, finish, fail, end, uploadView, taskTarget]);

  // Automatic pickup of the one immutable composer upload for exactly this waiting
  // card. The controller's claim is the exact-turn matcher — nothing here decides
  // which file belongs, and a human interaction always cancels the automation.
  const retryClaimRef = useRef(null);
  const lastUploadView = useRef(uploadView);
  useEffect(() => {
    if (!foreground) return undefined;
    const bridge = getSharedController?.();
    const controller = new AbortController();
    const session = captureBrowserAccountSession();
    if ((!taskTarget && actionType !== 'office.mail.send') || !bridge?.claimMailUpload || !accountUsable(session) || locked) return undefined;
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
        file = await bridge.claimMailUpload(opencodeSessionId, actionId, controller.signal, actionType);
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
      if (scanRef.current === controller) {
        scanRef.current = null;
        controller.abort();
      }
    };
  }, [foreground, getSharedController, opencodeSessionId, actionId, actionType, locked, accountUsable, uploadAndAttach, finish, fail, end, requiredCount, taskTarget]);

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
    const file = accountUsable(session) && getSharedController?.()?.claimSelectedMailUpload?.(opencodeSessionId, actionId, row, actionType);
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
  }, [begin, end, busy, locked, accountUsable, uploadAndAttach, fail, finish, getSharedController, opencodeSessionId, actionId, actionType, patch]);

  const uploadRows = (() => {
    try {
      return getSharedController?.()?.listMailUploads?.(opencodeSessionId, actionType) ?? [];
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
  const showReports = Boolean(reportDocs?.length);
  const selectedCount = uploaded ? 1 : reportSelected.size + pickedFiles.length;
  const totalBytes = selectedReportBytes + pickedFiles.reduce((sum, item) => sum + item.size, 0);
  const reportSelectionInvalid = selectedCount > BUNDLE_MAX_FILES
    || (requiredCount ? selectedCount !== requiredCount : false)
    || totalBytes > BUNDLE_MAX_BYTES;

  return (
    <Box component="section" aria-label={'Прикрепление документа к ' + destination} data-testid="desktop-mail-attachment"
      sx={{ display: 'flex', flexDirection: 'column', gap: 0.625, pt: 0.75, minWidth: 0,
        borderTop: '1px solid', borderColor: 'divider',
        '&& .MuiButton-root': { minHeight: 34, fontWeight: 600, fontSize: 'max(14px, 0.875rem)', lineHeight: 1.35,
          '@container hub-review (max-width: 430px)': { minHeight: 44 } },
        '& :focus-visible, & .Mui-focusVisible': { outline: '2px solid currentColor', outlineOffset: 2 },
      }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, alignItems: 'baseline', justifyContent: 'space-between' }}>
        <Typography component="span" sx={{ fontWeight: 650, fontSize: 'max(15px, 0.9375rem)' }}>
          {taskTarget ? 'Файлы к ' + taskTarget : actionType === 'office.mail.reply' ? 'Файлы для ответа' : 'Файлы для письма'}
        </Typography>
        <Typography component="span" aria-live="polite" color="text.secondary" sx={{ fontSize: 'max(13px, 0.8125rem)' }}>
          {uploaded || showReports || pickedFiles.length ? 'Выбрано ' + selectedCount + (requiredCount ? ' из ' + requiredCount : ' · до 5 файлов')
            : requiredCount ? 'Нужно выбрать ' + requiredCount : 'До 5 файлов'} · до 8 МБ
        </Typography>
      </Box>
      {getReportController && !reportDocs?.length && canStartBundle && (
        reportDocs == null ? (
          <Typography role="status" variant="body2" color="text.secondary">Ищем файлы диалога…</Typography>
        ) : (
          <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
            <Typography variant="body2" color="text.secondary">В диалоге пока нет доступных файлов.</Typography>
            <Button size="small" variant="outlined" onClick={() => {
              setReportDocs(null);
              setScanVersion((value) => value + 1);
            }}>Проверить ещё раз</Button>
          </Box>
        )
      )}
      {(requiredCount ?? 0) > 1 ? null : ready.map((document) => (
        <Button key={`${document.fileId}:${document.sha256}`} size="small" variant="outlined"
          disabled={!canInteract || retryOnly}
          aria-label={`Прикрепить ${document.fileName}`}
          onClick={(event) => handleSavedDocumentClick(event, document)}
          sx={{ textTransform: 'none', justifyContent: 'flex-start', overflowWrap: 'anywhere', minWidth: 0, whiteSpace: 'normal', textAlign: 'left' }}>
          {`Прикрепить ${document.fileName} (${formatSize(document.size)})`}
        </Button>
      ))}
      {getSharedController && (requiredCount ?? 0) <= 1 && (
        <SharedDocuments reuseAssistantCopy attachmentLabel={'Прикрепить к ' + destination} getController={getSharedController} sessionId={opencodeSessionId} userId={userId}
          onChoose={handleSavedDocumentClick} disabled={!canInteract || retryOnly}
          uploads={uploadRows} onChooseUpload={handleChooseUpload}
          onChooserOpen={handleChooserOpen} />
      )}
      {showReports ? (
        <Box component="fieldset" data-testid="desktop-mail-report-docs"
          sx={{ border: 0, m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, width: '100%' }}>
          <Typography component="legend" variant="body2" color="text.secondary" sx={visuallyHidden}>
            {reportDocs.some((doc) => doc.earlier) ? 'Документы диалога' : 'Документы из этого запроса'}
          </Typography>
          {reportDocs.length > 1 && reportDocs.some((doc) => doc.earlier) && (requiredCount ?? 1) === 1 && (
            <Typography variant="body2" fontWeight={600}>Какой файл прикрепить?</Typography>
          )}
          <Box sx={{ display: 'grid', gap: 0.5, maxHeight: 152, overflowY: 'auto', p: 0.5 }}>
            {reportDocs.map((doc) => (
              <Box key={doc.key + doc.sha256} sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5 }}>
                <FormControlLabel
                  sx={{ m: 0, px: 0.5, flex: 1, minWidth: 0, minHeight: { xs: 44, sm: 34 }, overflowWrap: 'anywhere', alignItems: 'center',
                    bgcolor: reportSelected.has(doc.key) ? 'action.selected' : 'background.paper',
                    borderRadius: '9px', border: '1px solid', borderColor: 'divider',
                    '& .MuiFormControlLabel-label': { flex: 1, minWidth: 0 },
                    '&:hover': { borderColor: 'primary.main' },
                  }}
                  control={(
                    <Checkbox
                      size="small"
                      checked={reportSelected.has(doc.key)}
                      disabled={!canStartBundle}
                      onChange={(event) => {
                        handleChooserOpen();
                        setReportSelected((current) => {
                          const next = new Set(current);
                          if (event.target.checked) next.add(doc.key);
                          else next.delete(doc.key);
                          return next;
                        });
                      }}
                    />
                  )}
                  label={(
                    <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 1, pr: 1, py: 0.625 }}>
                      <Box component="span" sx={{ flex: 1, minWidth: 0, fontSize: 'max(14px, 0.875rem)', fontWeight: 600 }}>
                        <bdi>{doc.fileName}</bdi>
                        {doc.earlier && (
                          <Box component="span" sx={{ display: 'block', fontWeight: 400, fontSize: 12, color: 'text.secondary' }}>
                            Из истории
                            {reportDocs.some((other) => other !== doc && other.fileName === doc.fileName) && ' · ' + doc.sha256.slice(0, 8)}
                          </Box>
                        )}
                      </Box>
                      <Box component="span" sx={{ fontSize: 'max(13px, 0.8125rem)', whiteSpace: 'nowrap', color: 'text.secondary' }}>
                        {formatSize(doc.size)}
                      </Box>
                    </Box>
                  )}
                />
                {foreground && <AttachmentOpen name={doc.fileName} size={doc.size} digest={doc.sha256} disabled={!canStartBundle}
                  read={(signal, session) => { handleChooserOpen(); return readReport(doc, signal, session); }} />}
              </Box>
            ))}
          </Box>
          {pickedFiles.length > 0 && (
            <Box sx={{ overflowWrap: 'anywhere' }}>
              <Typography variant="body2" fontWeight={600}>С компьютера</Typography>
              {pickedFiles.map((file, index) => (
                <Typography key={index} variant="body2"><bdi>{file.name}</bdi> · {formatSize(file.size)}</Typography>
              ))}
              <Button size="small" variant="text" disabled={!canStartBundle}
                onClick={() => { setPickedFiles([]); setPickerVersion((v) => v + 1); setDetail(''); }}>
                Убрать локальные файлы из списка
              </Button>
            </Box>
          )}
          {selectedCount > (requiredCount || BUNDLE_MAX_FILES) && (
            <Typography role="alert" variant="body2" color="error.main">Уберите лишние файлы из списка.</Typography>
          )}
          {totalBytes > BUNDLE_MAX_BYTES ? (
            <Typography component="span" variant="caption" color="error.main" sx={{ overflowWrap: 'anywhere' }}>
              Общий размер выбранных файлов больше 8 МБ — снимите лишние.
            </Typography>
          ) : null}
          <Typography variant="caption" color="text.secondary">
            Используем готовые копии из «Моих файлов». Новые сохраняются на 7 дней.
          </Typography>
        </Box>
      ) : null}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' }}>
        {showReports && !uploaded && !uploadedBundle?.length && (
          <Button size="small" variant="contained" aria-label="Прикрепить выбранные"
            disabled={!canStartBundle || !selectedCount || reportSelectionInvalid}
            onClick={handleAttachReports} sx={{ textTransform: 'none' }}>
            Прикрепить
          </Button>
        )}
        <input ref={pickerRef} key={pickerVersion} type="file" hidden
          multiple={requiredCount !== 1}
          accept={taskTarget ? TASK_ACCEPT : '.docx,.xlsx,.pptx,.pdf,.txt,.csv,.tsv,.png,.jpg,.jpeg,.webp,.gif'}
          aria-label="Выберите документ для прикрепления"
          data-testid="desktop-mail-attachment-input"
          onClick={handleChooserOpen}
          onChange={canInteract && !retryOnly ? handlePickedFile : undefined}
          disabled={!canInteract || retryOnly}
        />
        <Button size="small" variant="outlined" disabled={!canInteract || retryOnly}
          aria-label={showReports && !pickedFiles.length ? 'Выбрать с компьютера' : undefined}
          onClick={(event) => {
            if (event.nativeEvent?.isTrusted) pickerRef.current?.click();
          }}>
          {pickedFiles.length ? 'Заменить файлы с компьютера' : showReports ? 'С компьютера' : 'Выбрать с компьютера'}
        </Button>
        {(!showReports || uploaded || uploadedBundle?.length) && (
          <Button size="small" variant="contained"
            disabled={!canInteract || (!pickedFiles.length && !uploaded && !uploadedBundle?.length)}
            onClick={handleUploadAndAttach}
            sx={{ textTransform: 'none' }}>
            {busy ? <CircularProgress size={16} color="inherit" /> : null}
            {uploaded || uploadedBundle?.length ? 'Повторить прикрепление' : 'Сохранить в «Мои файлы» на 7 дней и прикрепить'}
          </Button>
        )}
      </Box>
      {!showReports && !uploaded && pickedFiles.length > 0 && canInteract ? (
        <Typography component="span" variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere', minWidth: 0 }}>
          {pickedFiles.map((file) => `${file.name} (${formatSize(file.size)})`).join(' · ')}
        </Typography>
      ) : null}
      {uploaded?.fileName && canInteract && (
        <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
          Для повтора выбран <bdi>{uploaded.fileName}</bdi>
        </Typography>
      )}
      {uploadedBundle?.length && canInteract ? (
        <Typography component="span" variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere', minWidth: 0 }}>
          {`Загружено в «Мои файлы»: ${uploadedBundle.map((item) => item.fileName).join(' · ')} — повтор только прикрепления, без новой загрузки.`}
        </Typography>
      ) : null}
      <Typography component="div" variant="caption" role="status" sx={{ '&:empty': { display: 'none' } }}
        color={locked && !replaced ? 'error.main' : 'text.secondary'}>
        {busy ? 'Прикрепляем файлы…' : detail}
      </Typography>
      {unresolved && onCheckAttachment && (
        <Button size="small" variant="outlined" disabled={checking} onClick={reconcile}>
          {checking ? 'Проверяем…' : 'Проверить карточку'}
        </Button>
      )}
    </Box>
  );
}

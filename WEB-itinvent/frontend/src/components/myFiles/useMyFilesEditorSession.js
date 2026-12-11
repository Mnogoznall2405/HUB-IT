import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useTheme } from '@mui/material/styles';
import AuthContext from '../../contexts/AuthContext';
import { myFilesOfficeAPI } from '../../api/myFilesOffice';

const docsApiLoads = new Map();
const OFFICE_PUBLIC_PATH_KEY = 'hub.office.publicPath';
let rememberedPublicPath = '';
export const rememberOfficePublicPath = (publicPath) => {
  const path = String(publicPath || '').trim();
  if (!path) return;
  rememberedPublicPath = path;
  try { sessionStorage.setItem(OFFICE_PUBLIC_PATH_KEY, path); } catch { /* Storage can be disabled. */ }
};
const officePublicPathHint = () => {
  if (!rememberedPublicPath) {
    try { rememberedPublicPath = String(sessionStorage.getItem(OFFICE_PUBLIC_PATH_KEY) || '').trim(); } catch { /* Storage can be disabled. */ }
  }
  return rememberedPublicPath;
};
let loadedDocsApiSrc = '';
let nextTimingId = 0;
export const loadDocsApi = (publicPath) => {
  const src = `${publicPath}/web-apps/apps/api/documents/api.js`;
  // DocsAPI is bound to the document server it was fetched from: a changed
  // public_path means the stale script must be replaced, not reused. An SDK we
  // did not track (injected before this module's first load) binds to the
  // first path requested from it.
  if (window.DocsAPI?.DocEditor && (!loadedDocsApiSrc || loadedDocsApiSrc === src)) {
    loadedDocsApiSrc = src;
    return Promise.resolve();
  }
  if (!docsApiLoads.has(src)) {
    docsApiLoads.set(src, new Promise((resolve, reject) => {
      const script = document.createElement('script');
      let timer;
      const fail = () => {
        clearTimeout(timer);
        docsApiLoads.delete(src);
        script.remove();
        reject(new Error('Сервер редактора документов недоступен'));
      };
      script.src = src;
      script.async = true;
      script.onload = () => {
        if (!window.DocsAPI?.DocEditor) return fail();
        clearTimeout(timer);
        loadedDocsApiSrc = src;
        resolve();
      };
      script.onerror = fail;
      timer = setTimeout(fail, 30000);
      document.head.appendChild(script);
    }));
  }
  return docsApiLoads.get(src);
};

const PRESENCE_DOCUMENT_TYPES = new Set(['cell', 'word', 'slide']);
const OFFICE_ZOOM_STORAGE_KEYS = Object.freeze([
  'de-settings-zoom',
  'sse-settings-zoom',
  'pe-settings-zoom',
  'pdfe-settings-zoom',
]);
export const resetOfficeZoomPreferences = () => {
  try {
    OFFICE_ZOOM_STORAGE_KEYS.forEach((key) => localStorage.removeItem(key));
  } catch { /* Storage can be disabled. */ }
};
const supportsPresence = (config) =>
  PRESENCE_DOCUMENT_TYPES.has(config?.documentType) && config?.document?.permissions?.edit === true;

const initialStatus = () => ({
  phase: 'loading', save: 'clean', offline: navigator.onLine === false,
  frameReady: false, hasEditor: false, busy: false, message: '', warning: '', others: [], othersCount: 0,
  docType: '', savedAt: 0,
  // Network-recovery reliability layer (P0): protocol-driven connection state and
  // honesty flags. `connection` mirrors the editor's own onInfo reports, NOT
  // navigator.onLine. `syncState` starts unproven: a websocket reconnect, a finished
  // HTTP request or another user's version never prove that THIS client's changes sync.
  connection: '', syncState: 'initial', syncUnverifiedSince: 0, recoveryReason: '',
  inputBlocked: false, inputBlockReason: '', copyModeUntil: 0,
});
// Sync-confidence timing, calibrated from protocol captures of healthy sessions:
// a dirty -> clean cycle completes in ~50-200ms; p99 stays under ~2s even on slow links.
// DIRTY_WARN_MS far exceeds healthy sync while catching a dead one quickly;
// DIRTY_DEAD_MS is the point where continued input is demonstrably invisible loss.
const DIRTY_WARN_MS = 8000;
const DIRTY_DEAD_MS = 30000;
// Input shield: brief outages usually resume cleanly (matrix evidence: sub-5s blips
// are mostly benign), so blocking the user instantly would be worse than the disease.
// Past the grace window a continuing protocol-down state means every keystroke is a
// promise the session cannot keep - input is blocked honestly instead.
const DISCONNECT_SHIELD_GRACE_MS = 5000;
// Copy-out mode: the only salvage path that provably exists is manual copy of the
// visible content. It is time-boxed and self-re-engages so it cannot silently become
// a backdoor for continued invisible typing.
const COPY_MODE_MS = 60000;
// The editor asks for a refresh whose key can only rotate at portal checkpoint
// boundaries (the portal receives document state on checkpoints/final save, not on
// every co-editing change). Waiting forever is the observed production deadlock:
// bound the wait to one checkpoint interval plus margin, then require user action.
const REFRESH_DEAD_MARGIN_MS = 60000;
const REFRESH_DEAD_FALLBACK_MS = 4 * 60000;
const retryable = (error) => !error?.response || error.response.status === 429 || error.response.status >= 500;
const retryDelay = (attempt, error) => {
  const backoff = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5) * (0.8 + Math.random() * 0.4));
  const retryAfter = Number(error?.response?.headers?.['retry-after']);
  return Math.max(backoff, Number.isFinite(retryAfter) ? Math.min(300, Math.max(0, retryAfter)) * 1000 : 0);
};

/** Retain the live editor; refresh its signed config only when the SDK requests a new version. */
export default function useMyFilesEditorSession({ fileId, initialCompare = '', onConfig, onError, onStatusChange, onRequestClose, onTitleChange, onRequestHistory, onRequestRename, onRequestSharingSettings }) {
  const auth = useContext(AuthContext);
  const officeUiTheme = useTheme().palette.mode === 'dark' ? 'theme-dark' : 'theme-light';
  // Read at request time: a mid-session theme switch must reach the next config
  // fetch even though the session effect does not restart for it.
  const officeUiThemeRef = useRef(officeUiTheme);
  officeUiThemeRef.current = officeUiTheme;
  const accountKey = String(auth?.user?.id ?? auth?.user?.username ?? '');
  const hostRef = useRef(null);
  const actions = useRef({});
  const callbacks = useRef({});
  callbacks.current = { onConfig, onError, onStatusChange, onRequestClose, onTitleChange, onRequestHistory, onRequestRename, onRequestSharingSettings };
  const permissions = useRef({});
  permissions.current = { rename: auth?.hasPermission?.('my_files.write') === true, share: auth?.hasPermission?.('my_files.share') === true };
  const initialCompareRef = useRef(initialCompare);
  initialCompareRef.current = initialCompare;
  // Version ids already sent to the live editor: a repeated ?compare= must not restart it.
  const appliedCompareRef = useRef('');
  const [status, setStatus] = useState(initialStatus);
  const [restart, setRestart] = useState(0);
  const [discardAction, setDiscardAction] = useState(null);
  // View-role fallback: the backend refuses editing-session credentials to viewers
  // (mixed-permission sessions are the changesError mechanism). When the initial open
  // is refused with 403 the surface degrades to the isolated read-only viewer instead
  // of an error - the user asked to see the document, and viewing is what their role allows.
  const [viewSession, setViewSession] = useState(null);

  useEffect(() => { callbacks.current.onStatusChange?.(status); }, [status]);

  useEffect(() => {
    const timingId = ++nextTimingId;
    const startedAt = performance.now();
    let editorStartedAt = startedAt;
    let appMeasured = false;
    let documentMeasured = false;
    // Local browser diagnostics only: no file IDs, titles, URLs, tokens or content.
    const measure = (stage, start) => {
      try {
        const name = `hub.office.${stage}`;
        if (performance.getEntriesByName(name).length >= 100) performance.clearMeasures(name);
        performance.measure(name, { start, end: performance.now(), detail: { load: timingId } });
      } catch { /* Diagnostics must never interrupt the editor. */ }
    };
    let disposed = false;
    let editor = null;
    let currentConfig = null;
    let currentCapabilities = {};
    // setRevisedFile opens the built-in comparison view on the live editor: the signed
    // revised-file object comes from HUB so Document Server fetches the version itself.
    const startCompare = (versionId) => {
      if (disposed || terminal || !editor) return false;
      appliedCompareRef.current = String(versionId || '');
      Promise.resolve()
        .then(() => myFilesOfficeAPI.compareVersion(fileId, versionId))
        .then((file) => {
          if (disposed || terminal || !editor) return;
          try { editor.setRevisedFile?.(file); } catch { /* The SDK ignored the revised file. */ }
        })
        .catch((error) => {
          if (disposed || terminal) return;
          const code = error?.response?.status;
          update({ warning: code === 404
            ? 'Версия для сравнения не найдена: у файла ещё нет сохранённых версий.'
            : 'Не удалось запустить сравнение версий.' });
        });
      return true;
    };
    let currentPublicPath = '';
    let inFlight = false;
    let terminal = false;
    let dirty = false;
    let hadChanges = false;
    let refreshRequested = false;
    let retryTimer = null;
    let readyTimer = null;
    let closeFallbackTimer = null;
    let controller = null;
    let attempt = 0;
    let frameReady = false;
    let documentReady = false;
    let checkpointMs = 0;
    let checkpointTimer = null;
    let checkpointInFlight = false;
    let unsaved = false;
    let presenceTimer = null;
    let presenceInFlight = false;
    // Network-recovery reliability layer.
    let connection = '';                // last editor-reported protocol state
    let lastDisconnectAt = 0;           // when the most recent disconnect started (user-facing detail)
    let dirtySince = 0;                 // timestamp of the current unbroken dirty stretch
    let dirtyWatchTimer = null;
    let syncProvenThisEpoch = false;    // a full dirty->clean cycle completed since last reconnect
    let refreshDeadSince = 0;           // when the same-key refresh retry loop started
    let recoveryMode = false;           // terminal recovery UX reached; retries stopped
    let protocolDownSince = 0;          // continuous outage start (disconnected/reconnecting)
    let shieldTimer = null;             // pending grace-expiry check
    let copyModeTimer = null;           // copy-out self-re-engagement
    const update = (patch) => { if (!disposed) setStatus((previous) => ({ ...previous, ...patch })); };
    setStatus(initialStatus());
    setDiscardAction(null);
    // A fresh session attempt decides anew what the role allows: a stale viewer
    // fallback must never mask a config that now succeeds (role upgraded to comment/edit),
    // and the editing host must be back in the DOM before the SDK mounts into it.
    setViewSession(null);

    const denyEditing = () => {
      try { editor?.denyEditingRights?.('Права доступа к документу изменились.'); } catch { /* retain the document */ }
    };
    const block = (message) => {
      terminal = true;
      clearTimeout(retryTimer);
      denyEditing();
      update({ phase: 'blocked', busy: false, message });
    };
    const schedule = (kind, delay) => {
      if (disposed || terminal || recoveryMode || retryTimer !== null) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void request(kind);
      }, delay);
    };
    const waitForChanges = () => update({
      phase: 'refreshing', busy: false,
      message: 'Есть неотправленные изменения. Дождёмся их передачи, прежде чем обновлять версию.',
    });
    // --- Network-recovery reliability helpers ---------------------------------
    // Derivation rule (owner spec): a successful reconnect, HTTP request, websocket
    // recovery or another user's version NEVER prove synchronization. Proof is a
    // completed dirty->clean cycle of THIS client's changes in the current connection
    // epoch. Until then the honest state is at best 'unverified'.
    // --- input shield ------------------------------------------------------
    // The shield is the integrator-side input gate: upstream exposes no lock API an
    // integrator can invoke (asc_setRestriction cannot override OnlySignatures - sdkjs
    // source-verified), so blocking is enforced in the HUB chrome layer. What it must
    // never do: destroy the editor instance (its visible content may be the only copy
    // of unsynced work) or block input during states where typing can still sync.
    const setShield = (blocked, reason) => {
      update({ inputBlocked: blocked, inputBlockReason: blocked ? reason : '', copyModeUntil: blocked ? 0 : undefined });
    };
    const clearShieldTimer = () => { clearTimeout(shieldTimer); shieldTimer = null; };
    const engageRecoveryShield = () => {
      clearShieldTimer();
      copyModeExpire();
      setShield(true, 'recovery');
    };
    const graceExpired = () => {
      shieldTimer = null;
      if (disposed || terminal) return;
      if (connection === 'disconnected' || connection === 'reconnecting') {
        setShield(true, 'disconnected');
      }
    };
    const noteProtocolDown = () => {
      if (!protocolDownSince) {
        protocolDownSince = Date.now();
        clearShieldTimer();
        shieldTimer = setTimeout(graceExpired, DISCONNECT_SHIELD_GRACE_MS);
      }
    };
    const noteProtocolUp = () => {
      protocolDownSince = 0;
      clearShieldTimer();
      // A restored connection unblocks input immediately: the sync proof gate is
      // separate (syncState) and must not keep the user locked out of the editor.
      setShield(false, '');
    };
    const copyModeExpire = () => {
      clearTimeout(copyModeTimer);
      copyModeTimer = null;
      update({ copyModeUntil: 0 });
    };
    const enableCopyMode = () => {
      if (disposed || terminal) return;
      clearTimeout(copyModeTimer);
      const until = Date.now() + COPY_MODE_MS;
      copyModeTimer = setTimeout(copyModeExpire, COPY_MODE_MS);
      update({ copyModeUntil: until });
    };

    const pushSyncState = () => {
      if (disposed || recoveryMode) return;
      let syncState = 'synced';
      if (connection === 'disconnected') syncState = 'disconnected';
      else if (connection === 'reconnecting') syncState = 'reconnecting';
      else if (dirty) syncState = 'pending';
      else if (!syncProvenThisEpoch && hadChanges) syncState = 'unverified';
      else if (!syncProvenThisEpoch && lastDisconnectAt) syncState = 'unverified';
      else if (refreshRequested) syncState = 'unverified';
      update({
        connection,
        syncState,
        syncUnverifiedSince: syncState === 'unverified' ? (lastDisconnectAt || Date.now()) : 0,
      });
    };
    const enterRecovery = (reason) => {
      if (disposed || terminal || recoveryMode) return;
      recoveryMode = true;
      // Automatic retry machinery stops here: the user owns the next step. The editor
      // instance is deliberately retained alive - its visible content may be the only
      // copy of unsynced work, and destroying it would complete the loss we are
      // protecting against.
      clearTimeout(retryTimer);
      retryTimer = null;
      engageRecoveryShield();
      update({
        phase: 'refreshing', busy: false,
        recoveryReason: reason,
        syncState: 'recovery',
        message: 'Синхронизация с сервером редактора потеряна и не восстановилась автоматически. '
          + 'Новые правки могут не сохраняться — не продолжайте важную работу в этом окне. '
          + 'Скопируйте важное содержимое документа (например, в другой файл), затем переоткройте документ.',
      });
    };
    const clearDirtyWatch = () => {
      if (dirtyWatchTimer !== null) { clearTimeout(dirtyWatchTimer); dirtyWatchTimer = null; }
    };
    const armDirtyWatch = () => {
      clearDirtyWatch();
      if (!dirtySince) return;
      const elapsed = Date.now() - dirtySince;
      // The zombie signature is dirty-stuck WHILE the editor claims connectivity.
      // During a reported disconnect a stuck dirty flag is expected and already
      // surfaced through the connection state - it is not evidence of a dead sync.
      const claimsConnectivity = connection === 'connected';
      if (elapsed >= DIRTY_DEAD_MS && claimsConnectivity) {
        enterRecovery('sync-dead');
        return;
      }
      if (elapsed >= DIRTY_WARN_MS) pushSyncState();
      dirtyWatchTimer = setTimeout(armDirtyWatch, 1000);
    };
    const noteDirty = (isDirty) => {
      if (isDirty) {
        if (!dirtySince) { dirtySince = Date.now(); armDirtyWatch(); }
      } else {
        if (dirtySince) {
          // A dirty stretch completed: the strongest proof of sync this protocol offers.
          // It is only meaningful inside a connected epoch - a false that arrives while
          // disconnected/reconnecting is the editor resetting state, not a sync.
          if (connection === 'connected' || connection === '') syncProvenThisEpoch = true;
          dirtySince = 0;
          clearDirtyWatch();
        }
      }
      pushSyncState();
    };
    const noteConnection = (state) => {
      if (disposed || terminal) return;
      if (state === 'disconnected') {
        if (connection !== 'disconnected') {
          lastDisconnectAt = Date.now();
          // A new disconnect invalidates every earlier proof: the session may be dead
          // server-side even if the transport comes back.
          syncProvenThisEpoch = false;
        }
        noteProtocolDown();
      } else if (state === 'reconnecting') {
        noteProtocolDown();
      } else if (state === 'connected') {
        noteProtocolUp();
      } else if (state === 'connected') {
        // Transport is back. This is NOT synchronization: restore may be rejected
        // server-side, the refresh path may deadlock, or the session may be a zombie.
        // Stay unverified until a dirty cycle or a clean document state proves otherwise.
        if (connection === 'disconnected' || connection === 'reconnecting') {
          syncProvenThisEpoch = false;
        }
      }
      connection = state;
      pushSyncState();
    };
    // --- end reliability helpers ----------------------------------------------
    const events = {
      onAppReady: () => {
        if (disposed || terminal) return;
        if (!appMeasured) { measure('frame', editorStartedAt); appMeasured = true; }
        frameReady = true;
        update({ frameReady: true, phase: refreshRequested ? 'refreshing' : 'opening' });
      },
      onDocumentReady: () => {
        if (disposed || terminal) return;
        if (!documentMeasured) {
          measure('document', editorStartedAt);
          measure('total', startedAt);
          documentMeasured = true;
        }
        documentReady = true;
        clearTimeout(readyTimer);
        frameReady = true;
        update({ frameReady: true, phase: refreshRequested ? 'refreshing' : 'ready', warning: '' });
        pollPresence();
        const pendingCompare = String(initialCompareRef.current || '');
        if (pendingCompare && pendingCompare !== appliedCompareRef.current) startCompare(pendingCompare);
      },
      onRequestCompareFile: () => { if (!disposed && !terminal) startCompare('latest'); },
      onUserActionRequired: () => {
        if (disposed || terminal) return;
        frameReady = true;
        update({ frameReady: true, phase: 'action-required' });
      },
      onDocumentStateChange: (event) => {
        if (disposed || typeof event?.data !== 'boolean') return;
        dirty = event.data;
        hadChanges ||= dirty;
        unsaved ||= dirty;
        update({ save: dirty ? 'dirty' : hadChanges ? 'submitted' : 'clean', ...(!dirty && hadChanges ? { savedAt: Date.now() } : {}) });
        noteDirty(dirty);
        if (!dirty && refreshRequested && !terminal) schedule('refresh', 0);
      },
      onInfo: (event) => {
        // The editor's own transport report. Values observed in protocol captures:
        // {mode, connection:'connected'} at open, then {connection:'disconnected'|
        // 'reconnecting'|'connected'} around network events. This is the only timely
        // and truthful connection signal the integration layer can get - unlike
        // navigator.onLine it fires even when the failure is upstream of the browser.
        if (disposed) return;
        const state = typeof event?.data?.connection === 'string' ? event.data.connection : '';
        if (state) noteConnection(state);
      },
      onRequestRefreshFile: () => {
        if (disposed || terminal) return;
        refreshRequested = true;
        if (!refreshDeadSince) refreshDeadSince = Date.now();
        pushSyncState();
        if (dirty) return waitForChanges();
        update({ phase: 'refreshing', message: 'Восстанавливаем документ через HUB…' });
        if (!inFlight) schedule('refresh', 0);
      },
      onRequestClose: () => {
        clearTimeout(closeFallbackTimer);
        closeFallbackTimer = null;
        if (!disposed) callbacks.current.onRequestClose?.();
      },
      onMetaChange: (event) => {
        if (disposed || terminal || typeof event?.data?.title !== 'string') return;
        const title = event.data.title.trim();
        if (title && title.length <= 255) callbacks.current.onTitleChange?.(title);
      },
      onWarning: () => update({ warning: 'Редактор сообщил о проблеме. Проверьте сообщение внутри документа.' }),
      onError: () => {
        if (disposed || terminal) return;
        clearTimeout(readyTimer);
        terminal = true;
        clearTimeout(retryTimer);
        const message = 'Не удалось продолжить работу в редакторе. Сохраните доступные правки перед повторным открытием.';
        update({ phase: 'error', frameReady: true, message, busy: false });
        callbacks.current.onError?.(message);
      },
    };

    async function request(kind) {
      if (disposed || terminal || inFlight) return;
      if (navigator.onLine === false) { update({ offline: true }); return; }
      if (kind === 'refresh' && dirty) { waitForChanges(); return; }
      inFlight = true;
      controller = new AbortController();
      update({ busy: true });
      // The DocsAPI script is shared across documents: start fetching it while the config is in flight.
      const hintedPath = kind === 'initial' ? officePublicPathHint() : '';
      if (hintedPath) loadDocsApi(hintedPath).catch(() => {});
      try {
        const configStartedAt = performance.now();
        const payload = await myFilesOfficeAPI.getEditorConfig(fileId, { signal: controller.signal, uiTheme: officeUiThemeRef.current });
        if (kind === 'initial') checkpointMs = Math.max(0, Number(payload.checkpoint_interval_sec) * 1000 || 0);
        const { config, public_path: publicPath } = payload;
        rememberOfficePublicPath(publicPath);
        const capabilities = { canRename: payload.can_rename === true, canManageAccess: payload.can_manage_access === true, canViewHistory: payload.can_view_history === true,
          nativeChrome: config?.editorConfig?.customization?.close?.visible === true };
        if (disposed || terminal) return;
        if (kind === 'initial') measure('config', configStartedAt);
        if (accountKey && String(config?.editorConfig?.user?.id ?? '') !== accountKey) {
          block('Учётная запись изменилась. Откройте документ заново под нужным пользователем.');
          return;
        }
        currentCapabilities = capabilities;
        if (kind === 'refresh') {
          const oldUser = String(currentConfig?.editorConfig?.user?.id ?? '');
          const newUser = String(config?.editorConfig?.user?.id ?? '');
          if (!newUser || newUser !== oldUser || (accountKey && newUser !== accountKey)) {
            block('Учётная запись изменилась. Откройте документ заново под нужным пользователем.');
            return;
          }
          if (publicPath !== currentPublicPath || config?.documentType !== currentConfig?.documentType) {
            block('Параметры документа изменились. Откройте его заново.');
            return;
          }
          if (typeof config?.document?.key !== 'string' || !config.document.key || typeof config?.token !== 'string' || !config.token) {
            block('HUB не передал полную конфигурацию документа. Автоматическое обновление остановлено; текущее окно сохранено.');
            return;
          }
          const oldRights = currentConfig.document.permissions || {};
          const newRights = config.document.permissions || {};
          const lostWriteAccess = (oldRights.edit === true && newRights.edit !== true)
            || (oldRights.comment === true && newRights.comment !== true);
          if (lostWriteAccess) {
            callbacks.current.onConfig?.(config, capabilities);
            // refreshFile reuses the SDK's original permission/mode settings. A new role requires a fresh editor.
            block('Права редактирования изменились. Для работы с новой ролью переоткройте документ. Текущее окно сохранено для просмотра и копирования правок.');
            return;
          }
          callbacks.current.onConfig?.(config, capabilities);
          if (dirty) { waitForChanges(); return; }
          if (config.document.key === currentConfig.document.key) {
            // The portal only receives document state at checkpoint/final-save time,
            // so the key cannot rotate faster than the checkpoint interval even in
            // healthy active co-editing. Beyond one interval plus margin the wait is
            // the observed production deadlock: without a checkpoint (solo editing,
            // paused co-editing, dead session) the key will NEVER change, and the
            // user must recover explicitly instead of watching an infinite banner.
            if (!refreshDeadSince) refreshDeadSince = Date.now();
            const deadline = (checkpointMs || REFRESH_DEAD_FALLBACK_MS) + REFRESH_DEAD_MARGIN_MS;
            if (Date.now() - refreshDeadSince >= deadline) {
              enterRecovery('refresh-key-stuck');
              return;
            }
            update({ phase: 'refreshing', message: 'Ждём сохранения новой версии в HUB. Повторим автоматически.' });
            schedule('refresh', retryDelay(attempt++));
            return;
          }
          if (typeof editor?.refreshFile !== 'function') {
            block('Для обновления версии нужно переоткрыть документ. Сначала сохраните доступные правки.');
            return;
          }
          const previousConfig = currentConfig;
          currentConfig = config;
          refreshRequested = false;
          refreshDeadSince = 0;
          try {
            editor.refreshFile(config);
          } catch (error) {
            // A failed SDK call did not apply this version; retry it rather than
            // waiting forever for a newer HUB key while the iframe stays old.
            currentConfig = previousConfig;
            refreshRequested = true;
            throw error;
          }
          // SDK callbacks can report a fatal error synchronously during refresh.
          if (disposed || terminal) return;
          attempt = 0;
          // refreshFile does not reload the document: another onDocumentReady is not guaranteed.
          // A completed refresh re-establishes the document from server state: everything
          // visible IS the server truth, so sync is genuinely proven for this epoch.
          syncProvenThisEpoch = true;
          pushSyncState();
          update({ phase: documentReady ? 'ready' : 'opening', message: '', warning: '' });
          return;
        }
        // The refresh path refuses to patch a live editor without key/token;
        // a first open with an incomplete config must fail just as visibly.
        if (typeof config?.document?.key !== 'string' || !config.document.key || typeof config?.token !== 'string' || !config.token) {
          terminal = true;
          const message = 'HUB не передал полную конфигурацию документа. Попробуйте открыть его заново.';
          update({ phase: 'error', frameReady: true, message, busy: false });
          callbacks.current.onError?.(message);
          return;
        }
        const sdkStartedAt = performance.now();
        await loadDocsApi(publicPath);
        if (disposed || !hostRef.current) return;
        measure('sdk', sdkStartedAt);
        currentConfig = config;
        currentPublicPath = publicPath;
        update({ docType: String(config?.documentType || '') });
        const target = document.createElement('div');
        target.id = `office-editor-${fileId}`;
        hostRef.current.replaceChildren(target);
        callbacks.current.onConfig?.(config, capabilities);
        try {
          editorStartedAt = performance.now();
          resetOfficeZoomPreferences();
          editor = new window.DocsAPI.DocEditor(target.id, { ...config, width: '100%', height: '100%', events: {
            ...events,
            ...(capabilities.canViewHistory ? { onRequestHistory: () => { if (!disposed && !terminal) callbacks.current.onRequestHistory?.(); } } : {}),
            ...(capabilities.canRename && permissions.current.rename ? { onRequestRename: event => {
              if (!disposed && !terminal && currentCapabilities.canRename && permissions.current.rename && typeof event?.data === 'string') callbacks.current.onRequestRename?.(event.data);
            } } : {}),
            ...(capabilities.canManageAccess && permissions.current.share ? { onRequestSharingSettings: () => {
              if (!disposed && !terminal && currentCapabilities.canManageAccess && permissions.current.share) callbacks.current.onRequestSharingSettings?.();
            } } : {}),
          } });
        } catch {
          terminal = true;
          update({ phase: 'error', frameReady: true, message: 'Не удалось открыть документ в редакторе. Попробуйте открыть его заново.' });
          return;
        }
        update({ hasEditor: true, ...(terminal ? {} : { message: '' }) });
        if (checkpointMs > 0 && checkpointTimer === null) checkpointTimer = setInterval(checkpoint, checkpointMs);
        // Co-editors poll feeds the floating chip: shared sessions reach every open document type.
        if (supportsPresence(config) && presenceTimer === null) {
          presenceTimer = setInterval(pollPresence, 30000);
        }
        if (!terminal && !documentReady) readyTimer = setTimeout(() => update({
          frameReady: true, warning: 'Документ открывается дольше обычного. Окно сохранено; можно дождаться загрузки или переоткрыть его.',
        }), 60000);
        attempt = 0;
      } catch (error) {
        if (disposed || terminal || controller?.signal.aborted) return;
        if (!retryable(error)) {
          const code = error?.response?.status;
          const denied = [401, 403, 404, 410].includes(code);
          if (code === 403 && kind === 'initial') {
            // The backend refuses editing-session credentials to view-role users by
            // design. Before showing an error, try the surface their role actually
            // has: the isolated read-only viewer. A refresh-time 403 is NOT this case -
            // it means access changed mid-session and unsaved work may be at risk.
            try {
              const viewPayload = await myFilesOfficeAPI.getViewConfig(fileId, { signal: controller?.signal, uiTheme: officeUiThemeRef.current });
              if (disposed || terminal) return;
              terminal = true;
              clearTimeout(retryTimer);
              setViewSession({ config: viewPayload.config, publicPath: viewPayload.public_path, role: viewPayload.role });
              update({ phase: 'ready', frameReady: true, message: '', warning: '', busy: false });
              return;
            } catch (viewError) {
              if (disposed || terminal || controller?.signal.aborted) return;
              // The isolated surface refused too - the standard access error below is the truth.
            }
          }
          const message = code === 401 ? 'Сессия HUB завершена. Войдите снова, чтобы открыть документ.'
            : denied ? 'Доступ к документу изменён или файл больше недоступен. Автоматическое обновление остановлено.'
              : typeof error?.response?.data?.detail === 'string' ? error.response.data.detail : 'Не удалось открыть документ.';
          if (denied) block(message);
          else { terminal = true; update({ phase: 'error', frameReady: true, message }); }
          callbacks.current.onError?.(message);
          return;
        }
        update({
          phase: kind === 'refresh' ? 'refreshing' : 'loading',
          message: 'HUB или сервер редактора временно недоступен. Повторим автоматически.',
        });
        schedule(kind, retryDelay(attempt++, error));
      } finally {
        inFlight = false;
        update({ busy: false });
        if (refreshRequested && editor && !dirty && !terminal && retryTimer === null) schedule('refresh', 0);
      }
    }

    const online = () => {
      update({ offline: false });
      if (terminal) return;
      clearTimeout(retryTimer);
      retryTimer = null;
      if (!editor || refreshRequested) schedule(editor ? 'refresh' : 'initial', 0);
    };
    const offline = () => update({ offline: true });
    // Periodic forcesave keeps restorable versions appearing while the session is still open.
    // It waits for acknowledged changes (dirty is false) and ignores failures: the next tick retries.
    const checkpoint = () => {
      if (!unsaved || dirty || terminal || disposed || checkpointInFlight || navigator.onLine === false) return;
      checkpointInFlight = true;
      Promise.resolve()
        .then(() => myFilesOfficeAPI.requestCheckpoint(fileId))
        .then((outcome) => {
          if (outcome?.result === 'requested' || outcome?.result === 'no_changes') unsaved = false;
        })
        .catch(() => { /* A failed heartbeat simply retries on the next interval. */ })
        .finally(() => { checkpointInFlight = false; });
    };
    // Presence is advisory: failures are silent and retried on the next interval tick.
    const pollPresence = () => {
      if (disposed || terminal || presenceInFlight || !documentReady || navigator.onLine === false) return;
      if (!supportsPresence(currentConfig)) return;
      presenceInFlight = true;
      Promise.resolve()
        .then(() => myFilesOfficeAPI.getOfficePresence(fileId))
        .then((payload) => {
          if (disposed) return;
          const names = Array.isArray(payload?.others) ? payload.others.filter((name) => typeof name === 'string' && name) : [];
          update({ others: names, othersCount: Math.max(names.length, Number(payload?.others_count) || 0) });
        })
        .catch(() => {})
        .finally(() => { presenceInFlight = false; });
    };
    const visible = () => { if (document.visibilityState === 'visible' && navigator.onLine !== false && refreshRequested) online(); };
    const hidden = () => { if (document.visibilityState === 'hidden') checkpoint(); };
    const checkClose = (event) => { if (dirty) event.preventDefault(); };
    const beforeUnload = (event) => {
      if (!dirty) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('hub:before-close', checkClose);
    document.addEventListener('visibilitychange', visible);
    document.addEventListener('visibilitychange', hidden);
    actions.current = {
      sharingSettings: settings => {
        if (disposed || terminal || !currentCapabilities.canManageAccess || !permissions.current.share) return;
        try { editor?.setSharingSettings?.(settings); } catch { /* HUB already confirmed the access change. */ }
      },
      compare: startCompare,
      copyMode: enableCopyMode,
      retry: () => {
        if (terminal || inFlight) return;
        clearTimeout(retryTimer);
        retryTimer = null;
        schedule(editor ? 'refresh' : 'initial', 0);
      },
      reopen: () => {
        if (hadChanges || dirty) setDiscardAction('reopen');
        else setRestart((value) => value + 1);
      },
      close: () => {
        if (editor && frameReady && typeof editor.requestClose === 'function') {
          // Упавший iframe DocSpace может не ответить на requestClose() —
          // локальный fallback, иначе закрытие виснет навсегда (FE-0110).
          clearTimeout(closeFallbackTimer);
          closeFallbackTimer = setTimeout(() => {
            closeFallbackTimer = null;
            if (disposed) return;
            if (dirty || unsaved) setDiscardAction('close');
            else callbacks.current.onRequestClose?.();
          }, 6000);
          try {
            editor.requestClose();
          } catch {
            clearTimeout(closeFallbackTimer);
            closeFallbackTimer = null;
            if (dirty) setDiscardAction('close');
            else callbacks.current.onRequestClose?.();
          }
        }
        else if (dirty) setDiscardAction('close');
        else callbacks.current.onRequestClose?.();
      },
    };
    void request('initial');
    return () => {
      disposed = true;
      controller?.abort();
      clearTimeout(retryTimer);
      clearTimeout(readyTimer);
      clearTimeout(closeFallbackTimer);
      clearInterval(checkpointTimer);
      clearInterval(presenceTimer);
      clearDirtyWatch();
      clearShieldTimer();
      clearTimeout(copyModeTimer);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('hub:before-close', checkClose);
      document.removeEventListener('visibilitychange', visible);
      document.removeEventListener('visibilitychange', hidden);
      actions.current = {};
      try { editor?.destroyEditor?.(); } catch { /* the frame may already be removed */ }
    };
  }, [fileId, accountKey, restart]);

  // A repeated ?compare= deep-link for the already open document reaches the
  // live editor instead of being swallowed by the one-shot open path.
  useEffect(() => {
    const versionId = String(initialCompare || '');
    if (!versionId || versionId === appliedCompareRef.current) return;
    actions.current.compare?.(versionId);
  }, [initialCompare]);

  const requestClose = useCallback(() => actions.current.close?.(), []);
  const retry = useCallback(() => actions.current.retry?.(), []);
  const reopen = useCallback(() => actions.current.reopen?.(), []);
  const setSharingSettings = useCallback(settings => actions.current.sharingSettings?.(settings), []);
  const startCompare = useCallback(versionId => actions.current.compare?.(versionId), []);
  const enableCopyMode = useCallback(() => actions.current.copyMode?.(), []);
  const cancelDiscard = useCallback(() => setDiscardAction(null), []);
  const confirmDiscard = () => {
    const action = discardAction;
    setDiscardAction(null);
    if (action === 'close') callbacks.current.onRequestClose?.();
    else if (action === 'reopen') setRestart((value) => value + 1);
  };
  return { hostRef, status, viewSession, requestClose, retry, reopen, discardAction, cancelDiscard, confirmDiscard, setSharingSettings, startCompare, enableCopyMode };
}

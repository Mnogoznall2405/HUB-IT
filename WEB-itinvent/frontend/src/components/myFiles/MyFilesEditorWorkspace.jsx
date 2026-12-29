import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Box, Button, IconButton, Stack, Tab, Tabs, Tooltip, Typography } from '@mui/material';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import HistoryRoundedIcon from '@mui/icons-material/HistoryRounded';
import { TourButton } from '../tours/TourProvider';
import AuthContext from '../../contexts/AuthContext';
import {
  DESKTOP_CAPABILITIES_CHANGED_EVENT,
  DESKTOP_WORKSPACE_CHROME_CAPABILITY,
  DESKTOP_WORKSPACE_CHROME_STATUS_CAPABILITY,
  DESKTOP_WORKSPACE_CHROME_COMMAND_EVENT,
  isDesktopCapabilityAvailable,
  syncDesktopWorkspaceChrome,
} from '../../lib/desktopBridge';
import MyFilesEditorShell from './MyFilesEditorShell';

const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const sameStatus = (a, b) => ['phase', 'save', 'offline', 'frameReady', 'busy', 'message', 'warning', 'othersCount', 'docType', 'savedAt'].every(key => a?.[key] === b?.[key])
  && (Array.isArray(a?.others) ? a.others : []).join('\u0000') === (Array.isArray(b?.others) ? b.others : []).join('\u0000');

/** A workspace belongs to one account; documents are never carried into the next account. */
export default function MyFilesEditorWorkspace(props) {
  const auth = useContext(AuthContext);
  const account = String(auth?.user?.id ?? auth?.user?.username ?? '');
  return <DocumentWorkspace key={account} {...props} />;
}

function DocumentWorkspace({ fileId, compareVersion = '', requestKey, onActiveDocumentChange, onCloseLast, onTitle, onDownload }) {
  const [workspace, setWorkspace] = useState(() => ({
    documents: validId(fileId) ? [{ id: fileId, title: '', status: {} }] : [],
    activeId: validId(fileId) ? fileId : '',
  }));
  const [nativeChrome, setNativeChrome] = useState(() => isDesktopCapabilityAvailable(DESKTOP_WORKSPACE_CHROME_CAPABILITY));
  const [nativeStatus, setNativeStatus] = useState(() => isDesktopCapabilityAvailable(DESKTOP_WORKSPACE_CHROME_STATUS_CAPABILITY));
  const current = useRef(workspace);
  const editors = useRef(new Map());
  const closeFrame = useRef(null);
  const callbacks = useRef({});
  const nativeChromeRef = useRef(nativeChrome);
  callbacks.current = { onActiveDocumentChange, onCloseLast, onTitle, onDownload };
  nativeChromeRef.current = nativeChrome;

  const update = useCallback(change => {
    const next = change(current.current);
    if (next !== current.current) { current.current = next; setWorkspace(next); }
  }, []);

  useEffect(() => {
    if (!validId(fileId)) return;
    update(previous => {
      if (previous.activeId === fileId && previous.documents.some(item => item.id === fileId)) return previous;
      return { activeId: fileId, documents: previous.documents.some(item => item.id === fileId)
        ? previous.documents : [...previous.documents, { id: fileId, title: '', status: {} }] };
    });
  }, [fileId, requestKey, update]);
  useEffect(() => () => { if (closeFrame.current !== null) cancelAnimationFrame(closeFrame.current); }, []);

  const activate = useCallback(id => {
    if (!current.current.documents.some(item => item.id === id)) return;
    update(previous => previous.activeId === id ? previous : { ...previous, activeId: id });
    callbacks.current.onActiveDocumentChange?.(id);
  }, [update]);

  const requestClose = useCallback(id => {
    activate(id);
    if (closeFrame.current !== null) cancelAnimationFrame(closeFrame.current);
    // Show the document before asking its SDK, so its confirmation remains visible.
    closeFrame.current = requestAnimationFrame(() => {
      closeFrame.current = null;
      if (current.current.activeId === id) editors.current.get(id)?.requestDocumentClose();
    });
  }, [activate]);

  const remove = useCallback(id => {
    const previous = current.current;
    const index = previous.documents.findIndex(item => item.id === id);
    if (index < 0) return;
    const documents = previous.documents.filter(item => item.id !== id);
    const activeId = previous.activeId === id ? (documents[Math.min(index, documents.length - 1)]?.id || '') : previous.activeId;
    update(() => ({ documents, activeId }));
    if (!documents.length) callbacks.current.onCloseLast?.();
    else if (activeId !== previous.activeId) callbacks.current.onActiveDocumentChange?.(activeId);
  }, [update]);

  const rename = useCallback((id, title) => {
    update(previous => previous.documents.some(item => item.id === id && item.title !== title)
      ? { ...previous, documents: previous.documents.map(item => item.id === id ? { ...item, title } : item) } : previous);
  }, [update]);
  const status = useCallback((id, value) => {
    update(previous => previous.documents.some(item => item.id === id && !sameStatus(item.status, value))
      ? { ...previous, documents: previous.documents.map(item => item.id === id ? { ...item, status: value } : item) } : previous);
  }, [update]);

  const active = workspace.documents.find(item => item.id === workspace.activeId);
  useEffect(() => { callbacks.current.onTitle?.(active?.title || 'Документы'); }, [active?.id, active?.title]);

  // The second Desktop window advertises workspace-chrome and draws the tab strip natively.
  useEffect(() => {
    const onCapabilities = () => {
      setNativeChrome(isDesktopCapabilityAvailable(DESKTOP_WORKSPACE_CHROME_CAPABILITY));
      setNativeStatus(isDesktopCapabilityAvailable(DESKTOP_WORKSPACE_CHROME_STATUS_CAPABILITY));
    };
    window.addEventListener(DESKTOP_CAPABILITIES_CHANGED_EVENT, onCapabilities);
    return () => window.removeEventListener(DESKTOP_CAPABILITIES_CHANGED_EVENT, onCapabilities);
  }, []);

  const historyEnabled = Boolean(active?.status?.frameReady) && !active?.status?.offline && active?.status?.phase !== 'blocked';
  const activeStatus = active?.status;
  const editorStatus = useMemo(() => (activeStatus ? {
    save: ['clean', 'dirty', 'submitted'].includes(activeStatus.save) ? activeStatus.save : 'clean',
    phase: typeof activeStatus.phase === 'string' ? activeStatus.phase : '',
    offline: activeStatus.offline === true,
    busy: activeStatus.busy === true,
    savedAt: Number(activeStatus.savedAt) || 0,
    othersCount: Math.max(0, Number(activeStatus.othersCount) || 0),
    others: Array.isArray(activeStatus.others) ? activeStatus.others.filter(name => typeof name === 'string') : [],
    docType: typeof activeStatus.docType === 'string' ? activeStatus.docType : '',
    message: typeof activeStatus.message === 'string' ? activeStatus.message : '',
    warning: typeof activeStatus.warning === 'string' ? activeStatus.warning : '',
  } : undefined), [activeStatus]);
  useEffect(() => {
    if (!nativeChrome) return;
    syncDesktopWorkspaceChrome({
      documents: workspace.documents.map((item, index) => ({
        id: item.id,
        title: item.title || `Документ ${index + 1}`,
        dirty: item.status?.save === 'dirty',
      })),
      activeId: workspace.activeId || '',
      history: historyEnabled,
      status: editorStatus,
    });
  }, [nativeChrome, workspace, historyEnabled, editorStatus]);
  useEffect(() => () => {
    if (nativeChromeRef.current) {
      syncDesktopWorkspaceChrome({ documents: [], activeId: '', history: false });
    }
  }, []);

  // Native strip actions reuse the same handlers as the in-page tabs.
  useEffect(() => {
    if (!nativeChrome) return undefined;
    const onCommand = (event) => {
      const { command, id } = event?.detail || {};
      if (command === 'activate') activate(id);
      else if (command === 'close') requestClose(id);
      else if (command === 'history') {
        const status = current.current.documents.find(item => item.id === current.current.activeId)?.status;
        if (status?.frameReady && !status.offline && status.phase !== 'blocked') {
          editors.current.get(current.current.activeId)?.openHistory();
        }
      }
    };
    window.addEventListener(DESKTOP_WORKSPACE_CHROME_COMMAND_EVENT, onCommand);
    return () => window.removeEventListener(DESKTOP_WORKSPACE_CHROME_COMMAND_EVENT, onCommand);
  }, [nativeChrome, activate, requestClose]);

  return <Box component="main" aria-label="Открытые документы" sx={{
    display: 'flex', flexDirection: 'column', height: '100dvh', minWidth: 0, bgcolor: 'background.paper',
    boxSizing: 'border-box', pt: 'env(safe-area-inset-top, 0px)', pb: 'env(safe-area-inset-bottom, 0px)',
  }}>
    {nativeChrome ? <TourButton placement="edge" /> : <Stack direction="row" alignItems="center" sx={{ flexShrink: 0, minWidth: 0, borderBottom: 1, borderColor: 'divider' }}>
      <Tabs value={workspace.activeId || false} onChange={(_, id) => activate(id)} aria-label="Документы"
        variant="scrollable" scrollButtons="auto" allowScrollButtonsMobile selectionFollowsFocus
        sx={{ flex: 1, minWidth: 0, minHeight: { xs: 44, sm: 36 }, '& .MuiTab-root': { minHeight: { xs: 44, sm: 36 }, py: 0.25, px: 1.25, minWidth: 120, maxWidth: 280, textTransform: 'none' } }}>
        {workspace.documents.map((item, index) => <Tab key={item.id} component="div" value={item.id}
          id={`document-tab-${item.id}`} aria-controls={`document-panel-${item.id}`}
          onKeyDown={event => { if (event.key === 'Delete' && event.target === event.currentTarget) { event.preventDefault(); requestClose(item.id); } }}
          label={<Stack component="span" direction="row" alignItems="center" sx={{ minWidth: 0, width: '100%' }}>
            {item.status.save === 'dirty' ? <Box component="span" aria-label="Есть неотправленные правки" sx={{ width: 6, height: 6, mr: 0.75, borderRadius: '50%', bgcolor: 'warning.main', flexShrink: 0 }} /> : null}
            <Typography component="span" variant="body2" noWrap title={item.title || `Документ ${index + 1}`} sx={{ flex: 1, minWidth: 0 }}>{item.title || `Документ ${index + 1}`}</Typography>
            <Tooltip title="Закрыть документ">
              <IconButton component="button" size="small" tabIndex={-1} aria-label={`Закрыть документ «${item.title || `Документ ${index + 1}`}»`}
                onClick={event => { event.stopPropagation(); requestClose(item.id); }} sx={{ ml: 0.5, width: { xs: 44, sm: 28 }, height: { xs: 44, sm: 28 }, color: 'text.secondary' }}>
                <CloseRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Stack>} />)}
      </Tabs>
      <TourButton placement="toolbar" />
      <Tooltip title="История версий и авторов. Правки сохраняются в историю автоматически каждые пару минут, при Ctrl+S и при закрытии документа; у каждой версии указан автор.">
        <span><Button aria-label="История изменений документа" size="small" startIcon={<HistoryRoundedIcon fontSize="small" />}
          disabled={!active?.status?.frameReady || active.status.offline || active.status.phase === 'blocked'}
          onClick={() => editors.current.get(workspace.activeId)?.openHistory()}
          sx={{ color: 'text.primary', flexShrink: 0, minWidth: { xs: 44, sm: 96 }, height: { xs: 44, sm: 36 }, '& .MuiButton-startIcon': { mr: { xs: 0, sm: 0.75 }, ml: 0 } }}>
          <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>История</Box>
        </Button></span>
      </Tooltip>
    </Stack>}
    {!validId(fileId) ? <Alert severity="error">Некорректная ссылка на документ.</Alert> : null}
    <Box sx={{ flex: 1, minHeight: 0, position: 'relative' }}>
      {workspace.documents.map(item => {
        const selected = item.id === workspace.activeId;
        return <Box key={item.id} role="tabpanel" id={`document-panel-${item.id}`} aria-labelledby={`document-tab-${item.id}`}
          aria-hidden={!selected || undefined} {...(!selected ? { inert: '' } : {})}
          sx={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', visibility: selected ? 'visible' : 'hidden', zIndex: selected ? 1 : 0 }}>
          <MyFilesEditorShell ref={instance => { if (instance) editors.current.set(item.id, instance); else editors.current.delete(item.id); }}
            fileId={item.id} fileName={item.title || 'Документ'} active={selected} compareVersion={item.id === fileId ? compareVersion : ''}
            onClose={() => remove(item.id)} onTitle={title => rename(item.id, title)} onSessionState={value => status(item.id, value)}
            hideStatusStrip={nativeChrome && nativeStatus}
            onDownload={onDownload ? () => callbacks.current.onDownload?.(item.id) : undefined} />
        </Box>;
      })}
    </Box>
  </Box>;
}

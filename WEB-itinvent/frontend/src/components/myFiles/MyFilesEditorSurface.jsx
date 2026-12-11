import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogContentText,
  DialogTitle, Stack, TextField, Tooltip, Typography,
} from '@mui/material';
import GroupRoundedIcon from '@mui/icons-material/GroupRounded';
import CloudDoneRoundedIcon from '@mui/icons-material/CloudDoneRounded';
import useMyFilesEditorSession from './useMyFilesEditorSession';
import OfficeViewFrame from '../documentPreview/OfficeViewFrame';

const statusChipSx = {
  height: 22,
  flexShrink: 0,
  '& .MuiChip-label': { px: 0.65, fontSize: 12 },
  '& .MuiChip-deleteIcon': { fontSize: 15 },
};

/** The same live document surface serves the dialog, browser tab and Desktop workspace. */
const MyFilesEditorSurface = forwardRef(function MyFilesEditorSurface({
  fileId, initialCompare = '', onError, onConfig, onStatusChange, onRequestClose, onTitleChange, onRequestHistory, onRequestRename, onRequestSharingSettings, active = true, hideStatusStrip = false,
}, ref) {
  const session = useMyFilesEditorSession({ fileId, initialCompare, onError, onConfig, onStatusChange, onRequestClose, onTitleChange, onRequestHistory, onRequestRename, onRequestSharingSettings });
  const { status } = session;
  // The view-only surface has no save state, presence or co-editors to report.
  const stripHidden = hideStatusStrip || Boolean(session.viewSession);
  const editorBlocked = Boolean(status.inputBlocked) && !session.viewSession;
  const shieldButtonRef = useRef(null);
  const selectionFieldRef = useRef(null);
  const selectionSnapshot = useRef('');
  const activeRef = useRef(active);
  activeRef.current = active;
  const [selectionText, setSelectionText] = useState(null);
  useEffect(() => { if (!active) session.cancelDiscard(); }, [active, session.cancelDiscard]);
  useImperativeHandle(ref, () => ({ requestClose: session.requestClose, setSharingSettings: session.setSharingSettings,
    startCompare: session.startCompare,
    focus: () => (editorBlocked ? shieldButtonRef.current : session.hostRef.current?.querySelector('iframe'))?.focus(),
  }), [session.requestClose, session.setSharingSettings, session.startCompare, session.hostRef, editorBlocked]);
  const stopped = status.phase === 'blocked' || status.phase === 'error';
  const inRecovery = status.syncState === 'recovery';
  const protocolDown = status.syncState === 'disconnected' || status.syncState === 'reconnecting';
  const message = stopped || inRecovery ? status.message : status.offline || protocolDown
    ? 'Связь с сервером редактора потеряна. Не закрывайте документ: правки могут ещё не быть отправлены. '
      + 'Текст, который вы печатаете во время разрыва, редактор может не принимать — дождитесь восстановления соединения и подтверждения синхронизации.'
    : status.syncState === 'unverified' && !status.message
      ? 'Синхронизация правок после разрыва пока не подтверждена. Не закрывайте документ; если предупреждение не исчезает, скопируйте важное содержимое и переоткройте его.'
      : status.message || status.warning;
  const canRetry = !status.offline && !stopped && status.save !== 'dirty' && Boolean(status.message);
  const canReopen = !status.offline && status.hasEditor && (stopped || status.warning || status.phase === 'refreshing');
  const coeditors = Array.isArray(status.others) ? status.others.filter(Boolean) : [];
  const coeditorsSignature = coeditors.join(' ');
  const coeditorsTotal = Math.max(coeditors.length, Number(status.othersCount) || 0);
  const extraCoeditors = coeditorsTotal - Math.min(coeditors.length, 3);
  const coeditorsLabel = coeditors.slice(0, 3).join(', ') + (extraCoeditors > 0 ? ` и ещё ${extraCoeditors}` : '');
  const [dismissedCoeditors, setDismissedCoeditors] = useState('');
  const showCoeditors = Boolean(coeditorsSignature) && coeditorsSignature !== dismissedCoeditors;
  const isSpreadsheet = status.docType === 'cell';
  const syncedAt = status.save === 'submitted' && status.savedAt
    ? new Date(status.savedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    : '';
  // Reliability states take precedence over the legacy save chip: they are derived
  // from the editor protocol itself and never from reconnect/HTTP/version proxies.
  const saveLabel = inRecovery ? 'Требуется восстановление'
    : status.syncState === 'disconnected' ? 'Нет связи с редактором'
    : status.syncState === 'reconnecting' ? 'Восстанавливаем связь'
    : status.syncState === 'unverified' ? 'Синхронизация не подтверждена'
    : status.syncState === 'pending' ? 'Есть неотправленные правки'
    : status.offline ? 'Нет связи'
    : status.phase === 'blocked' ? 'Доступ изменён'
    : status.phase === 'error' ? 'Ошибка редактора'
    : status.phase === 'refreshing' ? 'Восстанавливаем документ'
    : status.save === 'dirty' ? 'Есть неотправленные правки'
    : status.save === 'submitted' ? (syncedAt ? `Синхронизировано ${syncedAt}` : 'Правки на сервере редактора')
    : status.phase === 'loading' ? 'Подключаем редактор'
    : status.phase === 'action-required' ? 'Требуется действие в редакторе'
    : status.phase === 'opening' ? 'Загружаем документ' : 'Редактор готов';
  const saveColor = inRecovery || status.phase === 'blocked' || status.phase === 'error' ? 'error'
    : status.offline || status.save === 'dirty' || status.syncState === 'pending'
      || status.syncState === 'disconnected' || status.syncState === 'reconnecting'
      || status.syncState === 'unverified' ? 'warning'
    : status.save === 'submitted' ? 'info' : 'default';
  // The success icon is only honest when synchronization is actually proven in the
  // current connection epoch - never after a bare reconnect.
  const showSyncedIcon = status.save === 'submitted' && !status.offline && !stopped
    && status.syncState !== 'unverified' && status.syncState !== 'recovery'
    && status.syncState !== 'disconnected' && status.syncState !== 'reconnecting'
    && status.syncState !== 'pending';
  const shieldActive = editorBlocked && status.phase !== 'blocked';
  useLayoutEffect(() => {
    const host = session.hostRef.current;
    if (!editorBlocked || !host) return undefined;
    const frame = host.querySelector('iframe');
    const moveFocus = activeRef.current && frame && document.activeElement === frame;
    selectionSnapshot.current = session.readBlockedSelection();
    let lockedRoot = null;
    const lockFrame = () => {
      const root = frame?.contentDocument?.documentElement;
      if (root && !root.hasAttribute('inert')) {
        lockedRoot = root;
        root.setAttribute('inert', '');
      }
    };
    // The embedded SDK can move focus inside its own document, even with an inert
    // frame host. Lock that root as well when the configured editor is same-origin.
    host.setAttribute('inert', '');
    lockFrame();
    frame?.addEventListener('load', lockFrame);
    if (moveFocus) shieldButtonRef.current?.focus();
    return () => {
      frame?.removeEventListener('load', lockFrame);
      lockedRoot?.removeAttribute('inert');
      host.removeAttribute('inert');
      selectionSnapshot.current = '';
      if (moveFocus && activeRef.current && document.activeElement === document.body) frame.focus();
    };
  }, [editorBlocked, session.hostRef, session.readBlockedSelection]);
  useEffect(() => { setSelectionText(null); }, [fileId, shieldActive]);
  useLayoutEffect(() => {
    if (selectionText) selectionFieldRef.current?.select();
  }, [selectionText]);

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      {message ? (
        <Alert
          severity={stopped || inRecovery ? 'error' : status.offline || status.warning || protocolDown || status.syncState === 'unverified' ? 'warning' : 'info'}
          role={stopped || inRecovery ? 'alert' : 'status'}
          aria-live={stopped || inRecovery ? 'assertive' : 'polite'}
          data-testid="my-files-office-recovery"
          sx={{ flexShrink: 0, borderRadius: 0, '& .MuiAlert-message': { width: '100%' } }}
        >
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ xs: 'flex-start', sm: 'center' }}>
            <Box sx={{ flex: 1 }}>{message}</Box>
            {canRetry ? <Button size="small" color="inherit" disabled={status.busy} onClick={session.retry}>Повторить сейчас</Button> : null}
            {status.phase === 'error' && !status.hasEditor && !status.offline ? <Button size="small" color="inherit" onClick={session.reopen}>Повторить</Button> : null}
            {canReopen && !shieldActive ? <Button size="small" color="inherit" onClick={session.reopen}>Переоткрыть документ</Button> : null}
          </Stack>
        </Alert>
      ) : null}
      {stripHidden ? <Box role="status" aria-live="polite" sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' }}>{saveLabel}</Box> : null}
      <Stack
        data-testid="my-files-office-status-strip"
        direction="row"
        spacing={0.75}
        alignItems="center"
        sx={{
          display: stripHidden ? 'none' : 'flex',
          flexShrink: 0,
          minHeight: 26,
          px: 0.75,
          py: 0.125,
          borderBottom: 1,
          borderColor: 'divider',
          bgcolor: 'background.paper',
          overflowX: 'auto',
          overflowY: 'hidden',
          flexWrap: 'nowrap',
          scrollbarWidth: 'thin',
        }}
      >
        <Tooltip
          arrow
          title="Передача правок серверу редактора ещё не означает сохранение файла в HUB. HUB получает файл после завершения совместной сессии."
        >
          <Chip
            size="small"
            variant="outlined"
            icon={showSyncedIcon ? <CloudDoneRoundedIcon sx={{ fontSize: 15 }} /> : undefined}
            label={saveLabel}
            aria-label={saveLabel}
            color={saveColor}
            data-testid="my-files-office-save-state"
            role="status"
            aria-live="polite"
            sx={statusChipSx}
          />
        </Tooltip>
        {showCoeditors ? (
          <Tooltip
            arrow
            title={isSpreadsheet
              ? `Сейчас с вами в документе работают: ${coeditorsLabel}. Фильтры и сортировка видны всем участникам — для личной фильтрации используйте «Вид → Представление листа».`
              : `Сейчас с вами в документе работают: ${coeditorsLabel}.`}
          >
            <Chip
              size="small"
              variant="outlined"
              color={isSpreadsheet ? 'warning' : 'info'}
              icon={<GroupRoundedIcon sx={{ fontSize: 15 }} />}
              label={isSpreadsheet ? `ещё ${coeditorsTotal} · фильтры общие` : `ещё ${coeditorsTotal}`}
              onDelete={() => setDismissedCoeditors(coeditorsSignature)}
              data-testid="my-files-office-coeditors"
              aria-label={isSpreadsheet
                ? `В документе работают ещё ${coeditorsTotal}: ${coeditorsLabel}. Фильтры и сортировка видны всем участникам.`
                : `В документе работают ещё ${coeditorsTotal}: ${coeditorsLabel}.`}
              sx={statusChipSx}
            />
          </Tooltip>
        ) : null}
      </Stack>
      <Box sx={{ position: 'relative', flex: 1, minHeight: 0 }}>
        {session.viewSession ? (
          // View-role surface: the backend refused editing-session credentials, so the
          // document renders through the isolated read-only viewer instead - never a
          // participant of the co-editing session, even accidentally.
          <Box sx={{ position: 'absolute', inset: 0 }} data-testid="my-files-office-viewonly">
            <OfficeViewFrame config={session.viewSession.config} publicPath={session.viewSession.publicPath} onError={onError} />
          </Box>
        ) : (
          <Box ref={session.hostRef} data-testid="my-files-office-editor" sx={{ position: 'absolute', inset: 0 }} />
        )}
        {!status.frameReady && !stopped ? (
          <Stack alignItems="center" justifyContent="center" sx={{ position: 'absolute', inset: 0, bgcolor: 'background.paper' }}>
            <CircularProgress aria-label="Загрузка редактора" />
          </Stack>
        ) : null}
        {shieldActive ? (
          <Stack
            data-testid="my-files-office-input-shield"
            role="region"
            aria-label="Ввод в документ заблокирован"
            alignItems="center"
            justifyContent="center"
            spacing={1.5}
            sx={{
              position: 'absolute', inset: 0, zIndex: 4,
              bgcolor: 'rgba(24, 28, 36, 0.55)',
              p: 2, textAlign: 'center',
            }}
          >
            <Alert severity="error" variant="filled" sx={{ maxWidth: 560 }} data-testid="my-files-office-shield-message">
              {status.phase === 'error'
                ? 'Редактор остановлен из-за ошибки. Ввод заблокирован, но выделенный до блокировки текст можно скопировать.'
                : status.inputBlockReason === 'recovery'
                ? 'Синхронизация потеряна окончательно: ввод заблокирован, чтобы новые правки не пропали незаметно. '
                  + 'Не закрывайте окно, пока не скопируете доступный текст.'
                : 'Нет связи с сервером редактора: ввод заблокирован, потому что напечатанное сейчас не сохраняется. '
                  + 'При восстановлении связи блокировка снимается автоматически.'}
            </Alert>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
              <Button
                ref={shieldButtonRef}
                size="small"
                variant="contained"
                color="warning"
                onClick={() => setSelectionText(selectionSnapshot.current)}
              >
                Показать выделенный текст
              </Button>
              <Button
                size="small"
                variant="outlined"
                color="inherit"
                sx={{ color: 'common.white', borderColor: 'rgba(255,255,255,0.6)' }}
                onClick={session.reopen}
                data-testid="my-files-office-shield-reopen"
              >
                Переоткрыть документ
              </Button>
            </Stack>
            {selectionText ? (
              <TextField
                inputRef={selectionFieldRef}
                inputProps={{ readOnly: true, 'aria-label': 'Выделенный текст документа' }}
                onFocus={(event) => event.target.select()}
                autoFocus
                multiline
                maxRows={4}
                value={selectionText}
                helperText="Скопируйте текст обычной командой копирования."
                sx={{ bgcolor: 'background.paper', width: 'min(100%, 560px)', borderRadius: 1 }}
              />
            ) : selectionText === '' ? (
              <Typography role="status" sx={{ bgcolor: 'background.paper', p: 1, borderRadius: 1 }}>
                В редакторе нет доступного выделенного текста. Документ остаётся открытым.
              </Typography>
            ) : null}
          </Stack>
        ) : null}
      </Box>
      <Dialog open={Boolean(session.discardAction)} onClose={session.cancelDiscard} aria-labelledby="office-discard-title">
        <DialogTitle id="office-discard-title">{session.discardAction === 'close' ? 'Закрыть документ?' : 'Переоткрыть документ?'}</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Сначала сохраните копию средствами редактора или скопируйте важные правки. Неотправленные изменения будут потеряны.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={session.cancelDiscard} autoFocus>Продолжить работу</Button>
          <Button color="warning" onClick={session.confirmDiscard}>{session.discardAction === 'close' ? 'Закрыть' : 'Переоткрыть'}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
});

export default MyFilesEditorSurface;

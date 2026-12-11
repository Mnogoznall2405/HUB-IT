import { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogContentText,
  DialogTitle, Stack, Tooltip,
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
  useEffect(() => { if (!active) session.cancelDiscard(); }, [active, session.cancelDiscard]);
  useImperativeHandle(ref, () => ({ requestClose: session.requestClose, setSharingSettings: session.setSharingSettings,
    startCompare: session.startCompare,
    focus: () => session.hostRef.current?.querySelector('iframe')?.focus(),
  }), [session.requestClose, session.setSharingSettings, session.startCompare, session.hostRef]);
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
  // Input shield: active when the session provably cannot save input. Copy-out mode
  // is the time-boxed exception - the document must stay copyable because its visible
  // content may be the only surviving copy of unsynced work.
  const copyModeActive = Boolean(status.copyModeUntil) && status.copyModeUntil > Date.now();
  const shieldActive = Boolean(status.inputBlocked) && !copyModeActive && !stopped && !session.viewSession;

  // While the shield is up the iframe must not keep keyboard focus: keystrokes go
  // directly to a focused iframe and would bypass the overlay entirely. The blur +
  // capture-phase swallow is what makes the block real rather than cosmetic.
  useEffect(() => {
    if (!shieldActive) return undefined;
    const host = session.hostRef.current;
    const frame = host?.querySelector('iframe');
    try { frame?.blur(); } catch { /* cross-origin blur is best-effort */ }
    try { window.focus(); } catch { /* not critical */ }
    const swallow = (event) => {
      // Never swallow browser-chrome shortcuts; everything typed-ward is input.
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
    };
    document.addEventListener('keydown', swallow, true);
    return () => document.removeEventListener('keydown', swallow, true);
  }, [shieldActive, session.hostRef]);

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
            {canReopen ? <Button size="small" color="inherit" onClick={session.reopen}>Переоткрыть документ</Button> : null}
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
            role="alertdialog"
            aria-label="Ввод в документ заблокирован"
            alignItems="center"
            justifyContent="center"
            spacing={1.5}
            sx={{
              position: 'absolute', inset: 0, zIndex: 4,
              // translucent: the document stays readable behind the shield
              bgcolor: 'rgba(24, 28, 36, 0.55)',
              backdropFilter: 'blur(1.5px)',
              p: 2, textAlign: 'center',
            }}
          >
            <Alert severity="error" variant="filled" sx={{ maxWidth: 560 }} data-testid="my-files-office-shield-message">
              {status.inputBlockReason === 'recovery'
                ? 'Синхронизация потеряна окончательно: ввод заблокирован, чтобы новые правки не пропали незаметно. '
                  + 'Содержимое документа можно скопировать, после чего переоткройте документ.'
                : 'Нет связи с сервером редактора: ввод заблокирован, потому что напечатанное сейчас не сохраняется. '
                  + 'При восстановлении связи блокировка снимается автоматически.'}
            </Alert>
            <Stack direction="row" spacing={1}>
              <Button
                size="small"
                variant="contained"
                color="warning"
                onClick={session.enableCopyMode}
                data-testid="my-files-office-copy-mode"
              >
                Скопировать содержимое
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
          </Stack>
        ) : null}
        {status.inputBlocked && copyModeActive && !stopped ? (
          <Alert
            severity="warning"
            variant="filled"
            data-testid="my-files-office-copy-mode-banner"
            sx={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 5, borderRadius: 0 }}
          >
            Режим копирования: выделите и скопируйте нужное содержимое. Ввод в этом режиме НЕ сохраняется.
            Блокировка вернётся автоматически через минуту.
          </Alert>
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

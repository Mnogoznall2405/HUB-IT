import { useId } from 'react';
import {
  Badge,
  Box,
  ButtonBase,
  Dialog,
  DialogContent,
  IconButton,
  Typography,
} from '@mui/material';
import AttachFileRoundedIcon from '@mui/icons-material/AttachFileRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import FlagOutlinedIcon from '@mui/icons-material/FlagOutlined';
import GroupAddOutlinedIcon from '@mui/icons-material/GroupAddOutlined';
import HistoryOutlinedIcon from '@mui/icons-material/HistoryOutlined';
import HourglassEmptyRoundedIcon from '@mui/icons-material/HourglassEmptyRounded';
import LinkOutlinedIcon from '@mui/icons-material/LinkOutlined';
import LockOpenOutlinedIcon from '@mui/icons-material/LockOpenOutlined';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import PersonAddAltOutlinedIcon from '@mui/icons-material/PersonAddAltOutlined';
import PhotoCameraOutlinedIcon from '@mui/icons-material/PhotoCameraOutlined';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import SendOutlinedIcon from '@mui/icons-material/SendOutlined';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';

const ROLE_LABELS = {
  owner: 'Владелец',
  moderator: 'Модератор',
  member: 'Участник',
};

export function ChatGroupActions({ onSearch, onAdd, onSettings, busy, pending }) {
  const items = [
    [SearchRoundedIcon, 'Поиск', onSearch],
    [PersonAddAltOutlinedIcon, 'Добавить', onAdd],
    [SettingsOutlinedIcon, 'Настройки', onSettings],
  ].filter(([, , click]) => click);
  return (
    <Box sx={{ mt: 1.25, width: '100%', display: 'grid', gridTemplateColumns: `repeat(${items.length},minmax(0,1fr))`, gap: 1 }}>
      {items.map(([Icon, label, click]) => (
        <ButtonBase
          key={label}
          aria-label={label === 'Настройки' ? 'Настройки группы' : label}
          disabled={click === onAdd && busy}
          onClick={click}
          sx={{
            minHeight: 54,
            minWidth: 0,
            borderRadius: '10px',
            flexDirection: 'column',
            gap: 0.5,
            bgcolor: 'var(--chat-sheet-panel-card)',
            color: 'var(--chat-sheet-panel-accent)',
            fontWeight: 600,
            fontSize: '0.75rem',
            '&:hover': { bgcolor: 'var(--chat-sheet-bg-hover)' },
            '&:focus-visible': { outline: '2px solid currentColor' },
          }}
        >
          <Badge badgeContent={click === onSettings ? pending : 0} color="error">
            <Icon sx={{ fontSize: 21 }} />
          </Badge>
          {label}
        </ButtonBase>
      ))}
    </Box>
  );
}

function SettingsSection({ caption, children }) {
  return (
    <Box sx={{ mt: 1.5 }}>
      <Typography sx={{ px: 1.2, pb: 0.55, color: 'var(--chat-sheet-panel-accent)', fontSize: '0.78rem', fontWeight: 750 }}>
        {caption}
      </Typography>
      <Box sx={{ overflow: 'hidden', borderRadius: '12px', bgcolor: 'var(--chat-sheet-panel-card)' }}>
        {children}
      </Box>
    </Box>
  );
}

function SettingsRow({ icon: Icon, label, value, action, danger = false, busy = false, first = false }) {
  const valueId = useId();
  const hasValue = value !== undefined && value !== null && value !== '';
  const interactive = Boolean(action);
  return (
    <Box
      component={interactive ? ButtonBase : 'div'}
      type={interactive ? 'button' : undefined}
      aria-label={interactive ? label : undefined}
      aria-describedby={interactive && hasValue ? valueId : undefined}
      disabled={interactive ? busy : undefined}
      onClick={interactive ? action : undefined}
      sx={{
        position: 'relative',
        width: '100%',
        minHeight: 48,
        display: 'flex',
        alignItems: 'center',
        gap: 1.35,
        px: 1.35,
        py: 0.75,
        color: (theme) => danger
          ? (theme.palette.mode === 'dark' ? theme.palette.error.light : theme.palette.error.dark)
          : 'var(--chat-sheet-panel-text)',
        ...(!first ? {
          '&::before': {
            content: '""',
            position: 'absolute',
            top: 0,
            insetInlineStart: 52,
            insetInlineEnd: 0,
            borderTop: '1px solid var(--chat-sheet-panel-divider)',
          },
        } : {}),
        textAlign: 'left',
        '&:hover': interactive ? { bgcolor: 'var(--chat-sheet-bg-hover)' } : undefined,
        '&:focus-visible': interactive ? { outline: '2px solid var(--chat-sheet-panel-accent)', outlineOffset: -2 } : undefined,
        '&.Mui-disabled': { color: 'var(--chat-sheet-panel-soft)' },
      }}
    >
      <Icon sx={{ fontSize: 21, color: danger ? 'currentColor' : 'var(--chat-sheet-panel-icon)', flexShrink: 0 }} />
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography sx={{ fontSize: '0.94rem', fontWeight: 620, lineHeight: 1.25, overflowWrap: 'anywhere' }}>
          {label}
        </Typography>
      </Box>
      {hasValue ? (
        <Typography id={valueId} sx={{ ml: 0.5, color: 'var(--chat-sheet-panel-muted)', fontSize: '0.82rem', textAlign: 'right' }}>
          {value}
        </Typography>
      ) : null}
      {interactive ? <ChevronRightRoundedIcon sx={{ fontSize: 21, color: 'var(--chat-sheet-panel-soft)', flexShrink: 0 }} /> : null}
    </Box>
  );
}

export default function ChatGroupSettings({
  open,
  onClose,
  sheetVars,
  title,
  role,
  busy,
  closed,
  managersOnly,
  files,
  slow,
  reports,
  requests,
  actions,
}) {
  const owner = role === 'owner';
  const manager = owner || role === 'moderator';
  const launch = (fn) => () => {
    onClose();
    void fn();
  };
  const editable = owner && !closed;
  const postingValue = closed ? 'Закрыта' : managersOnly ? 'Владелец и модераторы' : 'Все участники';
  const closeHint = closed
    ? 'При открытии писать смогут все участники.'
    : 'История сохранится. Отправка сообщений будет недоступна всем.';

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth="xs"
      aria-labelledby="chat-group-settings-title"
      PaperProps={{
        sx: {
          ...sheetVars,
          bgcolor: 'var(--chat-sheet-panel-bg)',
          backgroundImage: 'none',
          color: 'var(--chat-sheet-panel-text)',
          m: 1.5,
          borderRadius: '18px',
          maxHeight: 'calc(100dvh - 32px)',
          width: 'calc(100% - 24px)',
        },
      }}
    >
      <Box sx={{ px: 1.8, pt: 1.5, pb: 0.9, display: 'flex', alignItems: 'center', gap: 1 }}>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography id="chat-group-settings-title" component="span" sx={{ display: 'block', fontSize: '1.08rem', fontWeight: 800 }}>
            Настройки группы
          </Typography>
          <Typography sx={{ mt: 0.25, color: 'var(--chat-sheet-panel-muted)', fontSize: '0.82rem', overflowWrap: 'anywhere' }}>
            {title || 'Группа'} · {ROLE_LABELS[role] || ROLE_LABELS.member}
          </Typography>
        </Box>
        <IconButton aria-label="Закрыть настройки" onClick={onClose} size="small" sx={{ width: 44, height: 44 }}>
          <CloseRoundedIcon />
        </IconButton>
      </Box>
      <DialogContent sx={{ px: 1.5, py: 1.5, pb: 'calc(12px + env(safe-area-inset-bottom))', overflowY: 'auto' }}>
        {manager ? (
          <SettingsSection caption="Профиль">
            {owner ? <SettingsRow first icon={EditOutlinedIcon} label="Переименовать группу" action={launch(actions.rename)} busy={busy} /> : null}
            {owner ? <SettingsRow icon={PhotoCameraOutlinedIcon} label="Сменить фото группы" action={launch(actions.avatar)} busy={busy} /> : null}
            {owner && actions.removeAvatar ? <SettingsRow icon={DeleteOutlineRoundedIcon} label="Удалить фото группы" action={launch(actions.removeAvatar)} busy={busy} /> : null}
            <SettingsRow first={!owner} icon={DescriptionOutlinedIcon} label="Изменить описание" action={launch(actions.description)} busy={busy} />
          </SettingsSection>
        ) : null}

        <SettingsSection caption="Права участников">
          <SettingsRow first icon={SendOutlinedIcon} label="Отправка сообщений" value={postingValue} action={editable ? () => void actions.posting?.() : null} busy={busy} />
          <SettingsRow icon={AttachFileRoundedIcon} label="Отправка файлов" value={files ? 'Разрешена' : 'Запрещена'} action={editable ? () => void actions.files?.() : null} busy={busy} />
          <SettingsRow icon={HourglassEmptyRoundedIcon} label="Медленный режим" value={slow} action={editable ? launch(actions.slow) : null} busy={busy} />
          <SettingsRow icon={DeleteOutlineRoundedIcon} label="Удаление сообщений" value="Только владелец" />
        </SettingsSection>

        {manager ? (
          <SettingsSection caption="Управление">
            <SettingsRow first icon={LinkOutlinedIcon} label="Ссылка-приглашение" action={launch(actions.invite)} busy={busy} />
            <SettingsRow icon={GroupAddOutlinedIcon} label="Заявки на вступление" value={requests || ''} action={launch(actions.requests)} busy={busy} />
            <SettingsRow icon={FlagOutlinedIcon} label="Жалобы" value={reports || ''} action={launch(actions.reports)} busy={busy} />
            <SettingsRow icon={HistoryOutlinedIcon} label="Журнал действий" action={launch(actions.activity)} busy={busy} />
            <SettingsRow icon={DownloadOutlinedIcon} label="Экспорт истории TXT" action={launch(actions.txt)} busy={busy} />
            <SettingsRow icon={DownloadOutlinedIcon} label="Экспорт истории JSON" action={launch(actions.json)} busy={busy} />
          </SettingsSection>
        ) : null}

        {owner ? (
          <Box sx={{ mt: 1.5 }}>
            <Box sx={{ overflow: 'hidden', borderRadius: '12px', bgcolor: 'var(--chat-sheet-panel-card)' }}>
              <SettingsRow
                first
                icon={closed ? LockOpenOutlinedIcon : LockOutlinedIcon}
                label={closed ? 'Открыть группу' : 'Закрыть группу'}
                action={launch(actions.close)}
                danger={!closed}
                busy={busy}
              />
            </Box>
            <Typography sx={{ px: 1.2, pt: 0.55, color: 'var(--chat-sheet-panel-muted)', fontSize: '0.76rem' }}>
              {closeHint}
            </Typography>
          </Box>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

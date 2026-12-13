import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Button, Dialog, DialogContent, DialogTitle, IconButton, List, ListItemButton, ListItemText, Stack, Typography,
} from '@mui/material';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import FactCheckOutlinedIcon from '@mui/icons-material/FactCheckOutlined';

import chatAiActionsAPI from '../../api/chatAiActions';
import { formatFullDate, HUB_CONFIRMATIONS_TITLE } from '../../components/chat/chatHelpers';
import { BROWSER_ACCOUNT_EVENT } from '../../lib/browserAccountSession';

function PendingActionsDialog({ onClose }) {
  const [page, setPage] = useState({ items: [], nextCursor: null });
  const [status, setStatus] = useState('loading');
  const loadButton = useRef(null);
  const { items, nextCursor, focusId } = page;
  const loading = status === 'loading' || status === 'retrying';
  const retry = status === 'error' || status === 'retrying';
  const empty = status === 'ready' && !items.length && !nextCursor;

  useEffect(() => {
    if (!loading) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    chatAiActionsAPI.listPendingAiActions({ cursor: nextCursor, signal })
      .then((result) => {
        if (signal.aborted) return;
        // Continue from the first new link unless focus has already moved elsewhere.
        const focusNew = document.activeElement === loadButton.current;
        setPage((current) => ({
          items: [...current.items, ...result.items],
          nextCursor: result.next_cursor,
          focusId: focusNew ? result.items[0]?.id : null,
        }));
        setStatus('ready');
      })
      .catch(() => {
        if (!signal.aborted) setStatus('error');
      });
    return () => controller.abort();
  }, [loading, nextCursor]);

  return (
    <Dialog open fullWidth maxWidth="xs" onClose={onClose}
      PaperProps={{ sx: { m: 2, width: 'calc(100% - 32px)', maxHeight: 'calc(100% - 32px)' } }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ pl: 2, pr: 1, py: 0.5, gap: 1 }}>
        <DialogTitle variant="subtitle1" sx={{ p: 0, fontWeight: 700, overflowWrap: 'anywhere' }}>
          {HUB_CONFIRMATIONS_TITLE}
        </DialogTitle>
        <IconButton aria-label="Закрыть" onClick={onClose} sx={{ width: 44, height: 44 }}>
          <CloseRoundedIcon />
        </IconButton>
      </Stack>
      <DialogContent dividers sx={{ minHeight: 0, px: 0, py: 1, overscrollBehavior: 'contain' }}>
        {items.length > 0 && (
          <List disablePadding>
            {items.map((item) => (
              <li key={item.id}>
                <ListItemButton
                  component={Link}
                  autoFocus={focusId === item.id}
                  to={`/chat?conversation=${encodeURIComponent(item.conversation_id)}&message=${encodeURIComponent(item.message_id)}`}
                  onClick={onClose}
                  sx={{ minHeight: 44, gap: 1, py: 0.5, overflowWrap: 'anywhere' }}
                >
                  <ListItemText
                    primary={item.title || 'Действие HUB'}
                    primaryTypographyProps={{ variant: 'body2', fontWeight: 600 }}
                    secondary={`До ${formatFullDate(item.expires_at)}`}
                  />
                  <ChevronRightRoundedIcon color="action" />
                </ListItemButton>
              </li>
            ))}
          </List>
        )}
        <Typography role="status" variant="body2" align="center" color="text.secondary" sx={{ px: 2 }}>
          {loading && 'Загрузка подтверждений…'}
          {empty && 'Нет ожидающих действий.'}
        </Typography>
        {status === 'error' && (
          <Typography role="alert" variant="body2" align="center" color="error" sx={{ px: 2 }}>
            Не удалось загрузить подтверждения.
          </Typography>
        )}
        {(retry || nextCursor) && (
          <Button ref={loadButton} fullWidth aria-disabled={loading}
            onClick={loading ? undefined : () => setStatus(retry ? 'retrying' : 'loading')} sx={{ minHeight: 44 }}>
            {retry ? 'Повторить' : 'Показать ещё'}
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}

// The sidebar keys this entry by account. A reset can also precede the user prop change.
export default function ChatPendingActionsEntry({ collapsed, disabled, ui }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    const handleAccount = (event) => {
      if (event.detail?.reset) setOpen(false);
    };
    window.addEventListener(BROWSER_ACCOUNT_EVENT, handleAccount);
    return () => window.removeEventListener(BROWSER_ACCOUNT_EVENT, handleAccount);
  }, [open]);

  return (
    <>
      <Button
        fullWidth
        aria-haspopup="dialog"
        aria-label={HUB_CONFIRMATIONS_TITLE}
        title={HUB_CONFIRMATIONS_TITLE}
        disabled={disabled}
        onClick={() => setOpen(true)}
        sx={{ minWidth: 0, minHeight: 44, gap: 1, color: ui.accentText }}
      >
        <FactCheckOutlinedIcon fontSize="small" />
        {!collapsed && HUB_CONFIRMATIONS_TITLE}
      </Button>
      {open && <PendingActionsDialog onClose={() => setOpen(false)} />}
    </>
  );
}

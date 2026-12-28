import { useLayoutEffect, useRef, useState } from 'react';
import {
  Alert, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel,
  Radio, RadioGroup, Stack, TextField, Typography,
} from '@mui/material';
import chatAiActionsAPI from '../../api/chatAiActions';
import { mailMessageListAPI } from '../../api/mailMessageList';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { AssistantButton as Button } from './AssistantControls';

const uncertain = 'Не удалось подтвердить создание черновика. Проверьте чат ассистента — карточка могла появиться там.';
const hasId = (id) => typeof id === 'string' && Boolean(id.trim());
const sourceKey = (item) => JSON.stringify([item.mailbox_id, item.id]);
const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' });

function MailOption({ item, checked, disabled }) {
  const received = Date.parse(item.received_at);
  return (
    <FormControlLabel
      value={sourceKey(item)}
      disabled={disabled}
      control={<Radio />}
      sx={{
        m: 0, pr: 1, py: 0.5, minHeight: 44, flexShrink: 0, overflowWrap: 'anywhere',
        bgcolor: checked ? 'action.selected' : 'transparent',
        '&:hover': { bgcolor: 'action.hover' },
        '&:focus-within': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
      }}
      label={(
        <Stack component="span">
          <Typography component="span" variant="body2">{item.subject || '(Без темы)'}</Typography>
          <Typography component="span" variant="caption" color="text.secondary">
            {item.sender_email || item.sender || 'Адрес не указан'}
            {Number.isFinite(received) && ` · ${dateFormat.format(received)}`}
          </Typography>
        </Stack>
      )}
    />
  );
}

function MailSourceDialog({ request, userId, bindingId, activeSessionId, shared = false, onClose, onPrepared }) {
  const forward = request.kind === 'forward';
  const [account] = useState(captureBrowserAccountSession);
  const [originalBinding] = useState(bindingId);
  const [expired, setExpired] = useState(false);
  const [query, setQuery] = useState('');
  const [retry, setRetry] = useState(0);
  const [messages, setMessages] = useState(null);
  const [lookupFailed, setLookupFailed] = useState(false);
  const [selected, setSelected] = useState(null);
  const [recipient, setRecipient] = useState('');
  const [invalidEmail, setInvalidEmail] = useState(false);
  const [includeAttachments, setIncludeAttachments] = useState(false);
  const [body, setBody] = useState(() => {
    // Skip times and URLs, including their ports, when finding the dictated body.
    for (const match of request.text.matchAll(/\b[a-z][a-z0-9+.-]{0,20}:\/\/\S*[^:\s]|\b\d+(?::\d+)+|:/gi)) {
      if (match[0] === ':') return request.text.slice(match.index + 1).trim();
    }
    return '';
  });
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState('');
  const draft = useRef(null);
  const active = !expired && hasId(bindingId) && bindingId === originalBinding
    && account.userKey === String(userId) && account.isCurrent();

  useLayoutEffect(() => {
    const checkAccount = () => {
      if (!active || !account.isCurrent()) {
        draft.current?.abort();
        setExpired(true);
      }
    };
    checkAccount();
    window.addEventListener(BROWSER_ACCOUNT_EVENT, checkAccount);
    window.addEventListener('storage', checkAccount);
    return () => {
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, checkAccount);
      window.removeEventListener('storage', checkAccount);
      draft.current?.abort();
    };
  }, [account, active]);

  useLayoutEffect(() => {
    if (!active) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      if (signal.aborted || !account.isCurrent()) return;
      try {
        const data = await mailMessageListAPI.getMessages({ folder: 'inbox', q: query.trim(), limit: 20 }, { signal });
        if (signal.aborted || !account.isCurrent()) return;
        setMessages(data.items.filter((item) => hasId(item?.mailbox_id) && hasId(item.id)
          && (!item.folder || item.folder === 'inbox')));
      } catch {
        if (!signal.aborted && account.isCurrent()) setLookupFailed(true);
      }
    }, query ? 250 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [account, active, query, retry]);

  const changeSearch = (event) => {
    setQuery(event.target.value);
    setError('');
    setSelected(null);
    setIncludeAttachments(false);
    setMessages(null);
    setLookupFailed(false);
  };

  const tooLong = body.trim().length > 12000;
  const ready = active && selected && !tooLong && (forward ? recipient.trim() && !invalidEmail : body.trim());
  const prepare = async (event) => {
    // A native button click also covers Space/Enter, without accepting programmatic form submits.
    if (event.nativeEvent?.isTrusted !== true || draft.current || !ready || !account.isCurrent()) return;
    const controller = new AbortController();
    draft.current = controller;
    setError('');
    setLocked(true);
    let link;
    try {
      link = await chatAiActionsAPI.prepareDesktopMailDraft({
        ...(activeSessionId ? { opencode_session_id: activeSessionId } : {}),
        // Shared-actions correlation: the generation-zero pending card becomes visible
        // to the employee's concurrent logins of the exact same OpenCode tab. The flag
        // never skips binding or permission checks server-side.
        ...(shared && activeSessionId ? { shared_opencode: true } : {}),
        binding_id: bindingId, kind: request.kind, mailbox_id: selected.mailbox_id, message_id: selected.id,
        body: body.trim(),
        ...(forward ? { recipient: recipient.trim(), include_attachments: includeAttachments } : {}),
      }, controller.signal);
    } catch (failure) {
      if (controller.signal.aborted || !account.isCurrent()) return;
      const status = failure?.response?.status;
      if ([400, 409, 422].includes(status)) {
        // A definite rejection allows a correction. No retry for a lost response.
        draft.current = null;
        setLocked(false);
        const detail = failure.response.data?.detail;
        setError(status === 409 && typeof detail === 'string' && detail !== 'Assistant session changed'
          ? detail : 'Проверьте исходное письмо и данные поручения.');
      } else {
        setError([401, 403].includes(status) ? 'Доступ к почте изменился. Откройте ассистента заново.' : uncertain);
      }
      return;
    }
    if (controller.signal.aborted || !account.isCurrent()) return;
    if (link?.action_type !== `office.mail.${request.kind}` || link.status !== 'pending'
      || ![link.id, link.conversation_id, link.message_id].every(hasId)) {
      setError(uncertain);
      return;
    }
    onPrepared(link);
  };

  const pending = active && locked && !error;
  return (
    <Dialog open onClose={pending ? undefined : onClose} maxWidth="sm" fullWidth
      PaperProps={{ sx: { borderRadius: '14px', m: { xs: 1, sm: 4 }, width: '100%' } }}>
      <DialogTitle>{forward ? 'Пересылка письма' : 'Ответ на письмо'}</DialogTitle>
      <DialogContent dividers sx={{ px: { xs: 1.5, sm: 3 } }}>
        {!active ? <Alert severity="warning">Сессия изменилась. Откройте поручение заново.</Alert> : (
          <Stack spacing={1.5} sx={{ pt: 0.5 }}>
            <TextField autoFocus fullWidth label="Поиск во входящих" value={query}
              onChange={changeSearch} disabled={locked} />
            {lookupFailed ? (
              <Alert severity="error" action={(
                <Button onClick={() => { setLookupFailed(false); setRetry((n) => n + 1); }}>Повторить</Button>
              )}>Не удалось загрузить письма.</Alert>
            ) : !messages?.length ? (
              <Typography role="status" variant="body2" color="text.secondary">
                {messages ? 'Письма не найдены.' : 'Загружаю письма…'}
              </Typography>
            ) : (
              <RadioGroup aria-label="Исходное письмо" value={selected ? sourceKey(selected) : ''}
                onChange={(_, key) => {
                  setSelected(messages.find((item) => sourceKey(item) === key));
                  setIncludeAttachments(false);
                }}
                sx={{ maxHeight: 200, overflowY: 'auto', flexWrap: 'nowrap', border: 1, borderColor: 'divider', borderRadius: 1 }}>
                {messages.map((item) => (
                  <MailOption key={sourceKey(item)} item={item} checked={selected === item} disabled={locked} />
                ))}
              </RadioGroup>
            )}
            {forward && (
              <TextField label="Кому" type="email" autoComplete="off" required fullWidth disabled={locked}
                value={recipient} error={invalidEmail} helperText={invalidEmail && 'Введите один email-адрес.'}
                onChange={({ target }) => {
                  setRecipient(target.value);
                  setInvalidEmail(Boolean(target.value) && !target.validity.valid);
                }} />
            )}
            <TextField label={forward ? 'Комментарий' : 'Текст ответа'} required={!forward}
              fullWidth multiline minRows={3} maxRows={8} disabled={locked} error={tooLong}
              helperText={tooLong ? 'Сократите текст до 12 000 символов.' : undefined}
              value={body} onChange={(event) => setBody(event.target.value)} />
            {forward && (
              <FormControlLabel label="Приложить файлы оригинала" disabled={locked || !selected}
                control={<Checkbox checked={includeAttachments} onChange={(_, value) => setIncludeAttachments(value)} />} />
            )}
          </Stack>
        )}
      </DialogContent>
      {active && error && <Alert severity="warning">{error}</Alert>}
      <DialogActions disableSpacing sx={{ p: 1.5, gap: 1, flexWrap: 'wrap' }}>
        <Button type="button" disabled={pending} onClick={onClose}>{(locked && error) || !active ? 'Закрыть' : 'Отмена'}</Button>
        {active && (
          <Button type="button" variant="contained" disabled={!ready || locked} onClick={prepare}>
            {pending ? 'Подготовка…' : 'Подготовить черновик'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

export default function DesktopMailSource({ request, userId, bindingId, activeSessionId, shared = false, onClose, onPrepared }) {
  if (request?.kind !== 'reply' && request?.kind !== 'forward') return null;
  if (activeSessionId !== undefined && (!activeSessionId || request.sessionId !== activeSessionId)) return null;
  // A new composer input owns a fresh selection and aborts any previous work at commit.
  return (
    <MailSourceDialog key={JSON.stringify([request.sessionId, request.inputId, request.kind])}
      request={request} userId={userId} bindingId={bindingId} activeSessionId={activeSessionId} shared={shared}
      onClose={onClose} onPrepared={onPrepared} />
  );
}

import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { AssistantButton as Button } from './AssistantControls';

import { createSavedDocumentChatDraft, createSavedDocumentMailDraft } from '../../api/assistantDocumentTransfer';
import { chatConversationsAPI } from '../../api/chatConversations';
import { mailComposeAPI } from '../../api/mailCompose';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { uniqueMailContact } from '../../lib/opencodeMailPrompt';
import { formatPinnedSavedDocument } from '../../lib/pinnedSavedDocument';

const DesktopActions = lazy(() => import('./DesktopActions'));
const UNCERTAIN_TEXT = 'Не удалось подтвердить создание карточки. Проверьте чат ассистента — возможно, она уже создана.';
const CONFLICT_TEXT = 'Файл ещё не готов, изменён или недоступен. Проверьте его в «Мои файлы» и повторите.';
const TARGET_KIND_LABELS = { direct: 'Личный чат', group: 'Группа' };

const normalizeConversationItems = (data) => {
  const items = Array.isArray(data?.items) ? data.items : Array.isArray(data?.conversations) ? data.conversations : [];
  return items
    .map((item) => ({
      id: String(item?.id || item?.conversation_id || '').trim(),
      title: String(item?.title || item?.name || '').trim(),
      kind: String(item?.kind || '').trim().toLowerCase(),
    }))
    .filter((item) => item.id && (item.kind === 'direct' || item.kind === 'group'));
};

/**
 * Draft creation for an action card pinned to a verified «Мои файлы» document.
 * channel='mail' drafts an office mail; channel='chat' drafts a Hub chat message
 * into one explicitly picked direct/group conversation. The dialog only ever
 * creates the pending card — confirmation and sending happen exclusively through
 * the assistant chat card by the human. Nothing is sent on dialog open or while
 * typing; a stale response (closed/reopened dialog, account switch, unmount) is
 * always discarded.
 */
export default function SavedDocumentMailDraft({ fileId, sha256, fileName, userId, channel = 'mail', onVerified, readSuggestion, active = true }) {
  const isChat = channel === 'chat';
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [invalidRecipient, setInvalidRecipient] = useState(false);
  const recipientRef = useRef(null);
  const [card, setCard] = useState(null);
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [prefilled, setPrefilled] = useState(false);
  const [surname, setSurname] = useState('');
  const [contacts, setContacts] = useState([]);
  const [contactName, setContactName] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const edited = useRef(false);
  const [caption, setCaption] = useState('');
  const [query, setQuery] = useState('');
  const [conversations, setConversations] = useState([]);
  const [conversationsLoading, setConversationsLoading] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState(null);
  const [lookupFailed, setLookupFailed] = useState(false);
  const [lookupNonce, setLookupNonce] = useState(0);
  const inFlightRef = useRef(false);
  const controllerRef = useRef(null);
  const fetchControllerRef = useRef(null);
  const generationRef = useRef(0);
  const mailSessionRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    // The fieldset is disabled until the request completes.
    if (open && invalidRecipient && !pending) recipientRef.current?.focus();
  }, [open, invalidRecipient, pending]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.controller.abort();
      fetchControllerRef.current?.controller.abort();
    };
  }, []);

  useEffect(() => {
    const abortInvalidated = () => {
      if (mailSessionRef.current && !mailSessionRef.current.isCurrent()) {
        mailSessionRef.current = null;
        generationRef.current += 1;
        edited.current = false;
        setSurname('');
        setTo('');
        setSubject('');
        setBody('');
        setPrefilled(false);
        setContactName('');
        setContacts([]);
        setInvalidRecipient(false);
        setErrorText('');
        setCard(null);
      }
      const request = controllerRef.current;
      if (request && !request.session.isCurrent()) request.controller.abort();
      // Directory and conversation lookups are account-scoped too, but only a real switch
      // invalidates them: a no-op event for the same account must not abort a
      // healthy lookup (an orphaned abort would leave the loading state stuck).
      const lookup = fetchControllerRef.current;
      if (lookup && lookup.session && !lookup.session.isCurrent()) {
        lookup.controller.abort();
        fetchControllerRef.current = null;
        if (mountedRef.current) {
          setConversations([]);
          setContacts([]);
          setContactName('');
          setLookingUp(false);
          setSelectedTarget(null);
          setConversationsLoading(false);
          setLookupFailed(true);
        }
      }
    };
    window.addEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
    return () => window.removeEventListener(BROWSER_ACCOUNT_EVENT, abortInvalidated);
  }, []);

  // Conversation lookup runs only while the chat-channel dialog is open; closing or
  // re-searching cancels the in-flight request and drops any stale selection.
  useEffect(() => {
    if (!open || !isChat) return undefined;
    const controller = new AbortController();
    const session = captureBrowserAccountSession();
    fetchControllerRef.current?.controller.abort();
    fetchControllerRef.current = { controller, session };
    setConversationsLoading(true);
    setLookupFailed(false);
    chatConversationsAPI.getConversations({ q: query, limit: 30, signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (session && !session.isCurrent()) return;
        setConversations(normalizeConversationItems(data));
      })
      .catch(() => {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (session && !session.isCurrent()) return;
        setConversations([]);
        setLookupFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted && mountedRef.current) setConversationsLoading(false);
      });
    return () => controller.abort();
  }, [open, query, isChat, lookupNonce]);

  useEffect(() => {
    if (!open || isChat || !surname) return undefined;
    const session = captureBrowserAccountSession();
    if (session?.userKey !== String(userId) || !session.isCurrent()) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    fetchControllerRef.current = { controller, session };
    setLookingUp(true);
    setLookupFailed(false);
    mailComposeAPI.searchContacts(surname, { signal })
      .then((items) => {
        if (signal.aborted || !session.isCurrent()) return;
        // Filtering a wider search down to one hit does not establish uniqueness.
        const unique = uniqueMailContact(surname, items);
        if (unique) {
          setTo(unique.recipient);
          setContactName(unique.name);
        } else if (Array.isArray(items)) {
          setContacts(items.slice(0, 100).map((item) => uniqueMailContact(surname, [item])).filter(Boolean));
        }
      })
      .catch(() => {
        if (!signal.aborted && session.isCurrent()) setLookupFailed(true);
      })
      .finally(() => {
        if (!signal.aborted && session.isCurrent()) setLookingUp(false);
      });
    return () => controller.abort();
  }, [open, isChat, surname, userId, lookupNonce]);

  const changeRecipient = (address, name = '') => {
    fetchControllerRef.current?.controller.abort();
    setLookingUp(false);
    setContacts([]);
    setSurname('');
    setContactName(name);
    setTo(address);
    setInvalidRecipient(false);
    setPrefilled(false);
    edited.current = true;
  };

  const openDialog = async (event) => {
    if (!active || !event.currentTarget.isConnected) return;
    // Any response still in flight from a previous opening is stale by definition.
    if (!isChat) mailSessionRef.current = captureBrowserAccountSession();
    generationRef.current += 1;
    setErrorText('');
    setInvalidRecipient(false);
    setOpen(true);
    if (isChat || !event.nativeEvent?.isTrusted || !readSuggestion || edited.current || prefilled) return;
    const generation = generationRef.current;
    const session = captureBrowserAccountSession();
    if (session?.userKey !== String(userId) || !session.isCurrent()) return;
    const suggestion = await readSuggestion().catch(() => null);
    if (!suggestion || !mountedRef.current || generation !== generationRef.current
      || !session.isCurrent() || edited.current || inFlightRef.current) return;
    setTo(suggestion.to ?? '');
    setSurname(suggestion.surname ?? '');
    setSubject(suggestion.subject);
    setBody(suggestion.body);
    setPrefilled(true);
  };

  const closeDialog = () => {
    generationRef.current += 1;
    setErrorText('');
    setOpen(false);
    if (surname) {
      setTo('');
      setContactName('');
      setContacts([]);
      setLookingUp(false);
    }
    // No stale selection or results survive a close: the next opening starts clean.
    setQuery('');
    setConversations([]);
    setSelectedTarget(null);
    setLookupFailed(false);
    fetchControllerRef.current?.controller.abort();
    fetchControllerRef.current = null;
  };

  const handleSearchChange = (event) => {
    setQuery(event.target.value);
    // A selection made against another result set is not a valid explicit pick,
    // and the now-stale options must not remain visible while the new lookup runs.
    setSelectedTarget(null);
    setConversations([]);
  };

  const handleSubmit = (event) => {
    event.preventDefault();
    // The dialog lives in the trusted portal document; a synthetic submit must never send.
    if (!active || !event.currentTarget.isConnected || !event.nativeEvent?.isTrusted) return;
    // Synchronous re-entrancy guard: a double submit in the same tick is one request.
    if (inFlightRef.current) return;
    if (isChat && !selectedTarget?.id) {
      setErrorText('Выберите чат из списка.');
      return;
    }
    const accountSession = captureBrowserAccountSession();
    if (!accountSession || accountSession.userKey !== String(userId) || !accountSession.isCurrent()) {
      setErrorText('Сессия изменилась. Повторите действие в своём аккаунте.');
      return;
    }
    inFlightRef.current = true;

    const controller = new AbortController();
    controllerRef.current = { controller, session: accountSession };
    const generation = generationRef.current;
    setPending(true);
    setErrorText('');
    setInvalidRecipient(false);

    const request = isChat
      ? createSavedDocumentChatDraft({
        fileId, sha256, conversationId: selectedTarget.id, text: caption, signal: controller.signal,
      })
      : createSavedDocumentMailDraft({
        fileId, sha256, to, subject, body, signal: controller.signal,
      });

    void request.then((created) => {
      // The abort normally cancels the transport first; this guard is the second
      // line so a late resolution can never surface in a no-longer-current account.
      if (!mountedRef.current || generation !== generationRef.current || !accountSession.isCurrent()) return;
      // Both draft endpoints verify the owner and the exact file revision before creating a card.
      onVerified?.();
      setCard({
        id: created.id, conversation_id: created.conversationId, message_id: created.messageId,
        action_type: isChat ? 'chat.message.send' : 'office.mail.send', sha256,
      });
      setOpen(false);
    }).catch((error) => {
      if (!mountedRef.current || generation !== generationRef.current
        || controller.signal.aborted || !accountSession.isCurrent()) return;
      const { status, data } = error?.response || {};
      if (status === 422) {
        if (!isChat && Array.isArray(data?.detail) && data.detail.some((issue) => issue?.loc?.[1] === 'to')) {
          setInvalidRecipient(true);
        } else {
          setErrorText('Карточка не создана. Проверьте заполненные поля.');
        }
      } else if (status === 409) {
        // A definite server answer: the file state is known, retry is safe after fix.
        setErrorText(CONFLICT_TEXT);
      } else {
        setErrorText(UNCERTAIN_TEXT);
      }
    }).finally(() => {
      inFlightRef.current = false;
      if (controllerRef.current?.controller === controller) controllerRef.current = null;
      if (mountedRef.current) setPending(false);
    });
  };

  // Keep draft values and pending card identity, but detach the portal and pinned actions.
  if (!active) return null;

  if (card) {
    return (
      <Box sx={{ flexBasis: '100%', minWidth: 0 }}>
        <Suspense fallback={<span role="status">Загружаю карточку…</span>}>
          <DesktopActions pinned={card} userId={userId} />
        </Suspense>
      </Box>
    );
  }

  return (
    <>
      <Button size="small" variant="outlined" onClick={openDialog} sx={{ textTransform: 'none' }}>
        {isChat ? 'Подготовить сообщение' : 'Подготовить письмо'}
      </Button>
      <Dialog open={open} onClose={pending ? undefined : closeDialog} maxWidth="sm" fullWidth
        PaperProps={{ sx: { borderRadius: '14px', m: { xs: 1.5, sm: 4 }, width: '100%' } }}
        sx={{ '& .MuiDialogActions-root': { p: 1.5, gap: 1, flexWrap: 'wrap' } }}>
        <Box component="form" data-testid={isChat ? 'saved-document-chat-form' : 'saved-document-mail-form'}
          onChange={(event) => {
            edited.current = true;
            if (!isChat && surname && lookingUp && event.target !== recipientRef.current) changeRecipient(to);
          }} onSubmit={handleSubmit}>
          <DialogTitle>{isChat ? 'Сообщение с вложением' : 'Письмо с вложением'}</DialogTitle>
          <DialogContent dividers>
            <Stack component="fieldset" disabled={pending} spacing={1.4} sx={{ border: 0, m: 0, p: 0, pt: 0.5, minWidth: 0 }}>
              {errorText ? <Alert severity="error">{errorText}</Alert> : null}
              <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                {`Вложение: ${formatPinnedSavedDocument({ file_name: fileName, sha256 })}`}
              </Typography>
              {isChat ? (
                <>
                  <TextField
                    size="small"
                    label="Поиск чата"
                    value={query}
                    onChange={handleSearchChange}
                    fullWidth
                  />
                  <Box
                    data-testid="saved-document-chat-targets"
                    sx={{ maxHeight: 180, overflowY: 'auto', border: '1px solid', borderColor: 'divider', borderRadius: 1 }}
                  >
                    {conversationsLoading ? (
                      <Typography variant="body2" color="text.secondary" sx={{ p: 1 }}>Загружаю чаты…</Typography>
                    ) : lookupFailed ? (
                      <Box sx={{ p: 1, display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                        <Typography variant="body2" color="error">Не удалось загрузить чаты.</Typography>
                        <Button size="small" onClick={() => setLookupNonce((nonce) => nonce + 1)} sx={{ textTransform: 'none' }}>
                          Повторить
                        </Button>
                      </Box>
                    ) : conversations.length === 0 ? (
                      <Typography variant="body2" color="text.secondary" sx={{ p: 1 }}>Чаты не найдены.</Typography>
                    ) : conversations.map((item) => (
                      <Box
                        key={item.id}
                        component="button"
                        type="button"
                        data-testid={`saved-document-chat-target-${item.id}`}
                        aria-pressed={selectedTarget?.id === item.id}
                        onClick={() => setSelectedTarget(item)}
                        sx={{
                          display: 'block', width: '100%', textAlign: 'left', border: 0, cursor: 'pointer',
                          px: 1, py: 0.75, font: 'inherit', color: 'inherit',
                          bgcolor: selectedTarget?.id === item.id ? 'action.selected' : 'transparent',
                          '&:hover': { bgcolor: 'action.hover' },
                        }}
                      >
                        {`${item.title || item.id} · ${TARGET_KIND_LABELS[item.kind] || item.kind} · #${item.id}`}
                      </Box>
                    ))}
                  </Box>
                  {selectedTarget ? (
                    <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                      {`Куда: ${selectedTarget.title || selectedTarget.id} · #${selectedTarget.id}`}
                    </Typography>
                  ) : null}
                  <TextField
                    label="Подпись"
                    required
                    value={caption}
                    onChange={(event) => setCaption(event.target.value)}
                    fullWidth
                    multiline
                    minRows={3}
                  />
                </>
              ) : (
                <>
                  {surname && !contactName ? (
                    <Box>
                      <Typography role="status" variant="body2" color="text.secondary">
                        {lookingUp ? 'Ищу получателя в справочнике…'
                          : lookupFailed ? 'Справочник недоступен. Введите адрес вручную или повторите поиск.'
                            : contacts.length ? 'Выберите получателя или введите адрес вручную.'
                              : 'Не удалось определить получателя. Введите адрес вручную.'}
                      </Typography>
                      {lookupFailed && (
                        <Button type="button" onClick={() => setLookupNonce((count) => count + 1)}>Повторить поиск</Button>
                      )}
                      {contacts.length > 0 && (
                        <Stack spacing={1} sx={{ mt: 1, maxHeight: 180, overflowY: 'auto', p: 0.5 }}>
                          {contacts.map((item) => (
                            <Button key={item.recipient} type="button" variant="outlined"
                              sx={{ justifyContent: 'flex-start', textAlign: 'left', overflowWrap: 'anywhere', flexShrink: 0 }}
                              onClick={() => {
                                changeRecipient(item.recipient, item.name);
                                recipientRef.current?.focus();
                              }}>
                              {`${item.name} · ${item.recipient}`}
                            </Button>
                          ))}
                        </Stack>
                      )}
                    </Box>
                  ) : contactName ? (
                    <Typography role="status" variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                      {`Получатель из справочника: ${contactName}. Проверьте адрес.`}
                    </Typography>
                  ) : prefilled && (
                    <Typography role="status" variant="body2" color="text.secondary">
                      Поля заполнены по поручению. Проверьте адрес и текст перед созданием карточки.
                    </Typography>
                  )}
                  <TextField
                    size="small"
                    label="Кому"
                    type="email"
                    required
                    inputRef={recipientRef}
                    error={invalidRecipient}
                    helperText={invalidRecipient ? 'Проверьте адрес получателя.' : undefined}
                    value={to}
                    onChange={(event) => changeRecipient(event.target.value)}
                    fullWidth
                  />
                  <TextField
                    size="small"
                    label="Тема"
                    required
                    value={subject}
                    onChange={(event) => setSubject(event.target.value)}
                    fullWidth
                  />
                  <TextField
                    label="Текст письма"
                    required
                    value={body}
                    onChange={(event) => setBody(event.target.value)}
                    fullWidth
                    multiline
                    minRows={5}
                  />
                </>
              )}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={closeDialog} disabled={pending} sx={{ textTransform: 'none' }}>Отмена</Button>
            <Button type="submit" variant="contained" disabled={pending || (isChat && !selectedTarget)} sx={{ textTransform: 'none' }}>
              {pending ? <CircularProgress size={16} color="inherit" /> : null}
              Создать карточку
            </Button>
          </DialogActions>
        </Box>
      </Dialog>
    </>
  );
}

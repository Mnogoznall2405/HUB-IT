import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Stack, useMediaQuery, useTheme } from '@mui/material';
import chatAiActionsAPI from '../../api/chatAiActions';
import { HISTORY_UPDATED } from '../../api/assistantDocumentHistory';
import { chatThreadMessagesAPI } from '../../api/chatThreadMessages';
import { captureBrowserAccountSession, BROWSER_ACCOUNT_EVENT } from '../../lib/browserAccountSession';
import {
  CHAT_SOCKET_MESSAGE_CREATED_EVENT, CHAT_SOCKET_MESSAGE_UPDATED_EVENT,
  CHAT_SOCKET_MESSAGE_DELETED_EVENT, CHAT_SOCKET_SNAPSHOT_EVENT,
} from '../../lib/chatSocket';
import { buildChatUiTokens } from '../chat/chatUiTokens';
import { AssistantButton, AssistantPanel } from './AssistantControls';

const ActionCard = lazy(() => import('../chat/ChatBubble').then(({ AiActionCard }) => ({ default: AiActionCard })));
const DesktopMailAttachment = lazy(() => import('./DesktopMailAttachment'));
const MailEditor = lazy(() => import('../../pages/chat/AiMailActionEditDialog'));
const refreshEvents = [
  CHAT_SOCKET_MESSAGE_CREATED_EVENT, CHAT_SOCKET_MESSAGE_UPDATED_EVENT,
  CHAT_SOCKET_MESSAGE_DELETED_EVENT, CHAT_SOCKET_SNAPSHOT_EVENT, HISTORY_UPDATED, 'focus', 'online',
];

// Only a confirmed send with a known successful outcome dismisses itself; pending, failed,
// unknown-outcome and every other result stay until the employee closes them.
// The timer lives and dies with this card.
function AutoDismissingResult({ card, onExpire, children }) {
  useEffect(() => {
    if (card.action_type !== 'office.mail.send' || card.status !== 'confirmed'
      || card.result?.send_outcome === 'unknown' || card.result?.success === false) return undefined;
    const timer = window.setTimeout(() => onExpire(card.id), 4500);
    return () => window.clearTimeout(timer);
  }, [card, onExpire]);
  return children;
}

async function loadCards(bindingId, signal, exact, preferredId, activeSessionId) {
  if (!exact && activeSessionId === null) return [];
  const items = exact ? [exact] : (await chatAiActionsAPI.listDesktopActions(bindingId, signal, preferredId, activeSessionId)).items;
  const conversations = new Map();
  for (const link of items) {
    if (!conversations.has(link.conversation_id)) conversations.set(link.conversation_id, []);
    conversations.get(link.conversation_id).push(link.message_id);
  }
  const messages = new Map();
  for (const [id, ids] of conversations) {
    const page = await chatThreadMessagesAPI.hydrateThreadMessages(id, ids, { signal });
    for (const message of page.items) messages.set(message.message_id, message);
  }
  return items.map((link) => {
    const message = messages.get(link.message_id);
    const card = message?.action_card;
    if (card?.id !== link.id || card.message_id !== link.message_id
      || card.conversation_id !== link.conversation_id || card.action_type !== link.action_type) {
      if (exact) throw new Error('Draft unavailable');
      return null;
    }
    if (exact?.sha256) {
      const file = card.action_type === 'office.mail.send' ? card.preview?.mail?.saved_document : card.preview?.saved_document;
      if (file?.sha256 !== exact.sha256) throw new Error('Different file revision');
    }
    return message;
  }).filter(Boolean);
}

export default function DesktopActions({ bindingId, userId, pinned, preferredId, activeSessionId, availableDocuments = [], getSharedController, getReportController, localInstanceId, uploadView }) {
  const theme = useTheme();
  const compactMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const ui = useMemo(() => buildChatUiTokens(theme, { compactMobile }), [theme, compactMobile]);
  const [account] = useState(captureBrowserAccountSession);
  const [messages, setMessages] = useState([]);
  const [results, setResults] = useState([]);
  const [editingId, setEditingId] = useState(null);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const active = useRef(null);
  const deciding = useRef(new Set());
  const mounted = useRef(false);
  const current = useCallback(() => account.userKey === String(userId) && account.isCurrent(), [account, userId]);
  const dismissResult = useCallback((id) => setResults((rows) => rows.filter((row) => row.id !== id)), []);
  const refresh = useCallback(async () => {
    if (!mounted.current) return;
    active.current?.abort();
    if (!current()) {
      setMessages([]);
      setResults([]);
      setEditingId(null);
      setFailed(false);
      setNotice('');
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    try {
      const rows = await loadCards(bindingId, controller.signal, pinned, preferredId, activeSessionId);
      if (controller.signal.aborted || !current()) return;
      setMessages(rows);
      setEditingId((id) => rows.some(({ action_card: card }) => card.id === id && card.status === 'pending'
        && card.preview?.mail?.delivery_pinned === true) ? id : null);
      setFailed(false);
    } catch {
      if (controller.signal.aborted || !current()) return;
      setMessages([]);
      setEditingId(null);
      setFailed(true);
    }
  }, [bindingId, current, pinned, preferredId, activeSessionId]);

  useEffect(() => {
    // Events only invalidate: neither the frame nor a socket payload supplies a decision or preview.
    mounted.current = true;
    let timer;
    const schedule = () => {
      if (!timer) timer = window.setTimeout(() => {
        timer = null;
        void refresh();
      }, 150);
    };
    void refresh();
    refreshEvents.forEach((name) => window.addEventListener(name, schedule));
    window.addEventListener(BROWSER_ACCOUNT_EVENT, refresh);
    return () => {
      mounted.current = false;
      window.clearTimeout(timer);
      active.current?.abort();
      refreshEvents.forEach((name) => window.removeEventListener(name, schedule));
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, refresh);
    };
  }, [refresh, uploadView]);

  const decide = async (card, confirm, edits) => {
    if (!current() || deciding.current.has(card.id)) return;
    deciding.current.add(card.id);
    const recordResult = (result) => {
      setEditingId((id) => id === card.id ? null : id);
      setMessages((rows) => rows.filter((row) => row.action_card.id !== card.id));
      if (!pinned) setResults((previous) => [...previous.slice(-4), result]);
      setNotice('');
    };
    try {
      const result = confirm
        ? await chatAiActionsAPI.confirmAiAction(card.id, edits)
        : await chatAiActionsAPI.cancelAiAction(card.id);
      if (!mounted.current || !current()) return;
      if (result?.id !== card.id || result.status === 'pending') throw new Error('Action mismatch');
      recordResult(result);
    } catch (error) {
      if (!mounted.current || !current()) return;
      if (edits && error?.response?.status === 400) throw error;
      // A lost HTTP reply is not a reason to repeat a write.
      try {
        const [row] = await loadCards(bindingId, undefined, pinned || card);
        if (row.action_card.status === 'pending') throw new Error('Outcome unknown');
        if (mounted.current && current()) recordResult(row.action_card);
      } catch {
        if (mounted.current && current()) {
          setEditingId(null);
          setNotice('Ответ не получен. Проверьте состояние действия перед повтором.');
        }
      }
    } finally {
      if (mounted.current && current()) await refresh();
      deciding.current.delete(card.id);
    }
  };

  if (!messages.length && !results.length && !failed && !notice) {
    return pinned && current() ? <span role="status">Загружаю карточку…</span> : null;
  }
  const editing = editingId && messages.find((row) => row.action_card.id === editingId)?.action_card;
  return (
    <AssistantPanel component="section" aria-label="Действия в чате" elevation={0}
      sx={{
        p: 1,
        '& button': { minHeight: { xs: 44, sm: 36 } },
        '& button:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 },
      }}
      onClickCapture={(event) => { if (!event.nativeEvent.isTrusted) event.stopPropagation(); }}>
      <Stack spacing={1}>
        {notice && <Alert severity="info" onClose={() => setNotice('')}>{notice}</Alert>}
        {failed && <Alert severity="warning" action={<AssistantButton onClick={refresh}>Повторить</AssistantButton>}>
          Не удалось обновить карточки.
        </Alert>}
        <Suspense fallback={<span role="status">Загружаю карточки…</span>}>
          {results.map((card) => (
            <AutoDismissingResult key={card.id} card={card} onExpire={dismissResult}>
              <Stack role="status">
                <ActionCard embedded actionCard={card} theme={theme} ui={ui} compactMobile={compactMobile}
                  historyScope={activeSessionId ? { binding_id: bindingId, opencode_session_id: activeSessionId } : undefined} />
                <AssistantButton onClick={() => dismissResult(card.id)}>
                  Скрыть результат
                </AssistantButton>
              </Stack>
            </AutoDismissingResult>
          ))}
          {messages.filter((row) => !results.some((card) => card.id === row.action_card.id)).map((message) => {
            const card = message.action_card;
            const waitingAttachment = card.action_type === 'office.mail.send' && card.status === 'pending'
              && card.preview?.mail?.requires_attachment === true
              && !Array.isArray(card.preview?.mail?.history_documents)
              && !(card.preview?.mail?.saved_document && card.preview.mail.saved_document.file_name);
            return (
              <Stack key={card.id} spacing={0.5}>
                <ActionCard embedded message={message} actionCard={card}
                  theme={theme} ui={ui} compactMobile={compactMobile}
                  historyScope={activeSessionId ? { binding_id: bindingId, opencode_session_id: activeSessionId } : undefined}
                  onEditAction={card.preview?.mail?.delivery_pinned === true && card.status === 'pending'
                    ? (target) => setEditingId(target.id) : undefined}
                  onConfirmAction={(target) => decide(target, true)} onCancelAction={(target) => decide(target, false)} />
                {waitingAttachment && activeSessionId != null ? (
                  <DesktopMailAttachment actionId={card.id} bindingId={bindingId} opencodeSessionId={activeSessionId}
                    userId={userId} documents={availableDocuments} getSharedController={getSharedController}
                    getReportController={getReportController} localInstanceId={localInstanceId}
                    requiredCount={card.preview?.mail?.required_attachment_count}
                    uploadView={uploadView} onAttached={refresh} />
                ) : null}
              </Stack>
            );
          })}
          {editing && (
            <MailEditor key={editing.id} open actionCard={editing} onClose={() => setEditingId(null)}
              onSubmit={({ subject, body }) => decide(editing, true, { subject, body })} />
          )}
        </Suspense>
      </Stack>
    </AssistantPanel>
  );
}

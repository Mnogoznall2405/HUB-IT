import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, Stack, useMediaQuery, useTheme } from '@mui/material';
import chatAiActionsAPI from '../../api/chatAiActions';
import { HISTORY_UPDATED } from '../../api/assistantDocumentHistory';
import { chatThreadMessagesAPI } from '../../api/chatThreadMessages';
import { captureBrowserAccountSession, BROWSER_ACCOUNT_EVENT } from '../../lib/browserAccountSession';
import {
  CHAT_SOCKET_MESSAGE_CREATED_EVENT, CHAT_SOCKET_MESSAGE_UPDATED_EVENT,
  CHAT_SOCKET_MESSAGE_DELETED_EVENT, CHAT_SOCKET_SNAPSHOT_EVENT,
} from '../../lib/chatSocket';
import { waitingForDocument } from '../../lib/pinnedSavedDocument';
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
function AutoDismissingResult({ foreground, card, onExpire, children }) {
  useEffect(() => {
    if (!foreground || card.action_type !== 'office.mail.send' || card.status !== 'confirmed'
      || card.result?.send_outcome === 'unknown' || card.result?.success === false) return undefined;
    const timer = window.setTimeout(() => onExpire(card.id), 4500);
    return () => window.clearTimeout(timer);
  }, [foreground, card, onExpire]);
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

export default function DesktopActions({ foreground = true, bindingId, userId, pinned, preferredId, activeSessionId, availableDocuments = [], getSharedController, getReportController, localInstanceId, uploadView }) {
  const theme = useTheme();
  const compactMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const ui = useMemo(() => buildChatUiTokens(theme, { compactMobile }), [theme, compactMobile]);
  const [account] = useState(captureBrowserAccountSession);
  const [messages, setMessages] = useState([]);
  const [results, setResults] = useState([]);
  const [editingId, setEditingId] = useState(null);
  const [notice, setNotice] = useState('');
  const [unresolved, setUnresolved] = useState([]);
  const [failed, setFailed] = useState(false);
  const active = useRef(null);
  const deciding = useRef(new Set());
  // The pending list is a view, not an outcome. A confirmed action may finish
  // off screen or disappear from the list while its HTTP reply is still in flight.
  const mounted = useRef(false);
  const visible = useRef(foreground);
  const [resuming, setResuming] = useState(!foreground);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    visible.current = foreground;
    if (!foreground) {
      active.current?.abort();
      setResuming(true);
    }
  }, [foreground]);
  const current = useCallback(() => account.userKey === String(userId) && account.isCurrent(), [account, userId]);
  const dismissResult = useCallback((id) => setResults((rows) => rows.filter((row) => row.id !== id)), []);
  const refresh = useCallback(async () => {
    if (!mounted.current || !visible.current) return;
    active.current?.abort();
    if (!current()) {
      setMessages([]);
      setResults([]);
      setUnresolved([]);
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
      setResuming(false);
      setMessages(rows);
      setEditingId((id) => rows.some(({ action_card: card }) => card.id === id && card.status === 'pending'
        && card.result?.send_outcome !== 'unknown' && card.preview?.mail?.delivery_pinned === true) ? id : null);
      setFailed(false);
      return rows;
    } catch {
      if (controller.signal.aborted || !current()) return;
      setResuming(true);
      setFailed(true);
    }
  }, [bindingId, current, pinned, preferredId, activeSessionId]);

  useEffect(() => {
    if (!foreground) return undefined;
    // Events only invalidate: neither the frame nor a socket payload supplies a decision or preview.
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
      window.clearTimeout(timer);
      active.current?.abort();
      refreshEvents.forEach((name) => window.removeEventListener(name, schedule));
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, refresh);
    };
  }, [foreground, refresh, uploadView]);

  const requireCheck = (card) => {
    const { id, action_type, conversation_id, message_id } = card;
    setEditingId((key) => key === id ? null : key);
    setUnresolved((rows) => rows.some((item) => item.id === id) ? rows
      : [...rows, { id, action_type, conversation_id, message_id }]);
  };

  // The trusted click owns the continuation until the server answers. The
  // controller rechecks this identity even if the portal is retained off screen.
  const beginConfirmation = (card) => {
    const bridge = !pinned && getSharedController?.();
    return bridge?.beginActionConfirmation?.(activeSessionId, card,
      () => mounted.current && current() && getSharedController?.() === bridge);
  };

  const recordResult = (result, handoff) => {
    setEditingId((id) => id === result.id ? null : id);
    setMessages((rows) => rows.filter((row) => row.action_card.id !== result.id));
    if (!pinned) setResults((previous) => [...previous.slice(-4), result]);
    setNotice('');
    if (handoff && result.status === 'confirmed' && result.result?.success === true) {
      void handoff.resume(result, result.attachment_parent_id || result.id).catch(() => {
        if (mounted.current && current()) setNotice('Не удалось продолжить поручение. Проверьте результат перед повтором.');
      });
    } else handoff?.release();
  };

  const checkStatus = async (card) => {
    if (!visible.current || !current() || deciding.current.has(card.id)) return;
    let handoff = beginConfirmation(card);
    deciding.current.add(card.id);
    try {
      // Read the exact card, including a pinned document revision. Never confirm on a retry.
      const [row] = await loadCards(bindingId, undefined, pinned || card);
      if (!mounted.current || !current()) return;
      const status = row.action_card.status;
      if (!['pending', 'executing', 'confirmed', 'failed', 'cancelled', 'expired'].includes(status)) throw new Error('Invalid status');
      if (status !== 'executing') setUnresolved((rows) => rows.filter((item) => item.id !== card.id));
      if (status === 'executing') {
        setNotice('Действие выполняется. Проверьте результат позже.');
        return;
      }
      if (pinned || status === 'pending') {
        await refresh();
        if (!mounted.current || !current()) return;
        setNotice(status === 'pending' ? 'Действие ожидает подтверждения. Проверьте карточку.' : '');
      } else {
        recordResult(row.action_card, handoff);
        handoff = null;
      }
    } catch {
      if (mounted.current && current()) setNotice('Не удалось проверить результат. Повторите проверку позже.');
    } finally {
      handoff?.release();
      deciding.current.delete(card.id);
    }
  };

  const decide = async (card, confirm, edits) => {
    if (!visible.current || resuming || !current() || deciding.current.has(card.id) || unresolved.some((item) => item.id === card.id)) return;
    deciding.current.add(card.id);
    let handoff = confirm ? beginConfirmation(card) : null;
    const complete = (result) => {
      recordResult(result, handoff);
      handoff = null;
    };
    try {
      const result = confirm
        ? await chatAiActionsAPI.confirmAiAction(card.id, edits)
        : await chatAiActionsAPI.cancelAiAction(card.id);
      if (!mounted.current || !current()) return;
      if (result?.id !== card.id || result.status === 'pending') throw new Error('Action mismatch');
      if (result.status === 'executing') requireCheck(card);
      else complete(result);
    } catch (error) {
      if (!mounted.current || !current()) return;
      if (edits && error?.response?.status === 400) throw error;
      // A lost HTTP reply is not a reason to repeat a write.
      try {
        const [row] = await loadCards(bindingId, undefined, pinned || card);
        if (row.action_card.status === 'pending') throw new Error('Outcome unknown');
        if (mounted.current && current()) {
          if (row.action_card.status === 'executing') requireCheck(card);
          else complete(row.action_card);
        }
      } catch {
        if (mounted.current && current()) {
          setEditingId(null);
          requireCheck(card);
          setNotice('Ответ не получен. Проверьте статус действия.');
        }
      }
    } finally {
      handoff?.release();
      if (mounted.current && current()) await refresh();
      deciding.current.delete(card.id);
    }
  };

  if (!messages.length && !results.length && !unresolved.length && !failed && !notice) {
    return pinned && current() ? <span role="status">Загружаю карточку…</span> : null;
  }
  const editing = editingId && messages.find((row) => row.action_card.id === editingId)?.action_card;
  return (
    <AssistantPanel component="section" aria-label="Действия в чате" elevation={0}
      sx={{
        p: 0.875,
        '& button': { minHeight: { xs: 44, sm: 34 } },
        '& [data-review-item] + [data-review-item]': { borderTop: '1px solid', borderColor: 'divider', pt: 1 },
        '&& button.MuiButton-root': { minHeight: { xs: 44, sm: 34 } },
        '& button:focus-visible': { outline: '2px solid', outlineColor: 'text.primary', outlineOffset: 2 },
      }}
      onClickCapture={(event) => { if (!foreground || !event.nativeEvent.isTrusted) event.stopPropagation(); }}>
      <Stack spacing={1}>
        {notice && <Alert severity="info" onClose={() => setNotice('')}>{notice}</Alert>}
        {failed && <Alert severity="warning" action={<AssistantButton onClick={refresh}>Повторить</AssistantButton>}>
          Не удалось обновить карточки.
        </Alert>}
        {resuming && foreground && !failed && messages.length > 0 && (
          <span role="status">Проверяю статус действий…</span>
        )}
        <Suspense fallback={<span role="status">Загружаю карточки…</span>}>
          {unresolved.filter(({ id }) => !messages.some((item) => item.action_card.id === id)).map((card) => (
            <Alert key={card.id} severity="info" action={(
              <AssistantButton onClick={() => checkStatus(card)}>Проверить статус</AssistantButton>
            )}>
              {card.action_type.startsWith('office.mail.') ? 'Проверьте отправку письма.' : 'Проверьте результат действия.'}
            </Alert>
          ))}
          {results.map((card) => (
            <AutoDismissingResult foreground={foreground} key={card.id} card={card} onExpire={dismissResult}>
              <Stack role="status" data-review-item>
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
            const pendingMail = card.status === 'pending' && card.result?.send_outcome !== 'unknown';
            const taskDraft = ['office.task.create', 'helpdesk.request.create'].includes(card.action_type);
            const target = taskDraft ? card.preview?.task : card.preview?.mail;
            const waitingAttachment = pendingMail && (taskDraft || card.action_type === 'office.mail.send'
              || (card.action_type === 'office.mail.reply' && target?.delivery_pinned === true))
              && waitingForDocument(target, taskDraft)
              && !Array.isArray(target.history_documents);
            return (
              <Stack key={card.id} spacing={0.5} data-review-item sx={{ display: resuming ? 'none' : undefined }}>
                <ActionCard embedded message={message} actionCard={card} previewActive={foreground && !resuming}
                  attachmentPicker={waitingAttachment && activeSessionId != null ? (onBusyChange) => (
                    <DesktopMailAttachment foreground={foreground && !resuming} onBusyChange={onBusyChange} actionType={card.action_type} actionId={card.id} bindingId={bindingId} opencodeSessionId={activeSessionId}
                      userId={userId} documents={availableDocuments} getSharedController={getSharedController}
                      getReportController={getReportController} localInstanceId={localInstanceId}
                      requiredCount={target?.required_attachment_count}
                      uploadView={uploadView} onAttached={refresh} onCheckAttachment={refresh} />
                  ) : null}
                  theme={theme} ui={ui} compactMobile={compactMobile}
                  historyScope={activeSessionId ? { binding_id: bindingId, opencode_session_id: activeSessionId } : undefined}
                  onEditAction={card.preview?.mail?.delivery_pinned === true && pendingMail
                    ? (target) => setEditingId(target.id) : undefined}
                  onCheckStatus={unresolved.some((item) => item.id === card.id) ? checkStatus : undefined}
                  onConfirmAction={(target) => decide(target, true)} onCancelAction={(target) => decide(target, false)} />
              </Stack>
            );
          })}
          {editing && editing.result?.send_outcome !== 'unknown' && (
            <MailEditor suspended={!foreground || resuming} key={editing.id} open embedded actionCard={editing} onClose={() => setEditingId(null)}
              onSubmit={({ subject, body }) => decide(editing, true, { subject, body })} />
          )}
        </Suspense>
      </Stack>
    </AssistantPanel>
  );
}

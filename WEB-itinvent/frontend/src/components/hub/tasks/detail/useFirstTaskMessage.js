import { useEffect, useLayoutEffect, useState } from 'react';
import { chatMessageSendingAPI } from '../../../../api/chatMessageSending';
import { chatFileUploadsAPI } from '../../../../api/chatFileUploads';
import { prepareChatUploadFiles } from '../../../chat/chatUploadPrep';
import hubTaskDiscussionAPI from '../../../../api/hubTaskDiscussion';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../../../lib/browserAccountSession';

// Keep only unacknowledged first messages in this document. The task can be
// closed while its chat is being opened. Never continue under a new account.
const pending = new Map();
if (typeof window !== 'undefined') {
  window.addEventListener(BROWSER_ACCOUNT_EVENT, event => {
    if (!event.detail?.reset) return;
    for (const entry of pending.values()) entry.controller.abort();
    pending.clear();
  });
}

async function deliver(taskId, entry) {
  try {
    if (entry.files.length && !entry.prepared) {
      const prepared = await prepareChatUploadFiles(entry.files);
      if (prepared.items.length !== entry.files.length) return null;
      entry.prepared = prepared.items;
    }
    if (!entry.account.isCurrent()) return null;
    const link = await hubTaskDiscussionAPI.openTaskDiscussion(taskId);
    if (!entry.account.isCurrent() || link?.kind !== 'task'
      || String(link.task_id) !== String(taskId) || !link.conversation_id) return null;
    const message = entry.files.length
      ? await chatFileUploadsAPI.sendFiles(link.conversation_id, entry.prepared, {
        body: entry.body,
        client_message_id: entry.id,
        uploadAttempt: entry.uploadAttempt,
        signal: entry.controller.signal,
      })
      : await chatMessageSendingAPI.sendMessage(link.conversation_id, entry.body, { client_message_id: entry.id });
    return message?.id ? link : null;
  } catch {
    return null;
  }
}

// TasksDetailPanel keys this workspace by task and user. Rejoining a pending
// send observes its result rather than launching a second request.
export default function useFirstTaskMessage(taskId, userId, enabled, drafts) {
  const key = JSON.stringify([userId, taskId]);
  const [attempt, setAttempt] = useState(() => {
    const entry = pending.get(key);
    return entry?.account.isCurrent() ? entry : null;
  });
  const saved = drafts?.get(key);
  const [draft, setDraft] = useState(attempt?.editedDraft ?? attempt?.body ?? saved?.draft ?? '');
  const [files, setFiles] = useState(attempt?.files || saved?.files || []);
  const [question, setQuestion] = useState(saved?.question ?? '');
  // A workspace is keyed by account and task. Keep unsent files in this page
  // only. In-flight messages already have their own replay-safe entry.
  useLayoutEffect(() => {
    if (!drafts || !taskId) return;
    if (question || (!attempt && (draft || files.length))) {
      drafts.set(key, { question, draft: attempt ? '' : draft, files: attempt ? [] : files });
    } else drafts.delete(key);
  }, [drafts, key, taskId, draft, files, question, attempt]);
  const [failed, setFailed] = useState(Boolean(attempt?.failed));
  const [sentLink, setSentLink] = useState(null);

  useEffect(() => {
    if (!attempt) return undefined;
    let active = true;
    attempt.result.then(link => {
      if (!active) return;
      if (link) {
        setDraft('');
        setFiles([]);
        setSentLink(link);
        setAttempt(null);
      } else {
        setFailed(true);
      }
    });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    // The editable caption can change after a failure. Keep the original body
    // intact for deciding whether the server can replay the previous upload.
    const current = pending.get(key);
    if (failed && current && current === attempt) current.editedDraft = draft;
  }, [attempt, draft, failed, key]);

  function changeFiles(next) {
    // Removing a file also releases an obsolete failed upload and its replay key.
    if (attempt?.failed) {
      if (pending.get(key) === attempt) pending.delete(key);
      setFailed(false);
      setAttempt(null);
    }
    setFiles(next);
  }

  function send() {
    const body = draft.trim();
    const previous = pending.get(key);
    if (!enabled || !taskId || (!body && !files.length) || sentLink || (previous && !previous.failed)) return;
    const account = captureBrowserAccountSession();
    if (!account.isCurrent() || account.userKey !== String(userId)) {
      setFailed(true);
      return;
    }
    const retry = previous?.body === body && previous.files === files && previous.account.isCurrent();
    const id = retry ? previous.id
      : globalThis.crypto?.randomUUID?.() || 'task-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    const entry = {
      body, id, account, files, controller: new AbortController(),
      prepared: retry ? previous.prepared : null,
      uploadAttempt: retry ? previous.uploadAttempt : {},
    };
    pending.set(key, entry);
    entry.result = deliver(taskId, entry).then(link => {
      if (link && pending.get(key) === entry) pending.delete(key);
      entry.failed = !link;
      return link;
    });
    setFailed(false);
    setAttempt(entry);
  }

  return { question, setQuestion, draft, setDraft, files, changeFiles, send, sending: Boolean(attempt && !failed), failed, sentLink };
}

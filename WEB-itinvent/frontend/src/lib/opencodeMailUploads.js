/* global atob, File */
/**
 * Ephemeral per-frame memory of employee-approved composer uploads on the shared
 * runtime, owned solely by the trusted bridge controller, plus the exact-turn
 * structured-mail proof matcher. The only bytes here are the exact chunks the portal
 * approved in the upload gate; they exist solely so a waiting structured-mail card
 * can pick up the immutable originals the employee sent with the prompt. Never
 * persisted, never exposed to the frame.
 */

import { MAIL_IMAGE_MIME } from '../api/assistantDocumentTransfer';
import { documentCandidates } from './opencodeDocumentCandidates';

const COMPLETED_LIMIT = 12;
const COMPLETED_TOTAL_BYTES = 32 * 1024 * 1024;
const CHAIN_TOTAL_BYTES = 8 * 1024 * 1024;
const EXPIRY_MS = 15 * 60 * 1000;
const EXTENSIONS = new Set(['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'csv', 'tsv', ...Object.keys(MAIL_IMAGE_MIME)]);
const UPLOAD_ID = /^[a-f0-9]{32}$/;
const DOCUMENT_HISTORY_LIMIT = 32;

const decodeChunk = (bodyBase64) => {
  if (typeof bodyBase64 !== 'string' || !bodyBase64) return null;
  try {
    return Uint8Array.from(atob(bodyBase64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
};

/** The tool name, result and card must all match the expected mail action. */
export const mailSendToolProof = (part, actionId, actionType = 'office.mail.send') => {
  if (!['office.mail.send', 'office.mail.reply'].includes(actionType)) return false;
  const draft = actionType === 'office.mail.reply' ? 'mail_reply_draft' : 'mail_send_draft';
  if (part?.type !== 'tool' || part.executed !== false
    || !['hub_hub_office_action_' + draft, 'hub_office_action_' + draft].includes(part.name)
    || part.state?.status !== 'completed') return false;
  const content = part.state.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text'
    || typeof content[0].text !== 'string') return false;
  const match = /^<<UNTRUSTED_tool_result nonce=([a-f0-9]{8}) source=hub_mcp>>\n([^\n]+)\n<<END_UNTRUSTED_tool_result nonce=\1>>$/.exec(content[0].text);
  if (!match) return false;
  let value = null;
  try {
    value = JSON.parse(match[2]);
  } catch {
    return false;
  }
  if (!value || value.ok !== true || value.tool_id !== 'office.action.' + draft) return false;
  if (value.mcp_trust?.nonce !== match[1]) return false;
  const card = value.data?.action_card;
  return Boolean(card && card.action_type === actionType && card.status === 'pending'
    && card.confirm_required === true && card.pending_action_id === actionId && !card.dedupe_replayed);
};

export const MAIL_MATCH_PENDING = 'pending';

/**
 * Exact-turn projection of the documents OpenCode generated in the one turn that
 * produced this waiting send or reply card. Same anchoring as the composer-upload
 * matcher: the non-replayed proof row, a fully closed succeeded turn, exactly one
 * non-automation user submission, exactly one mail-draft tool and no error rows.
 * Anything inconclusive is MAIL_MATCH_PENDING while the turn may still be
 * materializing, or null — never a guess by file name or text. A conclusive turn
 * yields the verified-receipt document candidates of exactly that turn (possibly
 * empty), useful for the employee's explicit multi-attachment bundle choice.
 */
export const generatedMailDocuments = (data, sessionId, actionId, actionType = 'office.mail.send', includeEarlier = false) => {
  if (!Array.isArray(data) || !data.length || data.length > DOCUMENT_HISTORY_LIMIT) return null;
  const index = data.findIndex((row) => row?.type === 'assistant' && !row.error
    && Array.isArray(row.content) && row.content.some((part) => mailSendToolProof(part, actionId, actionType)));
  if (index < 0) {
    return data[0]?.type === 'idle' && data[0]?.outcome === 'succeeded' ? null : MAIL_MATCH_PENDING;
  }
  const close = data.slice(0, index).findLastIndex((row) => row?.type === 'idle');
  const open = data.findIndex((row, i) => i > index && row?.type === 'idle');
  if (close < 0) return MAIL_MATCH_PENDING;
  if (data[close]?.outcome !== 'succeeded') return null;
  if (open < 0 && data.length === DOCUMENT_HISTORY_LIMIT) return null;
  const turn = data.slice(close + 1, open < 0 ? data.length : open);
  const users = turn.filter((row) => row?.type === 'user');
  if (users.length !== 1 || users[0].error || data.indexOf(users[0]) <= index) return null;
  const tools = turn.flatMap((row) => (row?.type === 'assistant' && Array.isArray(row.content)
    ? row.content.filter((part) => part.type === 'tool')
    : []));
  if (turn.some((row) => row?.error)
    || tools.filter((part) => /office_action_mail_(?:send|reply|forward)_draft$/.test(part.name)).length !== 1) return null;
  const metadata = users[0].metadata;
  if (!metadata || typeof metadata !== 'object') return null;
  if (Object.hasOwn(metadata, 'automation')) return null;
  if (Array.isArray(metadata.comments) && metadata.comments.length) return null;
  const exact = documentCandidates([data[close], ...turn], sessionId);
  if (!includeEarlier || open < 0) return exact;

  // Earlier receipts are manual choices only. Never let a different turn's file
  // participate in automatic matching, or infer identity from its name.
  const seen = new Set(exact.map((doc) => doc.fileName + ':' + doc.sha256));
  const options = [...exact];
  for (let start = open; start < data.length;) {
    let end = start + 1;
    while (end < data.length && data[end]?.type !== 'idle') end++;
    if (end === data.length && data.length === DOCUMENT_HISTORY_LIMIT) break;
    const previous = data.slice(start, end);
    const inputs = previous.filter((row) => row?.type === 'user');
    if (inputs.length === 1 && inputs[0].metadata && !Object.hasOwn(inputs[0].metadata, 'automation')
      && !previous.some((row) => row?.error)) {
      for (const doc of documentCandidates(previous, sessionId)) {
        const identity = doc.fileName + ':' + doc.sha256;
        if (!seen.has(identity)) options.push({ ...doc, earlier: true });
        seen.add(identity);
      }
    }
    start = end;
  }
  return options;
};

/**
 * Proof-first exact-turn matcher. The pending-action proof row anchors the turn; the
 * single user submission inside exactly that turn must carry exactly one attachment
 * that is exactly one of the bound candidates. Anything else — coalesced turns,
 * generated or edited documents in the same turn, automation, multiple matches —
 * means no automatic attach, never a latest-by-name or latest-by-time guess.
 * Returns the bound candidate, MAIL_MATCH_PENDING while the turn may still be
 * materializing, or null for a conclusive non-match.
 */
export const matchMailUploadTurn = (data, actionId, candidates) => {
  if (!Array.isArray(data) || !data.length || data.length > DOCUMENT_HISTORY_LIMIT) return null;
  if (!Array.isArray(candidates) || !candidates.length) return null;

  const index = data.findIndex((row) => row?.type === 'assistant' && !row.error
    && Array.isArray(row.content) && row.content.some((part) => mailSendToolProof(part, actionId)));
  if (index < 0) {
    // The tool result lands before the closing idle: once a successful close leads the
    // history without this proof, the scan is conclusive rather than a race.
    return data[0]?.type === 'idle' && data[0]?.outcome === 'succeeded' ? null : MAIL_MATCH_PENDING;
  }
  const close = data.slice(0, index).findLastIndex((row) => row?.type === 'idle');
  const open = data.findIndex((row, i) => i > index && row?.type === 'idle');
  if (close < 0) return MAIL_MATCH_PENDING;
  if (data[close]?.outcome !== 'succeeded') return null;
  if (open < 0 && data.length === DOCUMENT_HISTORY_LIMIT) return null;
  const turn = data.slice(close + 1, open < 0 ? data.length : open);
  const users = turn.filter((row) => row?.type === 'user');
  if (users.length !== 1 || users[0].error || data.indexOf(users[0]) <= index) return null;
  const tools = turn.flatMap((row) => (row?.type === 'assistant' && Array.isArray(row.content)
    ? row.content.filter((part) => part.type === 'tool')
    : []));
  if (turn.some((row) => row?.error)
    || tools.some((part) => /^docs_(create_|edit_|fill_template|convert_document)/.test(part.name))
    || tools.filter((part) => /office_action_mail_(?:send|reply|forward)_draft$/.test(part.name)).length !== 1) return null;

  const metadata = users[0].metadata;
  if (!metadata || typeof metadata !== 'object') return null;
  if (Object.hasOwn(metadata, 'automation')) return null;
  if (Array.isArray(metadata.comments) && metadata.comments.length) return null;
  const attachments = metadata.attachments;
  // Automatic attach exists only for the unambiguous single-document submission;
  // several files in one prompt are the employee's explicit chooser decision.
  if (!Array.isArray(attachments) || attachments.length !== 1) return null;
  const attachment = attachments[0];
  const matches = candidates.filter((bound) => attachment?.path === bound.path
    && attachment?.name === bound.fileName
    // Images pin their exact type end to end: the echoed history mime is evidence
    // here, unlike document uploads whose browser type was never authoritative.
    && (!Object.hasOwn(MAIL_IMAGE_MIME, bound.path.split('.').pop()) || attachment?.mime === bound.mime)
    && typeof metadata.displayText === 'string'
    && metadata.displayText.trim() !== ''
    && metadata.displayText === bound.text
    && users[0].id === bound.inputId);
  if (matches.length !== 1) return null;
  // A new upload can be supporting material for an older generated document.
  // Leave both choices to the employee instead of auto-attaching the upload.
  if (open >= 0 && documentCandidates(data.slice(open), matches[0].sessionId).length) return null;
  return matches[0];
};

export const createMailUploads = (now = () => Date.now()) => {
  // The single in-flight chain accumulator. Chunks of one approved upload are strictly
  // sequential on this relay: chain.pending marks an acknowledged-or-not chunk boundary,
  // so an out-of-order continuation can never concatenate into a candidate.
  let chain = null;
  const completed = new Map();
  const bindings = new Map();
  let cleared = false;

  const pruneExpired = () => {
    const stamp = now();
    for (const [key, doc] of [...completed]) {
      if (stamp - doc.finishedAt > EXPIRY_MS) {
        completed.delete(key);
        bindings.delete(key);
      }
    }
  };

  return {
    start({ uploadId, extension, last, first, bodyBase64, sessionId }) {
      if (cleared) return null;
      if (!UPLOAD_ID.test(String(uploadId || '')) || !EXTENSIONS.has(extension)) return null;
      const bytes = decodeChunk(bodyBase64);
      if (!bytes || bytes.length < 1 || bytes.length > CHAIN_TOTAL_BYTES) return null;
      if (first) {
        // A genuinely new first chunk supersedes whatever chain was in flight: the
        // leftover can never complete, so it is dropped rather than concatenated.
        chain = { uploadId, extension, chunks: [], size: 0, sessionId: sessionId ?? null, pending: false };
      } else if (!chain || chain.uploadId !== uploadId || chain.extension !== extension) {
        return null;
      } else if (chain.pending) {
        // The previous chunk was never acknowledged: the chain is invalid outright.
        chain = null;
        return null;
      }
      if (chain.size + bytes.length > CHAIN_TOTAL_BYTES) {
        chain = null;
        return null;
      }
      chain.chunks.push(bytes);
      chain.size += bytes.length;
      chain.pending = true;
      return { chain, last: last === '1', status: null, response: '' };
    },

    finish(token) {
      if (cleared || !token || typeof token !== 'object' || !token.chain) return;
      if (token.chain !== chain || !chain.pending) return;
      chain.pending = false;
      if (!token.last) {
        if (token.status !== 204) chain = null;
        return;
      }
      chain = null;
      if (token.status !== 200) return;
      let parsed = null;
      try {
        parsed = JSON.parse(token.response);
      } catch {
        parsed = null;
      }
      const path = parsed && typeof parsed.path === 'string' ? parsed.path : '';
      if (path !== `input/${token.chain.uploadId}.${token.chain.extension}`) return;
      pruneExpired();
      if (completed.has(path)) {
        completed.delete(path);
        bindings.delete(path);
        return;
      }
      const chunks = token.chain.chunks;
      const size = token.chain.size;
      if (!Array.isArray(chunks) || size < 1 || size > CHAIN_TOTAL_BYTES) return;
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      if (offset !== size) return;
      if (completed.size >= COMPLETED_LIMIT) {
        const oldest = completed.keys().next().value;
        if (oldest != null) {
          completed.delete(oldest);
          bindings.delete(oldest);
        }
      }
      let total = 0;
      for (const doc of completed.values()) total += doc.size;
      if (total + bytes.byteLength > COMPLETED_TOTAL_BYTES) return;
      completed.set(path, {
        path,
        extension: token.chain.extension,
        bytes,
        size: bytes.byteLength,
        finishedAt: now(),
        uploadSessionId: token.chain.sessionId,
      });
    },

    /**
     * Bind one completed document to the exact prompt attachment that referenced it.
     * The immutable File exists exactly once, here; rows never expose mutable bytes.
     */
    bind(upload) {
      if (cleared || !upload) return null;
      pruneExpired();
      const doc = completed.get(upload.path);
      if (!doc) return null;
      if (bindings.has(doc.path)) return null;
      if (doc.uploadSessionId && doc.uploadSessionId !== upload.sessionId) return null;
      let file = null;
      try {
        file = new File([doc.bytes], upload.name, { type: upload.mime || 'application/octet-stream' });
      } catch {
        return null;
      }
      doc.bytes = null;
      const bound = {
        key: doc.path,
        path: doc.path,
        extension: doc.extension,
        size: doc.size,
        file,
        fileName: upload.name,
        mime: upload.mime,
        sessionId: upload.sessionId,
        inputId: upload.inputId,
        text: upload.text,
        finishedAt: doc.finishedAt,
        claimed: false,
      };
      bindings.set(doc.path, bound);
      return bound;
    },

    /** Portal-only safe rows of bound uploads for exactly this active session. */
    list(sessionId) {
      if (cleared || typeof sessionId !== 'string' || !sessionId) return [];
      pruneExpired();
      const rows = [];
      for (const bound of bindings.values()) {
        if (bound.sessionId !== sessionId || bound.claimed) continue;
        rows.push({
          key: bound.key,
          fileName: bound.fileName,
          size: bound.size,
          extension: bound.extension,
          mime: bound.mime,
          file: bound.file,
          inputId: bound.inputId,
          sessionId: bound.sessionId,
        });
      }
      return rows;
    },

    /** Exact bound candidates of this session (claim scan input, newest finish first). */
    candidates(sessionId) {
      if (cleared || typeof sessionId !== 'string' || !sessionId) return [];
      pruneExpired();
      return [...bindings.values()]
        .filter((bound) => bound.sessionId === sessionId)
        .sort((a, b) => b.finishedAt - a.finishedAt);
    },

    /**
     * The employee's explicit chooser pick: exact key, exact session, exact same
     * immutable File object — then the same single-use claim as the automatic path,
     * so a manually chosen file can never land on a second card either.
     */
    claimSelected(sessionId, actionId, row) {
      pruneExpired();
      const bound = bindings.get(row?.key);
      if (!bound || bound.sessionId !== sessionId || bound.file !== row?.file) return null;
      return this.claimOnce(bound, actionId) ? bound.file : null;
    },

    /** Single-use claim marker per upload: never the same document into two actions. */
    claimOnce(bound, actionId) {
      if (!bound || bound.claimed) return false;
      bound.claimed = actionId;
      return true;
    },

    /**
     * Session switches and grant rotations invalidate everything: approved bytes of
     * one context must never complete, bind or claim inside another.
     */
    reset() {
      chain = null;
      completed.clear();
      bindings.clear();
    },

    /** A broken upload chain discards only its own in-flight accumulation. */
    cancel(token) {
      if (token?.chain === chain) chain = null;
    },

    clear() {
      cleared = true;
      chain = null;
      completed.clear();
      bindings.clear();
    },
  };
};

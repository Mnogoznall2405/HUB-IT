/* global TextDecoder, atob */
/**
 * Trusted top-level parsing of the single stock composer prompt shape. Everything here
 * is presentation gating only: a null result never blocks the ordinary relay - it only
 * means "no document suggestion, template or mail source offer". The desktop broker
 * re-validates the same shape independently.
 */

import { ATTACHABLE_FILE_NAME, MAIL_IMAGE_MIME } from '../api/assistantDocumentTransfer';
import { stripOwnContext } from './opencodeHistory';

const PROMPT_PATH = /^\/api\/session\/(ses_[A-Za-z0-9]{26})\/prompt$/;
const INPUT_ID = /^msg_[A-Za-z0-9]{1,60}$/;
const STRICT_MAILBOX = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

/**
 * Tab and LF are the only embedded controls a legitimate plain-text draft needs. CR and
 * other controls are multiline-header tricks, and bidi/format characters can disguise the
 * displayed recipient or text, so the panel never renders them as authoritative.
 */
const hasForbiddenTextCharacters = (value) => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 && code !== 9 && code !== 10) return true;
    if (code >= 127 && code <= 159) return true;
    if (code === 0x2028 || code === 0x2029) return true;
    if (
      code === 0x061c
      || (code >= 0x200e && code <= 0x200f)
      || (code >= 0x202a && code <= 0x202e)
      || (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Strict UTF-8/base64 decoding of a frame request body. Fatal decoding matters: a partial
 * or mangled sequence must never be presented (and later re-encoded) as something it is not.
 */
export const decodePromptBody = (message) => {
  if (typeof message?.bodyBase64 !== 'string') return null;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(atob(message.bodyBase64), (c) => c.charCodeAt(0)),
    );
  } catch {
    return null;
  }

  try {
    const body = JSON.parse(text);
    return isPlainObject(body) ? body : null;
  } catch {
    return null;
  }
};

const isEmptyArrayOrAbsent = (owner, key) => (
  !hasOwn(owner, key) || (Array.isArray(owner[key]) && owner[key].length === 0)
);

export const plainComposerInput = (message) => {
  if (!message || message.method !== 'POST' || typeof message.path !== 'string') return null;
  const queryIndex = message.path.indexOf('?');
  const pathOnly = queryIndex === -1 ? message.path : message.path.slice(0, queryIndex);
  const target = PROMPT_PATH.exec(pathOnly);
  if (!target) return null;

  const body = decodePromptBody(message);
  if (!body) return null;
  if (typeof body.id !== 'string' || !INPUT_ID.test(body.id)) return null;
  if (typeof body.text !== 'string' || body.text.length === 0 || body.text.length > 16_000) return null;
  if (hasForbiddenTextCharacters(body.text)) return null;

  // Only a plain stock composer submission: absent/null/steer delivery, never queue,
  // never resume:false, no files/agents/skills content.
  if (hasOwn(body, 'delivery') && body.delivery !== null && body.delivery !== 'steer') return null;
  if (body.resume === false) return null;
  if (!isEmptyArrayOrAbsent(body, 'files') || !isEmptyArrayOrAbsent(body, 'agents') || !isEmptyArrayOrAbsent(body, 'skills')) {
    return null;
  }

  if (hasOwn(body, 'metadata') && body.metadata !== null) {
    const metadata = body.metadata;
    if (!isPlainObject(metadata)) return null;
    if (hasOwn(metadata, 'automation')) return null;
    if (hasOwn(metadata, 'displayText') && metadata.displayText !== body.text) return null;
    if (!isEmptyArrayOrAbsent(metadata, 'attachments') || !isEmptyArrayOrAbsent(metadata, 'comments')) return null;
  }

  return { sessionId: target[1], inputId: body.id, text: body.text, body };
};

const mailboxAddress = (mailbox) => {
  if (typeof mailbox !== 'string' || mailbox.length > 254 || hasForbiddenTextCharacters(mailbox)) return null;
  // ASCII validation happens before any lowering: no Unicode folding may alias addresses.
  if (!/^[!-~]+$/.test(mailbox)) return null;
  if (!STRICT_MAILBOX.test(mailbox)) return null;
  const recipient = mailbox.toLowerCase();
  if (recipient.split('@', 1)[0].length > 64) return null;

  return recipient;
};

// Only recognizable surname forms in the destination slot, not pronouns or job titles.
const documentSurname = (word) => {
  if (!/^[а-яё]{2,55}(?:[оеё]ву|[иы]ну|[оеё]вой|[иы]ной|[сц]кому|[сц]кой)$/iu.test(word)) return null;
  return word.toLowerCase()
    .replace(/([сц]к)ому$/, '$1ий')
    .replace(/([сц]к)ой$/, '$1ая')
    .replace(/ой$/, 'а')
    .replace(/у$/, '');
};

// An editable suggestion only. Never reuse the assistant's response, an address
// in a form field, or a later turn as the destination for a saved attachment.
const documentMailFields = (user, fileName) => {
  const { metadata } = user;
  // The hybrid history wrapper is never part of the instruction: recipient and
  // subject come only from the employee's own visible text, never the wrapper.
  const text = typeof metadata?.displayText === 'string' && metadata.displayText !== user.text
    ? stripOwnContext(user.text)
    : user.text;
  if (typeof text !== 'string' || text.length > 16500 || hasForbiddenTextCharacters(text)
    || metadata?.automation || metadata?.comments?.length || user.agents?.length || user.files?.length) return null;
  const prompt = metadata?.displayText ?? text;
  if (typeof prompt !== 'string' || prompt.length > 16000) return null;
  if (prompt !== text) {
    const path = metadata?.attachments?.[0]?.path;
    if (metadata?.attachments?.length !== 1 || !/^input\/[0-9a-f]{32}\.(docx|xlsx|pptx)$/.test(path)
      || text !== `${prompt}\nAttached file: \`${path}\``) return null;
  }
  const instruction = prompt.trim();
  if (!/^(?:пожалуйста,?\s+)?(?:заполни(?:те)?|прошу заполнить|создай(?:те)?|подготовь(?:те)?|сделай(?:те)?|оформи(?:те)?|исправь(?:те)?)\s/iu.test(instruction)
    || /\p{Cf}/u.test(instruction)) return null;
  const send = /(?:[.!;]\s+|\n\s*|\s+и\s+)(?:отправь(?:те)?|пришли(?:те)?)(?:\s+(?:его|её|документ|файл|результат|копию|письмо))?(?:\s+(на(?:\s+(?:адрес|почту))?|по почте))?\s+([^\s:]+?)(?:\s+по почте)?(?=[.:]?(?:\s|$))([.:]?[\s\S]*)$/iu.exec(instruction);
  if (!send || /(?:^|[^\p{L}])(?:не|если|нельзя|отправ\p{L}*|копия|получатель)(?!\p{L})/iu.test(instruction.slice(0, send.index))) return null;
  const [, via, destination, tail] = send;
  const to = mailboxAddress(destination);
  const surname = !to && !/^на/iu.test(via ?? '') && documentSurname(destination);
  if ((!to && !surname) || instruction.split('@').length !== (to ? 2 : 1)) return null;
  let subject = fileName;
  let body = 'Добрый день!\n\nНаправляю документ во вложении.';
  const rest = tail.replace(/^\./, '').trim();
  if (rest) {
    const fields = /^(?:тема(?: письма)?:[ \t]*([^\n]+?)(?:\.\s+|\n+))?(?:текст(?: письма)?|сообщение)?:\s+([\s\S]+)$/iu.exec(rest);
    if (!fields) return null;
    subject = (fields[1] ?? subject).trim();
    body = fields[2].trim();
    if (!subject || subject.length > 500 || !body || body.length > 12000
      || /(?:^|\n)\s*(?:кому|тема|копия|скрытая копия|cc|bcc|to):/iu.test(body)) return null;
  }
  return to ? { to, subject, body } : { surname, subject, body };
};


const ATTACHMENT_PATH = /^input\/[a-f0-9]{32}\.(pdf|docx|xlsx|pptx|txt|csv|tsv|png|jpe?g|webp|gif)$/;

/**
 * Exact stock broker evidence for composer images. Every image attachment must pair
 * with exactly one files entry in the same order — same name, same pinned mime, and a
 * plain local file URI ending with the immutable input path. The URI is evidence only:
 * it is never opened or dereferenced; bytes come solely from the approved broker upload.
 */
const matchesBrokerImages = (body, attachments) => {
  const images = attachments.filter(({ path }) => Object.hasOwn(MAIL_IMAGE_MIME, path.split('.').pop()));
  if (!images.length) return isEmptyArrayOrAbsent(body, 'files');
  if (!Array.isArray(body.files) || body.files.length !== images.length) return false;
  return images.every(({ path, name, mime }, i) => {
    const item = body.files[i];
    if (!isPlainObject(item) || Object.keys(item).length !== 3 || item.name !== name || item.mime !== mime
      || mime !== MAIL_IMAGE_MIME[path.split('.').pop()] || typeof item.uri !== 'string' || item.uri.length > 4096) return false;
    if (!/^file:\/\/\/(?!\/)/.test(item.uri) || !item.uri.endsWith(`/${path}`) || /[?#\\\s]/u.test(item.uri)) return false;
    try {
      const url = new URL(item.uri);
      return url.protocol === 'file:' && !url.host && url.href === item.uri
        && !/%(?:2f|5c|00)/i.test(item.uri);
    } catch { return false; }
  });
};

/**
 * Narrow parser for exactly one shape: the stock composer submission carrying one or
 * more broker-uploaded documents (bounded, each verified independently). Same hard guards as plainComposerInput (which stays untouched
 * and keeps rejecting attachments outright) - no automation, no agents/skills or extra files,
 * no comments, no queue, no resume:false. The result is only ever a binding hint for
 * the trusted upload memory: it never decides anything about the relay itself.
 */
export const uploadedComposerInput = (message) => {
  if (!message || message.method !== 'POST' || typeof message.path !== 'string') return null;
  const queryIndex = message.path.indexOf('?');
  const pathOnly = queryIndex === -1 ? message.path : message.path.slice(0, queryIndex);
  const target = PROMPT_PATH.exec(pathOnly);
  if (!target) return null;

  const body = decodePromptBody(message);
  if (!body) return null;
  if (typeof body.id !== 'string' || !INPUT_ID.test(body.id)) return null;
  if (typeof body.text !== 'string' || body.text.length === 0 || body.text.length > 16_500) return null;
  if (hasForbiddenTextCharacters(body.text)) return null;
  if (hasOwn(body, 'delivery') && body.delivery !== null && body.delivery !== 'steer') return null;
  if (body.resume === false) return null;
  if (!isEmptyArrayOrAbsent(body, 'agents') || !isEmptyArrayOrAbsent(body, 'skills')) {
    return null;
  }

  const metadata = body.metadata;
  if (!isPlainObject(metadata)) return null;
  if (hasOwn(metadata, 'automation')) return null;
  if (!isEmptyArrayOrAbsent(metadata, 'comments')) return null;
  // A file-only submission carries an empty displayText; it never produces a prompt
  // observation text but the documents remain available for the trusted chooser.
  if (typeof metadata.displayText !== 'string' || metadata.displayText.length > 16_000) return null;
  if (hasForbiddenTextCharacters(metadata.displayText)) return null;
  if (!Array.isArray(metadata.attachments) || metadata.attachments.length < 1
    || metadata.attachments.length > 12) return null;

  const attachments = [];
  const seen = new Set();
  for (const attachment of metadata.attachments) {
    if (!isPlainObject(attachment)) return null;
    const { name, mime, path } = attachment;
    if (typeof path !== 'string' || !ATTACHMENT_PATH.test(path) || seen.has(path)) return null;
    if (typeof mime !== 'string' || mime.length > 120 || hasForbiddenTextCharacters(mime)) return null;
    if (/^image\//i.test(mime) && !Object.hasOwn(MAIL_IMAGE_MIME, path.split('.').pop())) return null;
    if (typeof name !== 'string' || !name || name.length > 150) return null;
    // The displayed name obeys exactly the attachable-document contract: no control,
    // format or bidi characters, and its suffix must agree with the immutable path.
    if (!ATTACHABLE_FILE_NAME.test(name) || /\p{Cf}/u.test(name)) return null;
    if (!name.toLowerCase().endsWith(`.${path.split('.').pop()}`)) return null;
    seen.add(path);
    attachments.push({ path, name, mime });
  }

  if (!matchesBrokerImages(body, attachments)) return null;

  // The exact stock serialization: displayText (when nonempty) followed by one
  // attachment reference line per file, in order, nothing more, nothing reordered.
  const lines = [
    ...(metadata.displayText.trim() ? [metadata.displayText] : []),
    ...attachments.map((item) => `Attached file: \`${item.path}\``),
  ];
  if (body.text !== lines.join('\n')) return null;

  return Object.freeze({
    sessionId: target[1],
    inputId: body.id,
    text: metadata.displayText,
    attachments: Object.freeze(attachments.map((item) => Object.freeze({ ...item }))),
  });
};

export const DOCUMENT_HISTORY_LIMIT = 32;

export const documentMailSuggestion = ({ data }, receipt) => {
  if (!Array.isArray(data) || data.length > DOCUMENT_HISTORY_LIMIT) return null;
  const index = data.findIndex((row) => row.id === receipt.messageId);
  const message = data[index];
  if (message?.type !== 'assistant' || message.error || !Array.isArray(message.content)) return null;
  const tool = message.content.find((part) => part.type === 'tool' && part.id === receipt.toolId);
  if (!tool?.name?.startsWith('docs_') || tool.state?.status !== 'completed') return null;
  const output = JSON.parse(tool.state.content[0].text);
  const artifact = output.artifact ?? output;
  if (artifact.sha256?.toLowerCase() !== receipt.sha256 || artifact.sizeBytes !== receipt.size) return null;

  // The local history is newest first. Both idle boundaries matter: a steer
  // can add a second user message even after the tool produced its file.
  const end = data.slice(0, index).findLastIndex((row) => row.type === 'idle');
  if (data[end]?.outcome !== 'succeeded') return null;
  const start = data.findIndex((row, i) => i > index && row.type === 'idle');
  // OpenCode 2.4.5 emits cursor.next for every nonempty page, even the last.
  if (start < 0 && data.length === DOCUMENT_HISTORY_LIMIT) return null;
  const users = data.slice(end + 1, start < 0 ? data.length : start).filter((row) => row.type === 'user');
  return users.length === 1 ? documentMailFields(users[0], receipt.fileName) : null;
};

// This only offers a picker. Never infer an original, an address or consent from
// the prompt. In particular, a dictated body is not another instruction.
const commandHeader = (text) => text.trim().split(/[:\n]/, 1)[0].replace(/\s+/g, ' ')
  .replace(/^пожалуйста,? /i, '')
  .replace(/^(ответь(?:те)?|перешли(?:те)?),? пожалуйста,? /i, '$1 ');

const sourceKind = (header) => {
  if (/^(?:ответь(?:те)?|подготовь(?:те)? ответ|прошу ответить) на (?:последнее )?письмо(?=[ ,.!?]|$)/i.test(header)) return 'reply';
  if (/^(?:перешли(?:те)?|прошу переслать) (?:последнее )?письмо(?=[ ,.!?]|$)/i.test(header)) return 'forward';
  return null;
};

const promptKeys = new Set(['id', 'text', 'files', 'agents', 'skills', 'metadata', 'delivery', 'resume']);
const metadataKeys = new Set(['displayText', 'attachments', 'comments', 'agent', 'model']);

export const mailSourceRequest = (input) => {
  if (!input) return null;
  const { text, sessionId, inputId, body } = input;
  const header = commandHeader(text);
  const kind = sourceKind(header);
  if (!kind || /(?:^|[ ,])(?:не|ни|нельзя|как|ли|если)(?=[ ,.!?]|$)/i.test(header)) return null;
  // Keep the stock composer envelope, not arbitrary role, automation or dictation hints.
  if (Object.keys(body).some((key) => !promptKeys.has(key))
    || Object.keys(body.metadata ?? {}).some((key) => !metadataKeys.has(key))) return null;
  return Object.freeze({ kind, text, sessionId, inputId });
};

// The only directory lookup shape shared with the saved-document mail form: a single
// surname match from a trusted source. Never reuse free-form text as a recipient.
export const uniqueMailContact = (name, contacts) => {
  if (!Array.isArray(contacts) || contacts.length !== 1) return null;
  const contact = contacts[0];
  if (!['exchange_gal', 'itinvent_users'].includes(contact?.source)
    || typeof contact.name !== 'string' || contact.name.length > 200 || hasForbiddenTextCharacters(contact.name)
    || /[\p{Cf}\n\t@]/u.test(contact.name) || !contact.name.toLowerCase().split(/[\s,]+/).includes(name)) return null;
  const recipient = mailboxAddress(contact.email);
  return recipient ? Object.freeze({ recipient, name: contact.name }) : null;
};

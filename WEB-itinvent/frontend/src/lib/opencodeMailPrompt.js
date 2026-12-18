/* global TextDecoder, atob */
/**
 * Trusted top-level parsing of the single stock composer prompt shape that may be
 * presented to the employee as a one-input mail draft approval. Everything here is
 * presentation gating only: the backend remains the authoritative issuer, and the
 * desktop broker re-validates the same shape independently. A null result never
 * blocks the ordinary relay — it only means "no approval panel".
 */

const PROMPT_PATH = /^\/api\/session\/(ses_[A-Za-z0-9]{26})\/prompt$/;
const INPUT_ID = /^msg_[A-Za-z0-9]{1,60}$/;
// Mirrors backend/ai_chat/draft_policy.py _ADDRESSED_MAIL_HEADER exactly: an anchored
// Cyrillic verb header, one strict ASCII mailbox, body only after newline or colon+space.
const MAIL_HEADER = /^(?:пожалуйста, )?(?:подготовь|напиши|составь|отправь) письмо(?: на(?: адрес)?| для)? ([^\s:]+?)(?:\n[\s\S]*|:\s[\s\S]*|\.)?$/i;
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
const decodePromptBody = (message) => {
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
  const { metadata, text } = user;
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

export const mailPromptCandidate = (input) => {
  const header = input && MAIL_HEADER.exec(input.text.trim());
  const recipient = header && mailboxAddress(header[1]);
  return recipient ? Object.freeze({ ...input, recipient }) : null;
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

// Only an offer to clarify an indirect request. Never reinterpret a failed
// addressed header or source selection as indirect, or use a mailbox from free-form content.
// Leading fillers of a naturally phrased request: greetings, acknowledgements
// and politeness words before the command verb. Fillers only decide whether this
// turn is watched at all; they carry no meaning for validation or consent.
const MAIL_FILLER_LEAD = String.raw`(?:(?:привет(?:ствую)?|здравствуй(?:те)?|добрый\s+(?:день|вечер|утро)|да|слушай|прошу|пожалуйста)[\s,;.!]+)*`;
const MAIL_ASK_COMMAND = new RegExp(`^${MAIL_FILLER_LEAD}(?:отправь(?:те)?|отправляй(?:те)?|напиши(?:те)?|подготовь(?:те)?|составь(?:те)?|перешли|пришли|скинь|отошли(?:те)?|send|draft|write)(?:\\s|$)`, "i");

export const canAskMailRecipient = (text) => (
  MAIL_ASK_COMMAND.test(text.trim())
  && !sourceKind(commandHeader(text))
  && !text.split(/[:\n]/, 1)[0].includes('@')
);

// A stock question is a suggestion, never consent. Only observe the owned /api/event
// stream for this plain input. No search through history or reuse of a previous answer.
const MAIL_SEND_COMMAND = new RegExp(`^${MAIL_FILLER_LEAD}(?:отправь(?:те)?|отправляй(?:те)?|отошли(?:те)?|скинь|send)(?:\\s|$)`, "i");

export const wantsMailSend = (text) => MAIL_SEND_COMMAND.test(text.trim())
  && !/(?:черновик|не отправ|не посылай|вложени|прикреп|во влож|с файлом|в копи|без отправ|draft)/i.test(text);

// Only a single surname in the addressed part of a send request. Never search
// the body, a previous turn or model-generated text for recipient candidates.
export const namedMailRecipient = (text) => {
  if (!wantsMailSend(text)) return null;
  const header = text.trim().split(/[:\n]/, 1)[0].trim();
  const contentLead = "(?:что|об|о|про|сообщи(?:те)?|передай(?:те)?|напиши(?:те)?|скажи(?:те)?|поздравь(?:те)?|напомни(?:те)?|спроси(?:те)?|предупреди(?:те)?|с текстом)(?![а-яё-])";
  // The surname either ends the command header or is followed by an explicit content
  // marker. A bare continuation (another "и Петрову" recipient, free-form names)
  // never resolves silently - ambiguity stays unresolved instead of guessing.
  const match = new RegExp(
    `^${MAIL_FILLER_LEAD}(?:отправь(?:те)?|отправляй(?:те)?|отошли(?:те)?|скинь) (?:это письмо|письмо|это|мою технику|список оборудования) ([а-яё-]{3,64})(?![а-яё-])(?:[.!]?$|(?=\\s+${contentLead}))`,
    "i",
  ).exec(header);
  if (!match || /^(ему|ей|мне|нам|всем|сюда|туда|сейчас|потом|сегодня|завтра|снова)$/i.test(match[1])) return null;
  return documentSurname(match[1]) ?? match[1].toLowerCase().replace(/([оеё]в|[иы]н)у$/, '$1');
};

export const uniqueMailContact = (name, contacts) => {
  if (!Array.isArray(contacts) || contacts.length !== 1) return null;
  const contact = contacts[0];
  if (!['exchange_gal', 'itinvent_users'].includes(contact?.source)
    || typeof contact.name !== 'string' || contact.name.length > 200 || hasForbiddenTextCharacters(contact.name)
    || /[\p{Cf}\n\t@]/u.test(contact.name) || !contact.name.toLowerCase().split(/[\s,]+/).includes(name)) return null;
  const recipient = mailboxAddress(contact.email);
  return recipient ? Object.freeze({ recipient, name: contact.name }) : null;
};

const clockTimes = (text) => new Set(
  [...text.matchAll(/(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/g)].map(([, hour, minutes]) => `${Number(hour)}:${minutes}`),
);
const calendarDays = (text) => new Set(text.match(
  /(?<!\p{L})(?:вчера|сегодня|завтра|послезавтра)(?!\p{L})|(?<!\d)(?:\d{4}-\d\d-\d\d|\d{1,2}[./]\d{1,2}[./]\d{4}|\d{1,2} (?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря))(?!\d)/gu,
));
const sameValues = (given, proposed) => given.size === proposed.size && [...given].every((value) => proposed.has(value));
const sendInstruction = /отправку.{0,40}подтверд|подтверд.{0,40}отправку|нажмите «?отправить/;

// Reject a suspect proposal as a whole. Never edit a generated letter behind the
// employee's back. A contextual "send this" can legitimately quote earlier facts.
const conflictsWithRequest = (request, { subject, body }) => {
  const content = `${subject}\n${body}`.toLowerCase().replace(/\s+/g, ' ');
  const source = request.toLowerCase().replace(/\s+/g, ' ');
  if (/(?:^|\n|[.!?]\s+)\s*с уважением(?:[,.!\s]|$)/i.test(body) && !/с уважением|подпи(?:ш|с)/.test(source)) return true;
  if (sendInstruction.test(content) && !sendInstruction.test(source)) return true;
  const separator = request.search(/(?<!\d):|\n/);
  if (separator < 0) return false;
  const instruction = request.slice(separator + 1).toLowerCase().replace(/\s+/g, ' ');
  if (/не опаздыва/.test(content) && !/опаздыва|опоздан/.test(instruction)) return true;
  if (/подтвердите|(?:прошу|просим|просьба) подтвердить/.test(content) && !/подтвер/.test(instruction)) return true;
  return !sameValues(calendarDays(instruction), calendarDays(content))
    || !sameValues(clockTimes(instruction), clockTimes(content));
};

// A model response can populate a read-only preview, never the recipient or the decision.
const previewFromReply = (text, recipient) => {
  if (typeof text !== 'string' || text.length > 13000 || hasForbiddenTextCharacters(text)) return null;
  const match = /^Кому: ([^\s]+)\nТема: ([^\n]{1,500})\n\n([\s\S]{1,12000})$/.exec(text.trim());
  if (!match || mailboxAddress(match[1]) !== recipient || !match[2].trim() || !match[3].trim()) return null;
  return Object.freeze({ subject: match[2].trim(), body: match[3].trim() });
};

export const watchMailQuestion = (input, onFinish, addressedRecipient = null, namedRecipient = null) => {
  let delivered = false;
  let form = null;
  let preliminary = null;
  let recipient = addressedRecipient;
  let preview = null;
  let brokenPreview = false;
  let remainder = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const handle = ({ type, data }) => {
    if ((type === 'form.created' ? data?.form?.sessionID : data?.sessionID) !== input.sessionId) return;
    if (type === 'session.inbox.delivered') {
      if (delivered || data.inboxID !== input.inputId) return onFinish(null);
      delivered = true;
    }
    if (!delivered) return;
    if (type === 'session.text.ended' && (recipient || (namedRecipient && !form && !preliminary))) {
      // The model can propose content, but a named mailbox must independently
      // match the portal directory before this preview is displayed.
      const proposed = recipient || mailboxAddress(/^Кому: ([^\s]+)\n/.exec(data.text)?.[1]);
      preview = proposed && previewFromReply(data.text, proposed);
      if (!recipient && preview) preview = Object.freeze({ ...preview, proposed });
      // A visible contract attempt that failed strict parsing must surface as a
      // user-facing failure notice, never as silence. The notice is presentation
      // only - it carries no authority and changes no validation outcome.
      brokenPreview = !preview && /^Кому:\s*\S/m.test(typeof data.text === "string" ? data.text : "");
    } else if (type === 'form.created') {
      preview = null;
      const { fields, id, metadata } = data.form;
      const field = fields?.[0];
      if (form || preliminary || metadata?.kind !== 'question' || typeof id !== 'string'
        || !/^frm_[A-Za-z0-9]{1,60}$/.test(id) || !Array.isArray(fields)) return onFinish(null);
      if (!fields.some((item) => item?.title === 'Получатель письма')) {
        preliminary = id;
        return;
      }
      if (fields.length !== 1 || field?.key !== 'q0' || field.type !== 'string'
        || !Array.isArray(field.options)) return onFinish(null);
      form = { id, options: field.options };
    } else if (type === 'form.replied') {
      if (preliminary && preliminary === data.id) {
        preliminary = null;
        return;
      }
      const choice = data.answer?.q0;
      const address = mailboxAddress(choice);
      if (!form || recipient || form.id !== data.id || !isPlainObject(data.answer)
        || Object.keys(data.answer).length !== 1 || !address || input.text.toLowerCase().includes(address)
        || !form.options.some((o) => o?.label === choice && o.value === choice)) return onFinish(null);
      recipient = address;
    } else if (type === 'session.execution.succeeded') {
      // A completed turn can only offer a preview. Consent is a separate portal gesture.
      if (!preliminary && preview && conflictsWithRequest(input.text, preview)) {
        return onFinish(null, null, 'content-conflict');
      }
      return onFinish(preliminary ? null : recipient, preview, brokenPreview && !preview ? 'preview-invalid' : undefined);
    } else if (['form.cancelled', 'session.deleted', 'session.inbox.cancelled',
      'session.execution.interrupted', 'session.execution.failed'].includes(type)) {
      return onFinish(null);
    }
  };

  return (base64) => {
    // Desktop coalesces complete SSE blocks and can split one across UTF-8 chunks.
    try {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const lines = (remainder + decoder.decode(bytes, { stream: true })).split('\n');
      remainder = lines.pop();
      if (remainder.length > 64 * 1024) return onFinish(null);
      for (const line of lines) {
        if (line.startsWith('data:') && /"(?:form\.|session\.(?:inbox\.|execution\.|text\.ended|deleted))/.test(line)) {
          if (handle(JSON.parse(line.slice(5)))) break;
        }
      }
    } catch {
      onFinish(null);
    }
  };
};

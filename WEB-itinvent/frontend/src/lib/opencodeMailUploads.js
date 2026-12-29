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
const REPORT_HISTORY_LIMIT = 4 * DOCUMENT_HISTORY_LIMIT;

const decodeChunk = (bodyBase64) => {
  if (typeof bodyBase64 !== 'string' || !bodyBase64) return null;
  try {
    return Uint8Array.from(atob(bodyBase64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
};

const draftTools = new Map([
  ['office.mail.send', ['office.action.mail_send_draft', 'helpdesk.request_draft']],
  ['office.mail.reply', ['office.action.mail_reply_draft']],
  ['office.mail.forward', ['office.action.mail_forward_draft']],
  ['office.task.create', ['office.action.task_create_draft']],
  ['helpdesk.request.create', ['helpdesk.request_draft']],
]);

const isDocumentDraft = (part) => /(?:office_action_(?:mail_(?:send|reply|forward)|task_create)|helpdesk_request)_draft$/.test(part.name);

/** Match the exact tool name, returned id, action type and one-use card. */
export const mailSendToolProof = (part, actionId, actionType = 'office.mail.send') => {
  if (part?.type !== 'tool' || part.executed !== false || part.state?.status !== 'completed') return false;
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
  if (!value || value.ok !== true || !draftTools.get(actionType)?.includes(value.tool_id)) return false;
  const name = 'hub_' + value.tool_id.replaceAll('.', '_');
  if (part.name !== name && part.name !== 'hub_' + name) return false;
  if (value.mcp_trust?.nonce !== match[1]) return false;
  const card = value.data?.action_card;
  return Boolean(card && card.action_type === actionType && card.status === 'pending'
    && card.confirm_required === true && card.pending_action_id === actionId && !card.dedupe_replayed);
};

export const MAIL_MATCH_PENDING = 'pending';

/** A portal hint applies only to its own newest, complete, non-automated turn. */
const latestDraft = (rows, actionId, actionType) => {
  if (!Array.isArray(rows) || !rows.length || rows.length > DOCUMENT_HISTORY_LIMIT) return null;
  if (rows[0]?.type !== 'idle') return MAIL_MATCH_PENDING;
  if (rows[0].outcome !== 'succeeded') return null;
  const end = rows.findIndex((row, i) => i > 0 && row?.type === 'idle');
  if (end < 0 && rows.length === DOCUMENT_HISTORY_LIMIT) return null;
  const turn = rows.slice(0, end < 0 ? rows.length : end);
  const user = turn.at(-1);
  if (user?.type !== 'user' || !/^msg_[A-Za-z0-9]{1,76}$/.test(user.id)
    || turn.some((row) => row?.error) || turn.filter((row) => row?.type === 'user').length !== 1
    || (user.metadata != null && (typeof user.metadata !== 'object' || Array.isArray(user.metadata)
      || Object.hasOwn(user.metadata, 'automation') || user.metadata.comments?.length))) return null;
  const tools = turn.flatMap((row) => row?.type === 'assistant' && Array.isArray(row.content)
    ? row.content.filter((part) => part?.type === 'tool') : []);
  const matches = tools.filter((part) => mailSendToolProof(part, actionId, actionType));
  if (matches.length !== 1) return null;
  return { turn, tools, draft: matches[0], input: matches[0].state.input };
};

export const editedAttachment = (rows, sessionId, actionId, actionType) => {
  const match = latestDraft(rows, actionId, actionType);
  if (!match || match === MAIL_MATCH_PENDING || match.input?.attach_edited !== true) return null;
  const { turn, tools, draft } = match;
  const docs = documentCandidates(turn, sessionId);
  if (docs.length !== 1) return null;
  const edits = tools.filter((part) => ['docs_edit_xlsx', 'docs_edit_docx', 'docs_fill_template'].includes(part.name));
  const edit = edits.find((part) => part.id === docs[0].toolId);
  // Newest-first messages: the verified edit must precede the card. Never
  // substitute an original, a previous turn or a file picked by name alone.
  if (!edit || !/\.(xlsx|docx)$/.test(docs[0].fileName)
    || turn.findIndex((row) => Array.isArray(row.content) && row.content.includes(draft)) >= turn.findIndex((row) => Array.isArray(row.content) && row.content.includes(edit))) return null;
  return docs[0];
};

export const continuationDecision = (rows, actionId, actionType) => {
  const match = latestDraft(rows, actionId, actionType);
  if (match === MAIL_MATCH_PENDING) return MAIL_MATCH_PENDING;
  return Boolean(match?.input?.continue_after_confirmation === true
    && match.tools.filter(isDocumentDraft).length === 1);
};

const mentionedFiles = (text) => new Set(typeof text === 'string' ? text.toLowerCase()
  .match(/(?<![\p{L}\p{N}_.-])[a-z0-9][a-z0-9_-]{0,94}(?: \([1-9][0-9]?\))?\.[a-z]{3,4}(?!\.?[\p{L}\p{N}_-])/gu) : []);

// Keep in sync with the archive: an initial name can describe the requested
// deliverable, not an instruction to keep every step of its creation.
const wantsSource = (text, followup = false) => {
  const words = typeof text === 'string' ? text.toLowerCase().replaceAll('ё', 'е')
    .replace(/(?:^|\s)без промежуточных (?:версий|копий|файлов)(?=$|[,.;!\s])/gu, ' ') : '';
  if (/(?:^|[^\p{L}\d_])(?:исходни|исходн(?:ый|ую|ое)|оригинал|чернов|промежуточн|начальн(?:ый|ую|ое)|перв(?:ый|ую|ое) (?:файл|верси|вариант|копи)|original|draft)/u.test(words)) return true;
  if (followup) return /(?:^|[^\p{L}\d_])(?:обе|две|2)\s+(?:верс|копи)/u.test(words);
  return /(?:^|[^\p{L}\d_])(?:обе|оба|(?:дв[ае]|2)\s+(?:файл|книг|документ|верс|вариант|копи)|несколько|отдельн|сохрани также|сохрани и |не удал|оставь|редактир|отредактир|измени|исправ|доработ|передел|во вложен|прикреплен|из вложен|из шаблон|на основе|input\/|attached file:|both|edit)/u.test(words);
};

const namedCreation = (turn, user, prompt, docs, finalText, requestedText) => {
  const first = docs.at(-1);
  const name = first.fileName.toLowerCase();
  const ext = name.split('.').at(-1);
  const names = mentionedFiles(prompt);
  if (!['xlsx', 'docx', 'pptx'].includes(ext) || names.size !== 1 || !names.has(name)
    || !/^\s*(?:пожалуйста[, ]+)?(?:создай(?:те)?|сделай(?:те)?|сформируй(?:те)?|подготовь(?:те)?|create)\s+/iu.test(prompt)
    || wantsSource(prompt) || user.metadata?.attachments?.length || user.attachments?.length || user.files?.length
    || /Attached file:|(?:^|\s)input\//iu.test(user.text ?? '')
    || turn.at(-1) !== user || turn.filter((row) => row?.type === 'user').length !== 1 || turn.some((row) => row?.error)
    || new Set(docs.map((doc) => doc.fileName.toLowerCase())).size !== docs.length) return false;
  const reply = mentionedFiles(finalText);
  const followup = mentionedFiles(requestedText);
  if (docs.slice(1).some((doc) => reply.has(doc.fileName.toLowerCase()))
    || wantsSource(requestedText, true)
    || (followup.has(name) && docs.slice(0, -1).some((doc) => followup.has(doc.fileName.toLowerCase())))) return false;
  const row = turn.find((item) => item?.id === first.messageId);
  const create = row?.content?.find((part) => part?.id === first.toolId);
  const input = create?.state?.input ?? {};
  return create?.name === 'docs_create_' + ext && typeof input === 'object' && !Array.isArray(input) && !input.templatePath;
};

/**
 * Exact-turn projection of the documents OpenCode generated in the one turn that
 * produced this waiting send or reply card. Same anchoring as the composer-upload
 * matcher: the non-replayed proof row, a fully closed succeeded turn, exactly one
 * non-automation user submission, one matching draft and no error rows. Sibling drafts are manual-only here.
 * Anything inconclusive is MAIL_MATCH_PENDING while the turn may still be
 * materializing, or null — never a guess by file name or text. A conclusive turn
 * yields the verified-receipt document candidates of exactly that turn (possibly
 * empty), useful for the employee's explicit multi-attachment bundle choice.
 */
export const finalTurnDocuments = (turn, sessionId, requestedText = '') => {
  const docs = documentCandidates(turn, sessionId);
  if (docs.length < 2) return docs;
  const last = turn.find((row) => row?.type === 'assistant');
  const finalText = Array.isArray(last?.content) ? last.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') : '';
  const user = turn.find((row) => row?.type === 'user');
  const prompt = user?.metadata?.displayText ?? user?.text;
  const named = new Set([...mentionedFiles(finalText), ...mentionedFiles(prompt), ...mentionedFiles(requestedText)]);
  const sources = new Set();
  let edits = 0;
  for (const [position, doc] of docs.entries()) {
    const index = turn.findIndex((row) => row?.id === doc.messageId);
    const part = turn[index]?.content?.find((item) => item?.id === doc.toolId);
    if (!['docs_edit_xlsx', 'docs_edit_docx', 'docs_edit_pptx', 'docs_fill_template'].includes(part?.name)) continue;
    const input = part.state.input;
    if (input?.outputPath !== 'output/' + doc.fileName || typeof input.path !== 'string') continue;
    const parents = docs.filter((item) => 'output/' + item.fileName === input.path);
    if (parents.length !== 1 || docs.filter((item) => item.fileName === doc.fileName).length !== 1) continue;
    const source = parents[0];
    if (source.fileName.split('.').at(-1) !== doc.fileName.split('.').at(-1)
      || turn.findIndex((row) => row?.id === source.messageId) <= index) continue;
    sources.add(source.key);
    if (docs[position + 1] === source && part.name === 'docs_edit_' + doc.fileName.split('.').at(-1)) edits++;
  }
  // An old requested name is not an alias. The picker can offer the real final
  // document, but only that actual name or an unambiguous generic request binds it.
  if (edits === docs.length - 1 && namedCreation(turn, user, prompt, docs, finalText, requestedText)) {
    named.delete(docs.at(-1).fileName.toLowerCase());
  }
  return docs.filter((doc) => !sources.has(doc.key) || named.has(doc.fileName.toLowerCase()));
};

export const generatedMailDocuments = (data, sessionId, actionId, actionType = 'office.mail.send', includeEarlier = false,
  complete = data?.length < DOCUMENT_HISTORY_LIMIT) => {
  if (!Array.isArray(data) || !data.length || data.length > REPORT_HISTORY_LIMIT) return null;
  const index = data.findIndex((row) => row?.type === 'assistant' && !row.error
    && Array.isArray(row.content) && row.content.some((part) => mailSendToolProof(part, actionId, actionType)));
  if (index < 0) {
    return data[0]?.type === 'idle' && data[0]?.outcome === 'succeeded' ? null : MAIL_MATCH_PENDING;
  }
  const close = data.slice(0, index).findLastIndex((row) => row?.type === 'idle');
  const open = data.findIndex((row, i) => i > index && row?.type === 'idle');
  if (close < 0) return MAIL_MATCH_PENDING;
  if (data[close]?.outcome !== 'succeeded') return null;
  if (open < 0 && !complete) return null;
  const turn = data.slice(close + 1, open < 0 ? data.length : open);
  const users = turn.filter((row) => row?.type === 'user');
  if (users.length !== 1 || users[0].error || data.indexOf(users[0]) <= index) return null;
  const tools = turn.flatMap((row) => (row?.type === 'assistant' && Array.isArray(row.content)
    ? row.content.filter((part) => part.type === 'tool')
    : []));
  const siblings = tools.filter(isDocumentDraft).length !== 1;
  if (turn.some((row) => row?.error) || (siblings && !includeEarlier)
    || tools.filter((part) => mailSendToolProof(part, actionId, actionType)).length !== 1) return null;
  const metadata = users[0].metadata ?? {};
  if (typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  if (Object.hasOwn(metadata, 'automation')) return null;
  if (Array.isArray(metadata.comments) && metadata.comments.length) return null;
  const exact = finalTurnDocuments([data[close], ...turn], sessionId)
    .map((doc) => siblings ? { ...doc, manualOnly: true } : doc);
  if (!includeEarlier || open < 0) return exact;

  // Include stock user rows with plain text as well as HUB display metadata.
  // Never infer file identity from a path in user or model text.
  const seen = new Set(exact.map((doc) => doc.fileName + ':' + doc.sha256));
  const options = [...exact];
  for (let start = open; start < data.length;) {
    let end = start + 1;
    while (end < data.length && data[end]?.type !== 'idle') end++;
    if (end === data.length && !complete) break;
    const previous = data.slice(start, end);
    const inputs = previous.filter((row) => row?.type === 'user');
    const meta = inputs[0]?.metadata ?? {};
    if (inputs.length === 1 && typeof meta === 'object' && !Array.isArray(meta)
      && !Object.hasOwn(meta, 'automation') && !meta.comments?.length
      && !previous.some((row) => row?.error)) {
      for (const doc of finalTurnDocuments(previous, sessionId, metadata.displayText ?? users[0].text)) {
        const identity = doc.fileName + ':' + doc.sha256;
        if (!seen.has(identity)) options.push({ ...doc, earlier: true });
        seen.add(identity);
      }
    }
    start = end;
  }
  return options;
};

// A draft hint alone is not consent to copy an old document to My Files.
// On ambiguous wording the card still offers the verified files for manual selection.
const requestsPreviousDocument = (text, fileName) => {
  if (typeof text !== 'string' || /Attached file:|(?:^|\s)input\//iu.test(text)) return false;
  const words = text.toLowerCase().replaceAll(fileName.toLowerCase(), ' файл ').replaceAll('ё', 'е')
    .replace(/[^\p{L}\d]+/gu, ' ').trim();
  const excluded = [
    /(?:^| )(?:без (?:влож|файл|документ|прикреп)|не (?:надо|нужно|нужен|нужна|требуется|добав|отправ|прикреп|прилож|приклад|влож|вкладыв|пересыл))/,
    /(?:^| )(?:из (?:почт|письм|моих файлов)|с компьютер|как (?:мне )?(?:отправ|прикреп|прилож)|друг(?:ой|ую|ое)|ин(?:ой|ую|ое)|скриншот|фото|without |do not |don t )/,
  ];
  if (excluded.some((pattern) => pattern.test(words))) return false;
  const names = text.match(/[\p{L}\d_().-]+\.(?:xlsx?|docx?|pptx?|pdf|csv|tsv|txt|jpg|jpeg|png|gif|zip|rar|log|eml)\b/giu) || [];
  if (names.some((name) => name.toLowerCase() !== fileName.toLowerCase())) return false;
  const ext = fileName.toLowerCase().split('.').pop();
  if ((/(?:^| )csv(?: |$)/.test(words) && ext !== 'csv')
    || (/(?:^| )tsv(?: |$)/.test(words) && ext !== 'tsv')
    || (/(?:^| )(?:pdf|пдф)(?: |$)/.test(words) && ext !== 'pdf')
    || (/(?:^| )(?:excel|эксель|xlsx)(?: |$)/.test(words) && ext !== 'xlsx')
    || (/(?:^| )(?:word|ворд|docx)(?: |$)/.test(words) && ext !== 'docx')
    || (/(?:^| )(?:таблиц[ауе]й?|книг[ау]|таблицей)(?: |$)/.test(words) && !['xlsx', 'csv', 'tsv'].includes(ext))) return false;
  if (/(?:^| )(?:напиши|подготовь|создай|оформи|отправь) (?:[^ ]+ ){0,4}(?:письмо|ответ|задачу|заявку|поручение) с (?:этим |этой )?(?:файлом|документом|таблицей|книгой|отчетом)(?: |$)/.test(words)) return true;

  const commands = /(?:^| )(?:прикрепи(?:ть|те)?|приложи(?:ть|те)?|вложи(?:ть|те)?|отправь(?:те)?|отправить|перешли(?:те)?|вышли(?:те)?|пришли(?:те)?|пошли|направь(?:те)?|отошли|send|email|attach) /g;
  const target = /^(?:(?:мне|ему|ей|им|этот|эту|это|готовый|готовую|полученный|полученную|созданный|созданную|тобой|ранее|предыдущий|предыдущую|the) )*(?:ее|его|файл|книгу|отчет|документ|таблицу|pdf|excel|word|it|file|document)(?: |$)/;
  for (const command of words.matchAll(commands)) {
    const rest = words.slice(command.index + command[0].length);
    if (target.test(rest) || /^[а-я]+ (?:этот файл|эту таблицу|этот документ|ее|его)(?: |$)/.test(rest)) return true;
  }
  return false;
};

// An explicit list is parsed from the employee's message only. The draft's
// arguments can require a count, never supply a filename or reinterpret a veto.
// "Don't send the letter" is separate from "don't attach/send this file".
const requestedPrevious = (text, options, count, allowImplicit) => {
  if (typeof text !== 'string' || text.length > 8192 || /[§?]|Attached file:|(?:^|\s)(?:input|output)\//iu.test(text)) return null;
  let request = text.toLowerCase().replaceAll('ё', 'е').trim();
  const commands = request.match(/(?:^|[\s,])(?:прикрепи|приложи|вложи)(?:те)?(?=\s)|(?:^|\s)attach(?=\s)/gu);
  if (commands?.length === 1) {
    request = request
      .replace(/(?:^|[\s,.;!])(?:(?:но|и|только) )?(?:(?:письмо|ответ|задачу|заявку) )?(?:пока )?не (?:отправляй|создавай|подтверждай)(?:те)?(?: (?:письмо|ответ|задачу|заявку))?(?=$|[,.;!])/gu, ' ')
      .replace(/(?:^|[\s,.;!])без промежуточных (?:версий|копий|файлов)(?=$|[,.;!])/gu, ' ').trim();
  }
  if (/(?:^|[^\p{L}])(?:не|нет|без|вместо|кроме|исключая|если|либо|или|without|not|don.t)(?!\p{L})/u.test(request)) return null;
  const names = [];
  const marked = request.replace(/[\p{L}\d_.-]+(?: \([1-9]\d?\))?\.(?:xlsx?|docx?|pptx?|pdf|csv|tsv|txt|jpg|jpeg|png|gif|zip|rar|log|eml)\b/gu,
    (name) => { names.push(name); return '§'; });
  if (!names.length) {
    return allowImplicit && count === 1 && options.length === 1 && requestsPreviousDocument(request, options[0].fileName)
      ? options : null;
  }
  if (commands?.length !== 1 || names.length !== count || new Set(names).size !== count) return null;
  const plain = marked.replace(/«§»|"§"|“§”|„§“|'§'/gu, '§');
  if (/[«„“"][^»“”"]*§[^»“”"]*[»“”"]/u.test(plain)
    || /(?:^|[^\p{L}])(?:из почт|из письм|из моих файлов|с компьютер|цитат|скриншот|фото|как прикреп|как прилож)/u.test(plain)) return null;
  const clauses = plain.split(/[.!;\n]+/u).filter((part) => part.includes('§'));
  if (clauses.length !== 1) return null;
  const clause = clauses[0].trim().replace(/\s+/gu, ' ').replace(/,+$/u, '').trim();
  const direct = clause.match(/(?:^|, | и )(?:прикрепи(?:те)?|приложи(?:те)?|вложи(?:те)?|attach) (.+)$/u);
  if (!direct || /(?:^| )(?:текст|тексте|напиши что|укажи что)(?!\p{L})/u.test(clause)) return null;
  const object = direct[1].replace(/^(?:к (?:письму|ответу|задаче|заявке|нему|ней) )?(?:(?:только|ровно) )?/u, '')
    .replace(/(?: к (?:письму|ответу|задаче|заявке|нему|ней)| из (?:этого (?:диалога|чата)|предыдущих сообщений|предыдущего сообщения|истории)|, котор(?:ый|ую) (?:мы создали|ты создал) в этом (?:чате|диалоге))$/u, '');
  const list = object.slice(object.indexOf('§'));
  if (count === 1 ? list !== '§' : !['§, §', '§ и §'].includes(list)) return null;
  const prefix = object.slice(0, object.indexOf('§')).trim().replace(/[:,]$/u, '')
    .replace(/(?:^| )из (?:этого (?:диалога|чата)|предыдущих сообщений|истории)$/u, '');
  const description = count === 1
    ? /^(?:(?:один |1 |этот )?(?:(?:готовый|итоговый|финальный) )?(?:файл|документ|отчет))?$/u
    : /^(?:(?:два |2 |оба |эти )?(?:(?:готовых|итоговых|финальных|готовые|итоговые|финальные) )?(?:файла|документа|файлы|документы))?$/u;
  if (!description.test(prefix)) return null;
  const selected = [];
  for (const name of names) {
    const matches = options.filter((doc) => doc.fileName.toLowerCase() === name);
    if (matches.length !== 1) return null;
    selected.push(matches[0]);
  }
  return selected;
};

const isOutput = (part) => part?.type === 'tool' && /^docs_(create_|edit_|fill_template|convert_document)/.test(part.name);

// Only the latest complete employee turn may claim verified results of this session.
// A missing receipt is not evidence that the remaining document was intended.
export const previousAttachments = (rows, sessionId, actionId, actionType, options, count) => {
  if (![1, 2].includes(count) || !Array.isArray(options) || !options.length
    || options.some((doc) => !doc.earlier || doc.manualOnly || doc.sessionId !== sessionId)
    || !Array.isArray(rows) || rows.length >= DOCUMENT_HISTORY_LIMIT) return null;
  const match = latestDraft(rows, actionId, actionType);
  if (!match || match === MAIL_MATCH_PENDING || !match.input) return null;
  const { turn, tools, input } = match;
  const user = turn.at(-1);
  const hinted = input.attach_previous === true;
  if (user.metadata?.attachments?.length || user.attachments?.length || user.files?.length
    || (typeof user.text === 'string' && /Attached file:|(?:^|\s)input\//iu.test(user.text))
    || (!hinted && (Object.hasOwn(input, 'attach_previous') || input.requires_attachment !== true))
    || input.requires_attachment === false || (input.required_attachment_count ?? (hinted ? 1 : 0)) !== count
    || input.attach_edited || ['file_ref', 'mail_attachment', 'attachment_version', 'attachment_name',
      'edit_ref', 'report_files'].some((key) => Object.hasOwn(input, key))
    || tools.filter(isDocumentDraft).length !== 1 || tools.some(isOutput)) return null;

  const text = user.metadata?.displayText ?? user.text;
  const selected = requestedPrevious(text, options, count, hinted);
  if (!selected) return null;
  const finalsOnly = /итогов|финальн|без промежуточн/iu.test(text);
  for (let start = turn.length; start < rows.length;) {
    let end = start + 1;
    while (end < rows.length && rows[end]?.type !== 'idle') end++;
    const prior = rows.slice(start, end);
    if (start === turn.length && /из\s+предыдущего\s+сообщения/iu.test(text)) {
      const current = documentCandidates(prior, sessionId);
      const prompt = prior.find((row) => row?.type === 'user');
      if (selected.some((doc) => !current.some((item) => item.key === doc.key))
        || prompt?.metadata?.attachments?.length || prompt?.attachments?.length || prompt?.files?.length
        || /Attached file:|(?:^|\s)input\//iu.test(prompt?.text ?? '')) return null;
    }
    const outputs = prior.flatMap((row) => row?.type === 'assistant' && Array.isArray(row.content)
      ? row.content.filter(isOutput) : []);
    if (outputs.length) {
      const prompts = prior.filter((row) => row?.type === 'user');
      const meta = prompts[0]?.metadata ?? {};
      const receipts = documentCandidates(prior, sessionId);
      // A failed attempt has no output receipt. Only skip it after a successful
      // retry of that tool in the same turn (newest first), for explicitly named files.
      const writes = outputs.filter((part, i) => {
        if (part.state?.status !== 'error' || part.state.error?.type !== 'tool.execution' || part.state.content
          || !/^docs_(?:create|edit)_(?:xlsx|docx|pptx)$/.test(part.name)
          || !selected.every((doc) => text.toLowerCase().includes(doc.fileName.toLowerCase()))) return true;
        const edit = part.name.startsWith('docs_edit_');
        const input = part.state.input;
        const failedPath = edit ? input?.outputPath : input?.path;
        if (typeof failedPath !== 'string' || !failedPath.startsWith('output/')
          || (edit && typeof input.path !== 'string')) return true;
        const conflict = selected.find((doc) => 'output/' + doc.fileName.toLowerCase() === failedPath.toLowerCase());
        return !outputs.slice(0, i).some((next) => {
          if (next.name !== part.name || next.state?.status !== 'completed'
            || (edit && next.state.input?.path !== input.path)) return false;
          const row = prior.find((item) => item?.type === 'assistant' && item.content?.includes(next));
          const retry = receipts.find((doc) => doc.messageId === row?.id && doc.toolId === next.id);
          // Never revive an older file when its requested replacement failed.
          return retry && (!conflict || conflict.key === retry.key);
        });
      });
      if (finalsOnly && writes.some((part) => !part.name.startsWith('docs_create_') && selected.some((doc) =>
        part.state?.input?.path === 'output/' + doc.fileName))) return null;
      if (prompts.length !== 1 || typeof meta !== 'object' || Array.isArray(meta)
        || Object.hasOwn(meta, 'automation') || meta.comments?.length || prior.some((row) => row?.error)
        || receipts.length !== writes.length || receipts.some((item) => selected.some((doc) =>
          item.fileName.toLowerCase() === doc.fileName.toLowerCase() && (item.sha256 !== doc.sha256 || item.size !== doc.size)))) return null;
    }
    start = end;
  }
  return selected;
};

export const previousAttachment = (rows, sessionId, actionId, actionType, options) =>
  previousAttachments(rows, sessionId, actionId, actionType, options, 1)?.[0] ?? null;

/**
 * Proof-first exact-turn matcher. The pending-action proof row anchors the turn; the
 * single user submission inside exactly that turn must carry exactly one attachment
 * that is exactly one of the bound candidates. Anything else — coalesced turns,
 * generated or edited documents in the same turn, automation, multiple matches —
 * means no automatic attach, never a latest-by-name or latest-by-time guess.
 * Returns the bound candidate, MAIL_MATCH_PENDING while the turn may still be
 * materializing, or null for a conclusive non-match.
 */
export const matchMailUploadTurn = (data, actionId, candidates, actionType = 'office.mail.send') => {
  // The composer sees a single page. A full page may hide a competing earlier
  // report that the paginated picker offers, so require a manual choice there.
  if (!Array.isArray(data) || !data.length || data.length >= DOCUMENT_HISTORY_LIMIT) return null;
  if (!Array.isArray(candidates) || !candidates.length) return null;

  const index = data.findIndex((row) => row?.type === 'assistant' && !row.error
    && Array.isArray(row.content) && row.content.some((part) => mailSendToolProof(part, actionId, actionType)));
  if (index < 0) {
    // The tool result lands before the closing idle: once a successful close leads the
    // history without this proof, the scan is conclusive rather than a race.
    return data[0]?.type === 'idle' && data[0]?.outcome === 'succeeded' ? null : MAIL_MATCH_PENDING;
  }
  const close = data.slice(0, index).findLastIndex((row) => row?.type === 'idle');
  const open = data.findIndex((row, i) => i > index && row?.type === 'idle');
  if (close < 0) return MAIL_MATCH_PENDING;
  if (data[close]?.outcome !== 'succeeded') return null;
  const turn = data.slice(close + 1, open < 0 ? data.length : open);
  const users = turn.filter((row) => row?.type === 'user');
  if (users.length !== 1 || users[0].error || data.indexOf(users[0]) <= index) return null;
  const tools = turn.flatMap((row) => (row?.type === 'assistant' && Array.isArray(row.content)
    ? row.content.filter((part) => part.type === 'tool')
    : []));
  if (turn.some((row) => row?.error)
    || tools.some((part) => part.state?.input?.attach_edited === true || part.state?.input?.attach_previous === true)
    || tools.some((part) => /^docs_(create_|edit_|fill_template|convert_document)/.test(part.name))
    || tools.filter(isDocumentDraft).length !== 1) return null;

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

export const confirmedActionPrompt = (card) => {
  const result = card?.result;
  const mail = ['office.mail.send', 'office.mail.reply', 'office.mail.forward'].includes(card?.action_type);
  if (!card || (!mail && card?.action_type !== 'office.task.create') || card.status !== 'confirmed'
    || result?.success !== true || result.outcome === 'unknown' || result.send_outcome === 'unknown'
    || (mail && result.ok !== true) || typeof card.id !== 'string' || !card.id) return null;
  const text = (mail ? 'Письмо отправлено.' : 'Задача создана.')
    + ' HUB подтвердил успех. Продолжи только следующий запрошенный шаг исходного поручения. Не повторяй выполненное действие.';
  return { id: 'msg_hub' + card.id.replaceAll('-', ''), text, metadata: { displayText: text } };
};

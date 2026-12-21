/* global TextEncoder, atob, btoa, clearTimeout, setTimeout */
const formats = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
// Archive-migration staging only: the trusted local-history file the employee already
// inspected in the portal. The catalog template flow never accepts these types.
const stagedFormats = {
  ...formats,
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  pdf: 'application/pdf',
};
const stagedExtension = /\.(docx|xlsx|pptx|md|txt|csv|tsv|pdf)$/i;
const command = /^(?:пожалуйста,?[ \t]+)?(?:заполни(?:те)?|прошу заполнить)(?:,?[ \t]+пожалуйста,?)?[ \t]+/iu;
const formName = /^(?:корпоративн(?:ый|ую)[ \t]+)?(?:бланк|шаблон|форму|заявление|служебную записку|авансовый отч[её]т)(?=$|[\s:«"])/iu;
const quotedName = /^(?:«([^»\n]+)»|"([^"\n]+)")(?=[ \t]*(?:$|[:\n]))/u;
// Search uses a GET URL. Never copy arbitrary prompt text, even a quoted title,
// into the URL. The employee can refine or clear this hint in the picker.
const searchTerms = [
  [/^отпуск/u, 'отпуск'],
  [/^отгул/u, 'отгул'],
  [/^командиров/u, 'командировка'],
  [/^авансов/u, 'авансовый отчёт'],
  [/^(?:удал[её]н|дистанц)/u, 'удалённая работа'],
  [/^служебн/u, 'служебная записка'],
  [/^увольнен/u, 'увольнение'],
  [/^больничн/u, 'больничный'],
];

function templateQuery(text) {
  const prefix = command.exec(text.trim());
  if (!prefix) return null;
  const rest = prefix.input.slice(prefix[0].length);
  const quoted = quotedName.exec(rest);
  if (!quoted && !formName.test(rest)) return null;
  const title = quoted ? quoted[1] || quoted[2] : rest.split(/[:\n,;]/u, 1)[0];
  const words = title.toLowerCase().match(/[а-яё]+/gu) || [];
  const matches = searchTerms.filter(([pattern]) => words.some((word) => pattern.test(word)));
  return matches.length === 1 ? matches[0][1] : '';
}
const MAX_BYTES = 8 * 1024 * 1024;
const CHUNK = 64 * 1024;
const failure = 'Не удалось приложить бланк. Проверьте версию и повторите поручение.';

const encode = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
};

// Only the HUB dialog can supply bytes. The frame supplies a prompt, never a
// catalog id, local path, upload acknowledgement, or permission to attach.
export function createTemplatePrompt({
  instanceId, notify, ready, randomId, accept, sendHost, cancelHost, forward, reject, now,
  onStagedForwarded,
}) {
  let pending = null;
  let chunk = null;
  const seen = new Set();

  const clear = () => {
    clearTimeout(pending.timer);
    clearTimeout(pending.retry);
    pending = null;
    if (chunk) {
      const id = chunk.requestId;
      chunk = null;
      cancelHost(id);
    }
    notify(null);
  };

  const cancel = (reason = 'Выбор бланка отменён.') => {
    if (!pending) return;
    const { requestId } = pending.info;
    clear();
    reject(requestId, reason);
  };

  const offer = (input, message, staged = null) => {
    if (!notify || !input) return false;
    // A staged archive file needs no command phrasing: the trusted portal confirmation
    // shows the actual prompt and the file name, so every plain composer submission
    // becomes an explicit decision instead of a silent fileless send.
    const query = staged ? '' : templateQuery(input.text);
    if (query === null) return false;
    const key = `${input.sessionId}:${input.inputId}`;
    if (pending || seen.has(key) || seen.size >= 4096) {
      reject(message.requestId, 'Бланк для этого поручения уже запрашивался. Отправьте новое поручение.');
      return true;
    }
    seen.add(key);
    const info = Object.freeze({
      instanceId, requestId: message.requestId, sessionId: input.sessionId, text: input.text, query,
      ...(staged ? { staged } : {}),
    });
    // Settle before the stock frame's 60 s response-header timeout.
    const timer = setTimeout(() => cancel('Время выбора бланка истекло. Повторите поручение.'), 50_000);
    pending = { info, timer, input, message, deadline: now() + 50_000, ...(staged ? { staged } : {}) };
    notify(info);
    return true;
  };

  const valid = () => pending && ready() && pending.current() && now() < pending.deadline;

  // The frame can already be interactive while the local Office MCP is still starting.
  const checkCatalog = () => {
    if (!valid()) return cancel(failure);
    const requestId = `req_${randomId()}`;
    const message = { version: 1, type: 'opencode.apiRequest', instanceId, requestId, method: 'GET', path: '/api/mcp' };
    chunk = { requestId, catalog: true, started: false, response: '' };
    if (!accept(message) || !sendHost(message)) cancel(failure);
  };

  const sendChunk = () => {
    if (!valid()) return cancel(failure);
    const { bytes, offset, id, ext } = pending;
    const end = Math.min(offset + CHUNK, bytes.length);
    const last = end === bytes.length;
    const requestId = `req_${randomId()}`;
    const message = {
      version: 1, type: 'opencode.apiRequest', instanceId, requestId, method: 'POST',
      path: `/api/hub-documents/upload?id=${id}&ext=${ext}&last=${Number(last)}`,
      bodyBase64: encode(bytes.subarray(offset, end)),
    };
    pending.offset = end;
    chunk = { requestId, last, started: false, response: '' };
    if (!accept(message) || !sendHost(message)) cancel(failure);
  };

  const decide = (info, file, current) => {
    if (!pending || info !== pending.info) return false;
    if (!file) {
      cancel();
      return true;
    }
    if (pending.bytes) return false;
    const table = pending.staged ? stagedFormats : formats;
    const ext = (pending.staged ? stagedExtension : /\.(docx|xlsx|pptx)$/i).exec(file.name)?.[1]?.toLowerCase();
    if (!ext || !table[ext] || !(file.bytes instanceof Uint8Array) || !file.bytes.length || file.bytes.length > MAX_BYTES
        || !current() || !ready() || now() >= pending.deadline) return false;
    const id = randomId();
    const path = `input/${id}.${ext}`;
    const { body, text } = pending.input;
    const metadata = { ...body.metadata, displayText: text, attachments: [{ name: file.name, mime: table[ext], path }] };
    const payload = new TextEncoder().encode(JSON.stringify({
      ...body, text: `${text}\nAttached file: \`${path}\``, metadata,
    }));
    if (payload.length > 48 * 1024) return false;
    Object.assign(pending, { current, id, ext, path, bytes: file.bytes.slice(), offset: 0, bodyBase64: encode(payload) });
    checkCatalog();
    return true;
  };

  const handleCatalog = (response) => {
    let status;
    try {
      const { data } = JSON.parse(response);
      status = data.find((item) => item.name === 'docs')?.status?.status;
    } catch {
      return cancel(failure);
    }
    if (status === 'connected') return sendChunk();
    if (status && status !== 'pending') return cancel('Инструменты работы с документами недоступны.');
    pending.retry = setTimeout(checkCatalog, 500);
  };

  const consume = (message) => {
    if (!chunk || chunk.requestId !== message.requestId) return false;
    if (!valid()) cancel(failure);
    else if (message.type === 'opencode.responseStart' && !chunk.started && message.status === (chunk.catalog || chunk.last ? 200 : 204)) {
      chunk.started = true;
    } else if (message.type === 'opencode.responseData' && chunk.started && (chunk.catalog || chunk.last) && message.dataBase64.length <= 1024) {
      chunk.response += atob(message.dataBase64);
      if (chunk.response.length > 512) cancel(failure);
    } else if (message.type === 'opencode.responseEnd' && chunk.started && !message.error) {
      const completed = chunk;
      chunk = null;
      if (completed.catalog) handleCatalog(completed.response);
      else if (!completed.last) sendChunk();
      else {
        let path;
        try { path = JSON.parse(completed.response).path; } catch { /* fail closed */ }
        if (path !== pending.path) cancel(failure);
        else {
          const prompt = { ...pending.message, bodyBase64: pending.bodyBase64 };
          // The staged archive file stays in the portal until the exact prompt carrying
          // it has actually been handed to the host; capture it before clear() drops
          // the pending state and report success by file identity only.
          const stagedFile = pending.info.staged ?? null;
          clear();
          const posted = forward(prompt);
          if (posted !== false && stagedFile) {
            try { onStagedForwarded?.(stagedFile); } catch { /* presentation is best-effort */ }
          }
        }
      }
    } else cancel(failure);
    return true;
  };

  return {
    offer, consume, decide, cancel,
    owns: (id) => pending?.info.requestId === id,
    interrupt: (session) => { if (pending && pending.input.sessionId === session) cancel(); },
  };
}

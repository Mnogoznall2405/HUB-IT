import { verifiedDocumentReceipt } from './opencodeDocumentCandidates';
import { mailSendToolProof } from './opencodeMailUploads';

const identifier = (name) => typeof name === 'string' && /^[a-zA-Z0-9_.-]{1,96}$/.test(name);
const uuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const validFile = (file) => typeof file?.name === 'string' && file.name.length > 0
  && file.name.length <= 360 && Array.from(file.name).length <= 180
  && file.name.trim() === file.name && !file.name.endsWith('.')
  && !/[<>:"/\\|?*\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(file.name)
  && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i.test(file.name.split('.')[0].trimEnd())
  && Number.isSafeInteger(file.size) && file.size >= 1
  && typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256);

export const hidden = (item) => [item, item?.metadata].some((value) =>
  value?.hidden || value?.ignored || value?.synthetic || value?.automation);

// A server checkpoint is conversation context only. Never copy arbitrary
// response fields, tool arguments, output text or paths into a new request.
export const workState = (work) => {
  if (!Array.isArray(work?.steps) || work.steps.length > 24 || !work.steps.every(identifier)
    || !Array.isArray(work.files) || work.files.length > 8 || !work.files.every(validFile)
    || !Array.isArray(work.cards) || work.cards.length > 8 || !work.cards.every(uuid)) return null;
  const { steps, files, cards } = work;
  if (!steps.length && !files.length && !cards.length) return null;
  return { steps, files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })), cards };
};

export const resumeCandidate = (value) => {
  if (!uuid(value?.id) || !uuid(value.original_id) || !identifier(value.action_type)
    || value.status !== 'confirmed' || value.result?.success !== true || value.result.ok !== true
    || Object.keys(value.result).length !== 2) return null;
  return { id: value.id, original_id: value.original_id, action_type: value.action_type,
    status: 'confirmed', result: { success: true, ok: true } };
};

const draftId = (part) => {
  const text = part.state.content?.[0]?.text;
  if (typeof text !== 'string' || text.length > 65_536) return null;
  try {
    const card = JSON.parse(text.split('\n', 2)[1])?.data?.action_card;
    const id = card?.pending_action_id;
    return uuid(id) && mailSendToolProof(part, id, card.action_type) ? id : null;
  } catch {
    return null;
  }
};

// Rows are newest first, bounded by the exact matching employee input.
export const collectWork = (rows, sessionId) => {
  const steps = [];
  const files = [];
  const cards = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.type !== 'assistant' || row.error || hidden(row) || !Array.isArray(row.content)) continue;
    for (const part of row.content) {
      if (part?.type !== 'tool' || part.executed !== false || part.state?.status !== 'completed'
        || !identifier(part.name) || part.name === 'subagent' || hidden(part) || hidden(part.state)) continue;
      if (steps.length < 24) steps.push(part.name);
      if (hidden(part.state.content?.[0])) continue;
      if (part.name.startsWith('docs_') && files.length < 8) {
        const receipt = verifiedDocumentReceipt(row, part, sessionId);
        if (receipt) {
          const file = { name: receipt.fileName, sha256: receipt.sha256, size: receipt.size };
          if (validFile(file) && !files.some((f) => f.name === file.name && f.sha256 === file.sha256)) files.push(file);
        }
      }
      if (part.name.endsWith('_draft') && cards.length < 8) {
        const id = draftId(part);
        if (id && !cards.includes(id)) cards.push(id);
      }
    }
  }
  return workState({ steps, files, cards });
};

// Keep whole names and the warning even when the reply itself is clipped.
export const workSummary = (work, brief) => {
  const steps = [...new Set(work.steps)].slice(brief ? -1 : -4).join(', ');
  const names = work.files.slice(brief ? -1 : -3).map((file) => file.name).join(', ');
  return [
    'Сверьте статус и не повторяйте выполненные действия.',
    steps && 'Последние инструменты — ' + steps + '.',
    names && 'Указаны файлы ' + names + '. Доступность на этом устройстве не проверена.',
    work.cards.length && 'Карточек в истории — ' + work.cards.length + '. Отправка требует отдельной проверки.',
  ].filter(Boolean).join(' ');
};

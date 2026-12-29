import { formatFileSize } from './myFilesPreview';

// Single copy of the pinned saved-document label used by the action card bubble,
// the mail edit dialog and the draft creation dialog. The pin is trusted server
// metadata: file name, exact size and digest prefix — never bytes or paths.
export const savedDocumentDigestPrefix = (sha256) => String(sha256 || '').slice(0, 12);

// For tasks and requests the server must clear the flag before confirmation.
// Older mail revisions can keep it after all the verified files are pinned.
export const waitingForDocument = (target, taskDraft) => {
  if (target?.requires_attachment !== true) return false;
  if (taskDraft) return true;
  const more = target.additional_documents ?? [];
  if (!Array.isArray(more)) return true;
  const pins = [target.saved_document, ...more];
  return (target.required_attachment_count != null && target.required_attachment_count !== pins.length)
    || pins.some((pin) => !pin?.file_name?.trim?.() || !Number.isSafeInteger(pin.size) || pin.size <= 0
      || !/^[a-f0-9]{64}$/i.test(pin.sha256));
};

export const formatPinnedSavedDocument = (pin) => {
  if (!pin || typeof pin !== 'object') return '';
  const name = String(pin.file_name || '').trim();
  if (!name) return '';
  const size = Number(pin.size || 0);
  const digest = savedDocumentDigestPrefix(pin.sha256);
  return [
    name,
    size > 0 ? formatFileSize(size) : '',
    digest ? `SHA-256: ${digest}…` : '',
  ].filter(Boolean).join(' · ');
};

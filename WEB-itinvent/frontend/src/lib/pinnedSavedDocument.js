import { formatFileSize } from './myFilesPreview';

// Single copy of the pinned saved-document label used by the action card bubble,
// the mail edit dialog and the draft creation dialog. The pin is trusted server
// metadata: file name, exact size and digest prefix — never bytes or paths.
export const savedDocumentDigestPrefix = (sha256) => String(sha256 || '').slice(0, 12);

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

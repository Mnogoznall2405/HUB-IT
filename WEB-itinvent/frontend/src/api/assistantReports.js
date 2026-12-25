import { apiClient } from './http';

const formats = {
  'fleet.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'cleaning.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'support.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const sha256Hex = async (bytes) => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

// The frozen bytes of one pending mail card: exact filename allowlist, exact
// pinned size and digest verified before anything reaches the browser download.
export async function loadPinnedReport(actionId, pin, signal) {
  const name = typeof pin?.file_name === 'string' ? pin.file_name : '';
  if (!Object.hasOwn(formats, name)) throw new Error('Неизвестный отчёт');
  const id = String(actionId || '').trim();
  if (!id) throw new Error('Карточка недоступна');
  const { data, headers } = await apiClient.get(`/assistant/reports/mail/${encodeURIComponent(id)}/${name}`, {
    signal, responseType: 'arraybuffer', timeout: 60000,
  });
  const type = formats[name];
  const bytes = new Uint8Array(data);
  if (headers?.['content-type']?.split(';')[0] !== type || bytes.length < 4
    || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) {
    throw new Error('Не удалось получить документ');
  }
  if (bytes.length !== Number(pin.size) || (await sha256Hex(bytes)) !== String(pin.sha256 || '').toLowerCase()) {
    throw new Error('Документ не совпал с закреплённым в письме');
  }
  return new globalThis.File([bytes], name, { type });
}
import { apiClient } from './http';

const formats = {
  'fleet.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'cleaning.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'support.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export async function loadAssistantReport(name, params, signal) {
  if (!Object.hasOwn(formats, name)) throw new Error('Неизвестный отчёт');
  const { data, headers } = await apiClient.get(`/assistant/reports/${name}`, {
    params, signal, responseType: 'arraybuffer', timeout: 60000,
  });
  const type = formats[name];
  const bytes = new Uint8Array(data);
  if (headers?.['content-type']?.split(';')[0] !== type || bytes.length < 4
    || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) {
    throw new Error('Не удалось получить документ');
  }
  return new globalThis.File([bytes], name, { type });
}

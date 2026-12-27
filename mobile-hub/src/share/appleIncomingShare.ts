import { randomUUID } from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import { clearSharedPayloads, getSharedPayloads } from 'expo-sharing';
import { sanitizeNativeFileName, validateUploadFile } from '../files/filePolicy';
import type { NativePickedFile } from '../files/nativeFilePicker';

const GROUP = 'group.ru.zsgp.hubit.mobile';
type Source = { file: File; directory: Directory; mimeType: string; name: string };
const pending = new Map<string, Source[]>();

function removeDirectory(directory: Directory) {
  try { if (directory.exists) directory.delete(); } catch { /* Already removed by the system. */ }
}

function takePayloads() {
  // Read only the payload from our own extension. Resolving a shared URL
  // would contact its host before the user even chooses a destination.
  const payloads = getSharedPayloads();
  if (payloads.length) clearSharedPayloads();
  const files: Source[] = [];
  const text: string[] = [];
  for (const payload of payloads) {
    if (payload.shareType === 'url' || payload.shareType === 'text') {
      text.push(payload.value);
      continue;
    }
    const group = Paths.appleSharedContainers[GROUP];
    if (!group || !payload.value.startsWith('file:///')) continue;
    // The extension creates one UUID subdirectory per attachment, even for
    // identically named files. Never read or remove arbitrary sender paths.
    const match = /\/(HubitShare-[a-f0-9-]{36})\/([^/]+)$/i.exec(payload.value);
    if (!match) continue;
    const directory = new Directory(group, match[1]);
    const file = new File(payload.value);
    const canonical = (uri: string) => uri.replace(/^file:\/\/\/private\//, 'file:///').replace(/\/$/, '');
    if (canonical(file.parentDirectory.uri) !== canonical(directory.uri)) continue;
    files.push({ file, directory, name: sanitizeNativeFileName(decodeURIComponent(match[2])),
      mimeType: payload.mimeType || 'application/octet-stream' });
  }
  return { text: text.join('\n'), files };
}

export function takeAppleShare(limit: number) {
  const { files, text } = takePayloads();
  if (!files.length && !text.trim()) return null;
  const id = randomUUID();
  const base = { id, receivedAt: Date.now(), subject: '', mimeType: 'text/plain' };
  if (files.length > limit) {
    files.forEach(item => removeDirectory(item.directory));
    return { ...base, tooManyFiles: true, text: '' };
  }
  if (files.length) pending.set(id, files);
  return { ...base, text, files: files.map(({ name, mimeType, file }) => ({ name, mimeType, size: file.size })) };
}

export async function copyAppleShare(id: string): Promise<NativePickedFile[]> {
  const sources = pending.get(id);
  if (!sources) return [];
  const copied: NativePickedFile[] = [];
  const local = new Directory(Paths.cache, 'hubit-incoming', id);
  local.create({ intermediates: true, idempotent: true });
  try {
    for (const [index, item] of sources.entries()) {
      if (pending.get(id) !== sources) break;
      let info;
      try {
        info = validateUploadFile({ name: item.name, mimeType: item.mimeType, size: item.file.size });
      } catch {
        continue;
      }
      const target = new File(local, index + '-' + info.name);
      await item.file.copy(target);
      copied.push({
        uri: target.uri, name: info.name, size: info.size, mimeType: info.mimeType || 'application/octet-stream',
        source: info.mimeType?.startsWith('image/') ? 'gallery' : 'document',
      });
    }
    if (pending.get(id) !== sources) {
      removeDirectory(local);
      return [];
    }
    sources.forEach(item => removeDirectory(item.directory));
    pending.delete(id);
    return copied;
  } catch (error) {
    removeDirectory(local);
    throw error;
  }
}

export function discardAppleShare(id: string) {
  pending.get(id)?.forEach(item => removeDirectory(item.directory));
  pending.delete(id);
  if (/^[a-f0-9-]{36}$/i.test(id)) removeDirectory(new Directory(Paths.cache, 'hubit-incoming', id));
}

export function clearAppleShares() {
  for (const id of pending.keys()) discardAppleShare(id);
  try { takePayloads().files.forEach(item => removeDirectory(item.directory)); }
  catch { /* Simulator and Expo Go builds can lack the App Group. */ }
}

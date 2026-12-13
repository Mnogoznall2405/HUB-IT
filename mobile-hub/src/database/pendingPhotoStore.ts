import { Directory, File, Paths } from 'expo-file-system';
import { addNativeSnapshotClearListener } from '../cache/nativeSnapshotCache';

// Очередь фото, которые ещё не дошли до сервера. Живёт на диске приложения, чтобы
// снимки со сканера не пропали, если приложение закрыли или система его выгрузила.
// Каждому снимку сохраняется своя копия: кэш камеры система может чистить.

const DIRECTORY_NAME = 'hubit-photo-uploads';
const INDEX_FILE_NAME = 'queue.json';

export type PendingPhoto = {
  id: string;
  /** Владелец снимка: чужие снимки не загружаются под другой учётной записью. */
  userId: number;
  itemId: number;
  databaseId: string;
  invNo: string;
  /** Отложенное связывание: строка каталога без id — itemId выясняется при первой сети. */
  serialNo?: string;
  resolveOnReconnect?: boolean;
  file: { uri: string; name: string; mimeType: string; size?: number };
  /** Копия на диске пропала или урезана: снимок не исчезает молча, но и не уходит битым. */
  unavailable?: boolean;
};

function directory(): Directory {
  const dir = new Directory(Paths.document, DIRECTORY_NAME);
  dir.create({ intermediates: true, idempotent: true });
  return dir;
}

function indexFile(): File {
  return new File(directory(), INDEX_FILE_NAME);
}

export class PendingPhotoIndexError extends Error {}

// Читаем строго: нечитаемый или битый индекс — это НЕ пустая очередь. Иначе
// первый же write после сбоя чтения затёр бы все ещё не отправленные снимки.
function readIndex(): PendingPhoto[] {
  const file = indexFile();
  if (!file.exists) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.textSync());
  } catch {
    throw new PendingPhotoIndexError('Очередь фото повреждена на устройстве');
  }
  if (!Array.isArray(parsed)) throw new PendingPhotoIndexError('Очередь фото повреждена на устройстве');
  return parsed.filter((entry) => entry && entry.id && entry.file?.uri);
}

// Записи меняются строго по очереди: параллельные read-modify-write потеряли бы снимок.
let chain: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => T | Promise<T>): Promise<Awaited<T>> {
  const run = chain.then(task, task) as Promise<Awaited<T>>;
  chain = run.catch(() => undefined);
  return run;
}

// Индекс перезаписывается через временный файл: обрыв записи не оставляет
// половину JSON. Прежняя версия уходит в .bak до конца проверенной замены.
// File.move/copy — асинхронные и МЕНЯЮТ uri исходного объекта, поэтому все
// обращения идут через свежие экземпляры, привязанные к путям (как nativeSnapshotStorage).
async function writeIndex(entries: PendingPhoto[]): Promise<void> {
  const file = indexFile();
  const tmpPath = `${directory().uri}/${INDEX_FILE_NAME}.tmp`;
  const bakPath = `${directory().uri}/${INDEX_FILE_NAME}.bak`;
  const payload = JSON.stringify(entries);
  let backupReady = false;
  let moveStarted = false;
  try {
    const staging = new File(tmpPath);
    if (staging.exists) staging.delete();
    staging.create({ intermediates: true });
    staging.write(payload);
    if (!new File(tmpPath).exists || new File(tmpPath).textSync() !== payload) {
      throw new Error('Не удалось проверить очередь фото на диске');
    }
    if (file.exists) {
      await new File(file.uri).copy(new File(bakPath), { overwrite: true });
      backupReady = true;
    }
    moveStarted = true;
    await new File(tmpPath).move(new File(file.uri), { overwrite: true });
    if (!indexFile().exists || indexFile().textSync() !== payload) {
      throw new Error('Не удалось проверить очередь фото на диске');
    }
  } catch (cause) {
    // Замена не удалась: прежний индекс восстанавливаем из резерва, staging убираем.
    try { const staging = new File(tmpPath); if (staging.exists) staging.delete(); } catch { /* лучшее усилие */ }
    if (moveStarted && backupReady) {
      try { await new File(bakPath).copy(new File(file.uri), { overwrite: true }); } catch { /* лучшее усилие */ }
    }
    throw cause;
  }
  try { const bak = new File(bakPath); if (bak.exists) bak.delete(); } catch { /* резерв больше не нужен */ }
}

// Основной индекс отсутствует, но остался резерв незавершённой записи: очередь жива в нём.
function readIndexWithBackup(): PendingPhoto[] {
  const file = indexFile();
  if (file.exists) return readIndex();
  const bak = new File(directory(), `${INDEX_FILE_NAME}.bak`);
  if (!bak.exists) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(bak.textSync());
  } catch {
    throw new PendingPhotoIndexError('Очередь фото повреждена на устройстве');
  }
  if (!Array.isArray(parsed)) throw new PendingPhotoIndexError('Очередь фото повреждена на устройстве');
  return parsed.filter((entry) => entry && entry.id && entry.file?.uri);
}

// Запись валидна только для конкретного владельца с непустой базой и инв. номером;
// itemId — положительное целое либо явный отложенный 0. Доступность файла — отдельно:
// пропавшая копия не делает запись несуществующей, она помечается unavailable.
function validRestoredScope(entry: PendingPhoto, userId: number): boolean {
  if (Number(entry.userId) !== Number(userId) || !(Number(userId) > 0)) return false;
  if (!String(entry.databaseId || '').trim() || !String(entry.invNo || '').trim()) return false;
  const itemId = Number(entry.itemId);
  const deferred = entry.resolveOnReconnect === true && itemId === 0;
  if (!deferred && (!Number.isSafeInteger(itemId) || itemId <= 0)) return false;
  return true;
}

function fileUnavailable(entry: PendingPhoto): boolean {
  try {
    const copy = new File(entry.file.uri);
    if (!copy.exists || !copy.size) return true;
    if (Number(entry.file.size || 0) > 0 && copy.size !== Number(entry.file.size)) return true;
    return false;
  } catch {
    return true;
  }
}

export function persistPendingPhoto(entry: Omit<PendingPhoto, 'file'> & {
  file: { uri: string; name: string; mimeType: string; size?: number };
}): Promise<PendingPhoto | null> {
  ensureClearListener();
  return serialized(async () => {
    let copy: File | null = null;
    try {
      const source = new File(entry.file.uri);
      if (!source.exists) return null;
      const extension = /\.([A-Za-z0-9]{2,5})$/.exec(entry.file.name)?.[1] || 'jpg';
      copy = new File(directory(), `${entry.id}.${extension}`);
      // File.copy() is async: index must be written only after it settles.
      await source.copy(copy);
      // Битая копия не считается сохранением: пустой или урезанный файл на диске
      // хуже честной ошибки — загрузка бы ушла обрезанной или не ушла вовсе.
      const copiedFile = new File(copy.uri);
      const sourceSize = Number(source.size || entry.file.size || 0);
      if (!copiedFile.exists || !copiedFile.size || (sourceSize > 0 && copiedFile.size !== sourceSize)) {
        try { if (copiedFile.exists) copiedFile.delete(); } catch { /* лучшее усилие */ }
        return null;
      }
      const stored: PendingPhoto = { ...entry, file: { ...entry.file, uri: copy.uri, size: copiedFile.size } };
      await writeIndex([...readIndexWithBackup().filter((item) => item.id !== entry.id), stored]);
      return stored;
    } catch {
      // Нет места или файла: вызывающий код показывает честную ошибку сохранения.
      try { if (copy && copy.exists) copy.delete(); } catch { /* лучшее усилие */ }
      return null;
    }
  });
}

export function removePendingPhoto(id: string): Promise<void> {
  return serialized(async () => {
    try {
      const entries = readIndexWithBackup();
      const target = entries.find((item) => item.id === id);
      await writeIndex(entries.filter((item) => item.id !== id));
      if (target) {
        const copy = new File(target.file.uri);
        if (copy.exists) copy.delete();
      }
    } catch {
      // Лишняя запись не страшна: сервер не создаст дубль, повторная загрузка вернёт то же фото.
    }
  });
}

// Отложенное связывание техники без id: как только сеть вернула настоящий itemId,
// записываем его в дисковую очередь ДО первого POST — повтор после обрыва не сможет
// уйти на другую технику. Строго тот же владелец и запись, ещё не связанная.
export function bindPendingPhotoItem(userId: number, id: string, itemId: number): Promise<void> {
  return serialized(async () => {
    const entries = readIndexWithBackup();
    const target = entries.find((item) => item.id === id && Number(item.userId) === Number(userId));
    if (!target) throw new Error('Запись очереди фото не найдена');
    if (Number(target.itemId) > 0 && Number(target.itemId) !== Number(itemId)) {
      throw new Error('Запись очереди фото уже связана с другой техникой');
    }
    // Только точная пара владелец+запись: чужие строки не трогаем.
    await writeIndex(entries.map((item) => (item.id === id && Number(item.userId) === Number(userId)
      ? { ...item, itemId: Number(itemId), resolveOnReconnect: false }
      : item)));
  });
}

// Возвращает снимки этого пользователя. Чужие записи НЕ удаляются при обычной
// загрузке: учётные записи на одном устройстве не должны терять снимки друг друга —
// очистка остаётся только явной политикой выхода (clearPendingPhotos).
export function loadPendingPhotos(userId: number): Promise<PendingPhoto[]> {
  ensureClearListener();
  return serialized(() => {
    let entries: PendingPhoto[];
    try {
      entries = readIndexWithBackup();
    } catch {
      // Повреждённый индекс — не пустая очередь: ничего не восстанавливаем и ничего не затираем.
      return [];
    }
    return entries
      .filter((entry) => validRestoredScope(entry, userId))
      .map((entry) => (fileUnavailable(entry) ? { ...entry, unavailable: true } : entry));
  });
}

// Очистка строго по владельцу: на одном устройстве может быть несколько учётных
// записей, выход одной не должен сносить неотправленные снимки другой. Индекс
// переписываем ДО удаления файлов; при нечитаемом индексе не трогаем ничего.
export function clearPendingPhotos(userId?: number): Promise<void> {
  return serialized(async () => {
    let entries: PendingPhoto[];
    try {
      entries = readIndexWithBackup();
    } catch {
      return; // Индекс нечитаем: удалять вслепую файлы чужой очереди нельзя.
    }
    const owner = Number(userId || 0);
    if (!owner) {
      // Без владельца — прежнее поведение полной очистки каталога.
      try {
        const dir = new Directory(Paths.document, DIRECTORY_NAME);
        if (dir.exists) dir.delete();
      } catch { /* каталога может не быть */ }
      return;
    }
    const removed = entries.filter((entry) => Number(entry.userId) === owner);
    const remaining = entries.filter((entry) => Number(entry.userId) !== owner);
    try {
      await writeIndex(remaining);
    } catch {
      return; // Индекс не переписан — файлы не трогаем, иначе очередь разошлась бы с диском.
    }
    removed.forEach((entry) => {
      try {
        const copy = new File(entry.file.uri);
        if (copy.exists) copy.delete();
      } catch { /* лучшее усилие */ }
    });
  });
}

// Выход из учётной записи: чужие неотправленные снимки не должны уйти под следующим пользователем.
// Подписка ставится при первой записи, а не при загрузке модуля.
let clearListenerInstalled = false;
function ensureClearListener(): void {
  if (clearListenerInstalled) return;
  try {
    addNativeSnapshotClearListener((owner) => { void clearPendingPhotos(owner); });
    clearListenerInstalled = true;
  } catch {
    // Без подписки снимки остаются в очереди — не страшнее, чем потерять их.
  }
}

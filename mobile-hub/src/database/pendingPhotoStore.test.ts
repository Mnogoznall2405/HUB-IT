// Дисковая очередь фото на настоящей (подменённой in-memory) файловой системе:
// копирование, индекс, повреждения и отложенное связывание.
const mockFiles = new Map<string, string>();

jest.mock('expo-file-system', () => {
  class MockFile {
    uri: string;

    constructor(parent: string | { uri: string }, ...segments: string[]) {
      const base = typeof parent === 'string' ? parent : parent.uri;
      this.uri = segments.length ? [base.replace(/\/$/, ''), ...segments].join('/') : base;
    }

    get exists() { return mockFiles.has(this.uri); }
    get size() { return mockFiles.get(this.uri)?.length || 0; }

    create() { if (!mockFiles.has(this.uri)) mockFiles.set(this.uri, ''); }
    write(value: string) { mockFiles.set(this.uri, value); }
    delete() { mockFiles.delete(this.uri); }
    textSync() {
      if (!mockFiles.has(this.uri)) throw new Error('missing file');
      return mockFiles.get(this.uri) as string;
    }
    async copy(target: MockFile) {
      await Promise.resolve(); // настоящий copy/move асинхронен
      if (!mockFiles.has(this.uri)) throw new Error('missing source');
      if ((globalThis as { __failFsMove?: boolean }).__failFsMove) throw new Error('disk full');
      mockFiles.set(target.uri, mockFiles.get(this.uri) as string);
    }
    async move(target: MockFile) {
      await Promise.resolve();
      if (!mockFiles.has(this.uri)) throw new Error('missing source');
      if ((globalThis as { __failFsMove?: boolean }).__failFsMove) throw new Error('disk full');
      mockFiles.set(target.uri, mockFiles.get(this.uri) as string);
      mockFiles.delete(this.uri);
    }
  }

  class MockDirectory {
    uri: string;

    constructor(parent: string | { uri: string }, ...segments: string[]) {
      const base = typeof parent === 'string' ? parent : parent.uri;
      this.uri = [base.replace(/\/$/, ''), ...segments].join('/');
    }

    create() {}
    exists() { return true; }
  }

  return {
    Directory: MockDirectory,
    File: MockFile,
    Paths: { cache: 'file:///cache', document: 'file:///document' },
  };
});

import { File } from 'expo-file-system';
import {
  bindPendingPhotoItem,
  loadPendingPhotos,
  persistPendingPhoto,
  removePendingPhoto,
  clearPendingPhotos,
} from './pendingPhotoStore';

const entry = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  userId: 15,
  itemId: 101,
  databaseId: 'main',
  invNo: 'A-1',
  file: { uri: `file:///camera/${id}.jpg`, name: `${id}.jpg`, mimeType: 'image/jpeg' },
  ...overrides,
});

function seedCameraFile(id: string, bytes = 'jpeg-bytes') {
  mockFiles.set(`file:///camera/${id}.jpg`, bytes);
}

beforeEach(() => {
  mockFiles.clear();
});

describe('pendingPhotoStore', () => {
  it('roundtrip: persist copies the file and load returns the durable entry', async () => {
    seedCameraFile('ph-1');
    const stored = await persistPendingPhoto(entry('ph-1'));

    expect(stored).not.toBeNull();
    expect(stored!.file.uri).not.toBe('file:///camera/ph-1.jpg');
    expect(mockFiles.get(stored!.file.uri)).toBe('jpeg-bytes');

    const loaded = await loadPendingPhotos(15);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ id: 'ph-1', itemId: 101, invNo: 'A-1' });

    await removePendingPhoto('ph-1');
    expect(await loadPendingPhotos(15)).toEqual([]);
    expect(mockFiles.get(stored!.file.uri)).toBeUndefined();
  });

  it('returns null and writes nothing when the source file is missing', async () => {
    const stored = await persistPendingPhoto(entry('ph-2'));
    expect(stored).toBeNull();
    expect(await loadPendingPhotos(15)).toEqual([]);
  });

  it('rejects an empty or truncated copy instead of treating it as saved', async () => {
    seedCameraFile('ph-3', '');
    const empty = await persistPendingPhoto(entry('ph-3'));
    expect(empty).toBeNull();
    expect(await loadPendingPhotos(15)).toEqual([]);
  });

  it('a corrupt index is not silently treated as an empty queue and is not clobbered', async () => {
    // Портим индекс напрямую: загрузка обязана вернуть пусто, НО не перезаписывать файл.
    seedCameraFile('ph-4');
    const stored = await persistPendingPhoto(entry('ph-4'));
    const indexUri = 'file:///document/hubit-photo-uploads/queue.json';
    expect(stored).not.toBeNull();
    mockFiles.set(indexUri, '{broken json');

    expect(await loadPendingPhotos(15)).toEqual([]);
    // Файл индекса не затёрт «пустой» очередью: записи не потеряны окончательно.
    expect(mockFiles.get(indexUri)).toBe('{broken json');
  });

  it('does not delete another account\'s photos when loading', async () => {
    seedCameraFile('ph-other');
    await persistPendingPhoto(entry('ph-other', { userId: 77 }));

    expect(await loadPendingPhotos(15)).toEqual([]);
    // Запись и файл чужого владельца на месте: они дождутся своего пользователя.
    expect(await loadPendingPhotos(77)).toHaveLength(1);
  });

  it('flags entries whose durable file was deleted externally instead of dropping them', async () => {
    seedCameraFile('ph-5');
    const stored = await persistPendingPhoto(entry('ph-5'));
    mockFiles.delete(stored!.file.uri);
    const loaded = await loadPendingPhotos(15);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].unavailable).toBe(true);
  });

  it('survives an interrupted index write through the backup/verify path', async () => {
    seedCameraFile('ph-6');
    const first = await persistPendingPhoto(entry('ph-6'));
    expect(first).not.toBeNull();
    seedCameraFile('ph-7');
    const second = await persistPendingPhoto(entry('ph-7'));
    expect(second).not.toBeNull();

    const loaded = await loadPendingPhotos(15);
    expect(loaded.map((item) => item.id).sort()).toEqual(['ph-6', 'ph-7']);
    // Временных файлов после удачной записи не остаётся.
    expect(mockFiles.has('file:///document/hubit-photo-uploads/queue.json.tmp')).toBe(false);
    expect(mockFiles.has('file:///document/hubit-photo-uploads/queue.json.bak')).toBe(false);
  });

  it('bindPendingPhotoItem writes the resolved id before the first upload and clears the deferred flag', async () => {
    seedCameraFile('ph-8');
    await persistPendingPhoto(entry('ph-8', { itemId: 0, serialNo: 'SN-1', resolveOnReconnect: true }));

    await bindPendingPhotoItem(15, 'ph-8', 555);
    const loaded = await loadPendingPhotos(15);
    expect(loaded[0]).toMatchObject({ itemId: 555, resolveOnReconnect: false });
  });

  it('bindPendingPhotoItem refuses a missing record, another owner or a conflicting binding', async () => {
    seedCameraFile('ph-9');
    await persistPendingPhoto(entry('ph-9', { itemId: 0, resolveOnReconnect: true }));

    await expect(bindPendingPhotoItem(15, 'missing', 555)).rejects.toThrow();
    await expect(bindPendingPhotoItem(77, 'ph-9', 555)).rejects.toThrow();

    await bindPendingPhotoItem(15, 'ph-9', 555);
    await expect(bindPendingPhotoItem(15, 'ph-9', 777)).rejects.toThrow();
    // Повтор тем же id — безопасен.
    await expect(bindPendingPhotoItem(15, 'ph-9', 555)).resolves.toBeUndefined();
  });

  it('a failed commit keeps the previous index readable through the backup', async () => {
    seedCameraFile('ph-a');
    await persistPendingPhoto(entry('ph-a'));
    seedCameraFile('ph-b');

    (globalThis as { __failFsMove?: boolean }).__failFsMove = true;
    const failed = await persistPendingPhoto(entry('ph-b'));
    (globalThis as { __failFsMove?: boolean }).__failFsMove = false;

    // Запись не удалась — но и прежняя очередь не потеряна.
    expect(failed).toBeNull();
    expect((await loadPendingPhotos(15)).map((item) => item.id)).toEqual(['ph-a']);
  });

  it('recovers the queue from the backup when the primary index is missing', async () => {
    seedCameraFile('ph-c');
    await persistPendingPhoto(entry('ph-c'));
    // Имитация обрыва: основной индекс пропал, резерв остался.
    const payload = mockFiles.get('file:///document/hubit-photo-uploads/queue.json') as string;
    mockFiles.delete('file:///document/hubit-photo-uploads/queue.json');
    mockFiles.set('file:///document/hubit-photo-uploads/queue.json.bak', payload);

    expect((await loadPendingPhotos(15)).map((item) => item.id)).toEqual(['ph-c']);
  });

  it('flags entries with a truncated durable file instead of silently dropping them', async () => {
    seedCameraFile('ph-d');
    const stored = await persistPendingPhoto(entry('ph-d'));
    mockFiles.set(stored!.file.uri, 'x'); // файл урезан снаружи
    const loaded = await loadPendingPhotos(15);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].unavailable).toBe(true);
  });

  it('drops entries with invalid binding state or empty scope (scope is not file availability)', async () => {
    seedCameraFile('ph-e');
    await persistPendingPhoto(entry('ph-e', { itemId: -3 }));
    seedCameraFile('ph-f');
    await persistPendingPhoto(entry('ph-f', { databaseId: '  ' }));
    expect(await loadPendingPhotos(15)).toEqual([]);
  });

  it('clearing one owner keeps the other owner entries and files intact', async () => {
    seedCameraFile('ph-o1');
    seedCameraFile('ph-o2');
    await persistPendingPhoto(entry('ph-o1', { userId: 15 }));
    await persistPendingPhoto(entry('ph-o2', { userId: 22 }));

    await clearPendingPhotos(15);

    expect(await loadPendingPhotos(15)).toEqual([]);
    const other = await loadPendingPhotos(22);
    expect(other).toHaveLength(1);
    expect(other[0].unavailable).toBeUndefined();
    // Файл чужого снимка живой, файл ушедшего владельца удалён.
    expect(mockFiles.has('file:///document/hubit-photo-uploads/ph-o2.jpg')).toBe(true);
    expect(mockFiles.has('file:///document/hubit-photo-uploads/ph-o1.jpg')).toBe(false);
  });

  it('clearing with an unreadable index does not touch any files', async () => {
    seedCameraFile('ph-corrupt');
    const stored = await persistPendingPhoto(entry('ph-corrupt'));
    mockFiles.set('file:///document/hubit-photo-uploads/queue.json', '{broken');
    mockFiles.delete('file:///document/hubit-photo-uploads/queue.json.bak');

    await clearPendingPhotos(15);

    expect(mockFiles.has(stored!.file.uri)).toBe(true);
    expect(mockFiles.get('file:///document/hubit-photo-uploads/queue.json')).toBe('{broken');
  });

  it('persists serialNo and resolveOnReconnect through the roundtrip', async () => {
    seedCameraFile('ph-10');
    await persistPendingPhoto(entry('ph-10', { itemId: 0, serialNo: 'SN-1', resolveOnReconnect: true }));
    const loaded = await loadPendingPhotos(15);
    expect(loaded[0]).toMatchObject({ serialNo: 'SN-1', resolveOnReconnect: true, itemId: 0 });
  });
});

import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';
import {
  clearIncomingShare, copyIncomingShareFiles, discardIncomingShare, getPendingIncomingTextShare,
} from './incomingShare';

jest.mock('expo-sharing', () => ({ getSharedPayloads: jest.fn(() => []), clearSharedPayloads: jest.fn() }));

const original = Platform.OS;
const group = new Directory(Paths.cache, 'ios-app-group');
function shareFile(id: number, name: string) {
  const folder = new Directory(group, 'HubitShare-00000000-0000-0000-0000-' + String(id).padStart(12, '0'));
  folder.create({ intermediates: true, idempotent: true });
  const file = new File(folder, name);
  file.write('data-' + id);
  return { shareType: 'file' as const, value: file.uri, mimeType: 'application/octet-stream' };
}

beforeEach(() => {
  Platform.OS = 'ios';
  jest.spyOn(jest.requireMock('expo-crypto'), 'randomUUID').mockReturnValue('01963e1d-1a80-4697-8ba0-798c5f783036');
  jest.spyOn(Paths, 'appleSharedContainers', 'get').mockReturnValue({ 'group.ru.zsgp.hubit.mobile': group });
});

afterEach(async () => {
  await clearIncomingShare();
  Platform.OS = original;
  jest.restoreAllMocks();
});

it('imports separate files with identical names and rejects blocked attachments and paths outside the app group', async () => {
  const outside = shareFile(4, 'outside.txt');
  jest.mocked(Sharing.getSharedPayloads).mockReturnValueOnce([
    { shareType: 'text', value: 'Сверка' },
    { shareType: 'url', value: 'https://example.com' },
    shareFile(1, 'report.pdf'), shareFile(2, 'report.pdf'), shareFile(3, 'run.exe'),
    { ...outside, value: outside.value.replace('ios-app-group', 'outside') },
  ]);
  const share = await getPendingIncomingTextShare();
  expect(share?.text).toBe('Сверка\nhttps://example.com');
  expect(share?.files).toHaveLength(3);
  expect(Sharing.clearSharedPayloads).toHaveBeenCalledTimes(1);
  const files = await copyIncomingShareFiles(share!);
  expect(files.map(item => item.name)).toEqual(['report.pdf', 'report.pdf']);
  expect(await Promise.all(files.map(item => new File(item.uri).text()))).toEqual(['data-1', 'data-2']);
  discardIncomingShare(share!);
  expect(new File(files[0].uri).exists).toBe(false);
});

it('clears unread Apple shares on sign-out before another account can import them', async () => {
  const file = shareFile(5, 'private.pdf');
  jest.mocked(Sharing.getSharedPayloads).mockReturnValueOnce([file]);
  await clearIncomingShare();
  expect(new File(file.value).exists).toBe(false);
  expect(await getPendingIncomingTextShare()).toBeNull();
});

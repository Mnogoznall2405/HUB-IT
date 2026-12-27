import { getSessionUserId } from '../auth/tokenStore';
import { downloadAuthenticatedFile } from '../files/authenticatedFileDownload';
import { downloadNativeTaskReport, taskAttachmentPath } from './nativeTaskFiles';

jest.mock('../auth/tokenStore', () => ({ getSessionUserId: jest.fn() }));
jest.mock('../files/authenticatedFileDownload', () => ({ downloadAuthenticatedFile: jest.fn() }));

it('builds an encoded task attachment path', () => {
  expect(taskAttachmentPath('task/1', 'file 2')).toBe('/hub/tasks/task%2F1/attachments/file%202/file');
});

it('rejects an incomplete attachment address', () => {
  expect(() => taskAttachmentPath('', 'file-1')).toThrow('Не выбран файл задачи');
});

it('does not reuse a same-name file across report revisions or signed-in users', async () => {
  const session = jest.mocked(getSessionUserId);
  session.mockResolvedValue(471);
  const download = jest.mocked(downloadAuthenticatedFile);
  download.mockImplementation(async (_, destination) => {
    destination.write('abc');
    return destination;
  });
  const report = { id: 'revision-1', file_name: 'result.pdf', file_size: 3 };
  const first = await downloadNativeTaskReport(report);
  const next = { ...report, id: 'revision-2' };
  const second = await downloadNativeTaskReport(next);
  expect(second.uri).not.toBe(first.uri);
  expect(download.mock.calls[1][0]).toMatch(/\/hub\/tasks\/reports\/revision-2\/file$/);
  await downloadNativeTaskReport(next);
  expect(download).toHaveBeenCalledTimes(2);
  session.mockResolvedValue(472);
  const otherUser = await downloadNativeTaskReport(next);
  expect(otherUser.uri).not.toBe(second.uri);
  expect(download).toHaveBeenCalledTimes(3);
});

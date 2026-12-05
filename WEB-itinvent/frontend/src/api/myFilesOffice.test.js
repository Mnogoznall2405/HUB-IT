import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./http', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

import apiClient from './http';
import { myFilesOfficeAPI } from './myFilesOffice';

describe('myFilesOfficeAPI.createBlank', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the explicitly chosen retention for a document on the personal disk', async () => {
    apiClient.post.mockResolvedValue({ data: { id: 'file-1', retention_days: 7 } });

    await expect(myFilesOfficeAPI.createBlank({ kind: 'docx', retentionDays: 7 })).resolves.toEqual({ id: 'file-1', retention_days: 7 });

    expect(apiClient.post).toHaveBeenCalledWith('/my-files/office/new', {
      kind: 'docx',
      name: null,
      folder_id: null,
      library_id: null,
      retention_days: 7,
    });
  });

  it('passes the forever choice through as zero instead of dropping it', async () => {
    apiClient.post.mockResolvedValue({ data: { id: 'file-1', retention_days: 0 } });

    await myFilesOfficeAPI.createBlank({ kind: 'xlsx', folderId: 'folder-1', retentionDays: 0 });

    expect(apiClient.post).toHaveBeenCalledWith('/my-files/office/new', expect.objectContaining({
      folder_id: 'folder-1',
      retention_days: 0,
    }));
  });

  it('fails fast without a retention on the personal disk instead of letting the server default it', async () => {
    await expect(myFilesOfficeAPI.createBlank({ kind: 'docx' })).rejects.toThrow('explicit retentionDays');
    await expect(myFilesOfficeAPI.createBlank({ kind: 'docx', retentionDays: null })).rejects.toThrow('explicit retentionDays');
    await expect(myFilesOfficeAPI.createBlank({ kind: 'docx', retentionDays: '' })).rejects.toThrow('explicit retentionDays');
    await expect(myFilesOfficeAPI.createBlank({ kind: 'docx', retentionDays: 2.5 })).rejects.toThrow('explicit retentionDays');
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('does not require a retention inside a library, where documents are kept forever', async () => {
    apiClient.post.mockResolvedValue({ data: { id: 'file-2', retention_days: 0 } });

    await expect(myFilesOfficeAPI.createBlank({ kind: 'pptx', libraryId: 'lib-1' })).resolves.toEqual({ id: 'file-2', retention_days: 0 });

    expect(apiClient.post).toHaveBeenCalledWith('/my-files/office/new', expect.objectContaining({
      library_id: 'lib-1',
      retention_days: null,
    }));
  });
});

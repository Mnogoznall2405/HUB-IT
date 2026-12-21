import apiClient from './http';

const fileUrl = (fileId, suffix = '') => `/my-files/${encodeURIComponent(fileId)}/office${suffix}`;
const folderUrl = (folderId) => `/my-files/office/folders/${encodeURIComponent(folderId)}/collaborators`;

export const myFilesOfficeAPI = {
  getHistoryConfig: async (fileId, { signal } = {}) => (await apiClient.get(fileUrl(fileId, '/history/config'), { signal })).data,
  getHistory: async (fileId, { signal } = {}) => (await apiClient.get(fileUrl(fileId, '/history'), { signal })).data,
  getHistoryData: async (fileId, version, { signal } = {}) => (await apiClient.get(fileUrl(fileId, `/history/${encodeURIComponent(version)}`), { signal })).data,
  getStatus: async ({ signal } = {}) => {
    const response = await apiClient.get('/my-files/office/status', { signal });
    return response.data;
  },
  createBlank: async ({ kind, name = '', folderId = null, libraryId = null, retentionDays = null } = {}) => {
    // Strict pass-through like the upload client: a blank document on the personal
    // disk needs a conscious retention choice and the server rejects a missing one
    // with 422. Never substitute a hidden default here. A library keeps documents
    // forever by policy, so the term is neither needed nor sent as meaningful there.
    const days = retentionDays === null || retentionDays === undefined || retentionDays === ''
      ? null
      : Number(retentionDays);
    if (!libraryId && (days === null || !Number.isInteger(days) || days < 0)) {
      throw new Error('createBlank requires explicit retentionDays on the personal disk');
    }
    const response = await apiClient.post('/my-files/office/new', {
      kind,
      name: String(name || '').trim() || null,
      folder_id: folderId || null,
      library_id: libraryId || null,
      retention_days: Number.isInteger(days) && days >= 0 ? days : null,
    });
    return response.data;
  },
  getEditorConfig: async (fileId, { signal, uiTheme } = {}) => {
    const response = await apiClient.get(fileUrl(fileId, '/config'), { signal, params: uiTheme ? { ui_theme: uiTheme } : {} });
    return response.data;
  },
  getViewConfig: async (fileId, { signal, uiTheme } = {}) => {
    const response = await apiClient.get(fileUrl(fileId, '/view'), { signal, params: uiTheme ? { ui_theme: uiTheme } : {} });
    return response.data;
  },
  renameDocument: async (fileId, name, { signal } = {}) => {
    const response = await apiClient.post(fileUrl(fileId, '/rename'), { name }, { signal });
    return response.data;
  },
  requestCheckpoint: async (fileId) => (await apiClient.post(fileUrl(fileId, '/checkpoint'))).data,
  getOfficePresence: async (fileId, { signal } = {}) => {
    const response = await apiClient.get(fileUrl(fileId, '/presence'), { signal });
    return response.data;
  },
  listSharedWithMe: async ({ signal } = {}) => {
    const response = await apiClient.get('/my-files/office/shared-with-me', { signal });
    return response.data;
  },
  listCollaborators: async (fileId, { signal } = {}) => {
    const response = await apiClient.get(fileUrl(fileId, '/collaborators'), { signal });
    return response.data;
  },
  setCollaborators: async (fileId, members) => {
    const response = await apiClient.put(fileUrl(fileId, '/collaborators'), {
      members: (members || []).map((item) => ({ user_id: Number(item.user_id), role: String(item.role || 'edit') })),
    });
    return response.data;
  },
  listFolderCollaborators: async (folderId, { signal } = {}) => {
    const response = await apiClient.get(folderUrl(folderId), { signal });
    return response.data;
  },
  setFolderCollaborators: async (folderId, members) => {
    const response = await apiClient.put(folderUrl(folderId), {
      members: (members || []).map((item) => ({ user_id: Number(item.user_id), role: String(item.role || 'edit') })),
    });
    return response.data;
  },
  getPublicAccess: async (token, { signal } = {}) => {
    const response = await apiClient.get(`/my-files/public/${encodeURIComponent(token)}/editor`, { signal });
    return response.data;
  },
  listGroups: async ({ signal } = {}) => {
    const response = await apiClient.get('/my-files/office/groups', { signal });
    return response.data;
  },
  listGroupMembers: async (groupId, { signal } = {}) => {
    const response = await apiClient.get(`/my-files/office/groups/${encodeURIComponent(groupId)}/members`, { signal });
    return response.data;
  },
  exportOffice: async (fileId, format = 'pdf') => (
    apiClient.get(fileUrl(fileId, '/export'), { params: { format }, responseType: 'blob' })
  ),
  exportSavedPdf: (fileId, sha256, signal) => apiClient.get(fileUrl(fileId, '/saved-pdf'), {
    headers: { 'X-Document-SHA256': sha256 }, responseType: 'blob', signal, timeout: 120000,
  }),
  listVersions: async (fileId, { signal } = {}) => {
    const response = await apiClient.get(fileUrl(fileId, '/versions'), { signal });
    return response.data;
  },
  downloadVersion: async (fileId, versionId) => (
    apiClient.get(fileUrl(fileId, `/versions/${encodeURIComponent(versionId)}/download`), { responseType: 'blob' })
  ),
  compareVersion: async (fileId, versionId) => {
    const response = await apiClient.get(fileUrl(fileId, `/versions/${encodeURIComponent(versionId)}/compare`));
    return response.data;
  },
  restoreVersion: async (fileId, versionId) => {
    await apiClient.post(fileUrl(fileId, `/versions/${encodeURIComponent(versionId)}/restore`));
  },
  setVersionPin: async (fileId, versionId, pinned) => {
    await apiClient.put(fileUrl(fileId, `/versions/${encodeURIComponent(versionId)}/pin`), { pinned: Boolean(pinned) });
  },
};

export default myFilesOfficeAPI;

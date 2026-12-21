import apiClient from './http';

export const listDocuments = async (conversationId, before, signal) => {
  const response = await apiClient.get(`/chat/ai/conversations/${encodeURIComponent(conversationId)}/documents`, {
    params: before ? { before } : {},
    signal,
  });
  return response.data;
};

export const shareDocument = async ({ fileId, sha256 }, signal) => {
  const response = await apiClient.post('/chat/ai/documents/share', { file_id: fileId, sha256 }, { signal });
  return response.data;
};

export const updateDocuments = async (actionId, attachmentIds, scope, signal) => {
  const response = await apiClient.post(`/chat/ai/actions/${encodeURIComponent(actionId)}/documents`, {
    attachment_ids: attachmentIds,
    ...scope,
  }, { signal });
  return response.data;
};

export const HISTORY_UPDATED = 'hubit:assistant-history-updated';

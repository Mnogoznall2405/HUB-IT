import apiClient from './http';

export const chatAiActionsAPI = {
  searchDesktopTemplates: async (bindingId, q, signal) => {
    const response = await apiClient.get('/chat/ai/desktop/templates', { params: { binding_id: bindingId, q }, signal });
    return response.data.items;
  },

  readDesktopTemplate: async (bindingId, item, signal) => {
    const { article_id, attachment_id, revision } = item;
    const response = await apiClient.get('/chat/ai/desktop/template', {
      params: { binding_id: bindingId, article_id, attachment_id, revision },
      responseType: revision ? 'arraybuffer' : 'json', signal,
    });
    return response.data;
  },

  prepareDesktopMailDraft: async (payload, signal) => {
    const response = await apiClient.post('/chat/ai/actions/desktop/mail-draft', payload, { signal });
    return response.data;
  },

  readMailAttachment: async (actionId, index, signal) => {
    const response = await apiClient.get('/chat/ai/actions/' + encodeURIComponent(actionId) + '/mail-attachments/' + index, {
      responseType: 'arraybuffer', signal,
    });
    return response.data;
  },

  attachDesktopMailDocument: async (actionId, payload, signal) => (await apiClient.post(`/chat/ai/actions/desktop/${encodeURIComponent(actionId)}/attach-document`, payload, { signal })).data,

  listDesktopActions: async (bindingId, signal, preferredId, activeSessionId) => {
    const params = { binding_id: bindingId, ...(preferredId ? { preferred_id: preferredId } : {}) };
    if (activeSessionId !== undefined) params.opencode_session_id = activeSessionId;
    const response = await apiClient.get('/chat/ai/actions/desktop', { params, signal });
    if (activeSessionId !== undefined && response.headers?.['x-hub-action-scope'] !== 'opencode') throw new Error('Scoped Desktop actions unavailable');
    return response.data;
  },

  listPendingAiActions: async ({ cursor, signal } = {}) => {
    const response = await apiClient.get('/chat/ai/actions/pending', {
      params: { limit: 20, ...(cursor ? { cursor } : {}) },
      signal,
    });
    return response.data;
  },

  getConversationAiStatus: async (conversationId) => {
    const response = await apiClient.get(`/chat/conversations/${encodeURIComponent(conversationId)}/ai-status`);
    return response.data;
  },

  confirmAiAction: async (actionId, payload = undefined) => {
    const response = await apiClient.post(`/chat/ai/actions/${encodeURIComponent(actionId)}/confirm`, payload || {});
    return response.data;
  },

  cancelAiAction: async (actionId) => {
    const response = await apiClient.post(`/chat/ai/actions/${encodeURIComponent(actionId)}/cancel`);
    return response.data;
  },
};

export default chatAiActionsAPI;

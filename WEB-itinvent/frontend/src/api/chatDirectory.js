import apiClient from './http';

let chatConfigInFlight = null;

export const chatDirectoryAPI = {
  getHealth: async () => {
    const response = await apiClient.get('/chat/health');
    return response.data;
  },

  // Several chat hooks ask for the config while the page opens: they share one request in flight (nothing is kept afterwards).
  getConfig: () => {
    if (!chatConfigInFlight) {
      chatConfigInFlight = (async () => (await apiClient.get('/chat/config')).data)()
        .finally(() => { chatConfigInFlight = null; });
    }
    return chatConfigInFlight;
  },

  getUsers: async (params = {}, options = {}) => {
    const response = await apiClient.get('/chat/users', { params, signal: options?.signal });
    return response.data;
  },

  resolveUser: async (params = {}) => {
    const response = await apiClient.get('/chat/users/resolve', { params });
    return response.data;
  },

  listAiBots: async () => {
    const response = await apiClient.get('/chat/ai/bots');
    return response.data;
  },

  openAiBotConversation: async (botId) => {
    const response = await apiClient.post(`/chat/ai/bots/${encodeURIComponent(botId)}/open`);
    return response.data;
  },

  createAiConversation: async () => {
    const response = await apiClient.post('/chat/ai/conversations');
    return response.data;
  },

  createAiBotConversation: async (botId) => {
    const response = await apiClient.post(`/chat/ai/bots/${encodeURIComponent(botId)}/conversations`);
    return response.data;
  },

  renameAiConversation: async (conversationId, title) => {
    const response = await apiClient.patch(
      `/chat/ai/conversations/${encodeURIComponent(conversationId)}`,
      { title },
    );
    return response.data;
  },

  deleteAiConversation: async (conversationId) => {
    const response = await apiClient.delete(`/chat/ai/conversations/${encodeURIComponent(conversationId)}`);
    return response.data;
  },

  stopAiConversationRun: async (conversationId) => {
    const response = await apiClient.post(`/chat/ai/conversations/${encodeURIComponent(conversationId)}/stop`);
    return response.data;
  },

  retryAiConversationRun: async (conversationId) => {
    const response = await apiClient.post(`/chat/ai/conversations/${encodeURIComponent(conversationId)}/retry`);
    return response.data;
  },

  resetAiConversationContext: async (conversationId) => {
    const response = await apiClient.post(
      `/chat/ai/conversations/${encodeURIComponent(conversationId)}/reset-context`,
    );
    return response.data;
  },

  getAiMemory: async () => {
    const response = await apiClient.get('/chat/ai/memory');
    return response.data;
  },

  updateAiMemorySettings: async (enabled) => {
    const response = await apiClient.patch('/chat/ai/memory/settings', { enabled: Boolean(enabled) });
    return response.data;
  },

  updateAiMemoryItem: async (memoryId, content) => {
    const response = await apiClient.patch(
      `/chat/ai/memory/${encodeURIComponent(memoryId)}`,
      { content },
    );
    return response.data;
  },

  deleteAiMemoryItem: async (memoryId) => {
    const response = await apiClient.delete(`/chat/ai/memory/${encodeURIComponent(memoryId)}`);
    return response.data;
  },

  clearAiMemory: async () => {
    const response = await apiClient.delete('/chat/ai/memory');
    return response.data;
  },

  saveAttachmentToMyFiles: async (messageId, attachmentId, retentionDays) => {
    if (retentionDays === null || retentionDays === undefined || retentionDays === '') {
      throw new Error('saveAttachmentToMyFiles requires explicit retentionDays');
    }
    const days = Number(retentionDays);
    if (!Number.isInteger(days) || days < 0) {
      throw new Error('saveAttachmentToMyFiles requires a valid retentionDays value');
    }
    const response = await apiClient.post(
      `/chat/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/save-to-my-files`,
      null,
      { params: { retention_days: days } },
    );
    return response.data;
  },
};

export default chatDirectoryAPI;

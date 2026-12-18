import apiClient from './http';

export const chatThreadMessagesAPI = {
  deleteChatMessage: async (conversationId, messageId) => {
    const response = await apiClient.delete(
      `/chat/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`
    );
    return response.data;
  },

  editChatMessage: async (conversationId, messageId, body, options = {}) => {
    const response = await apiClient.patch(
      `/chat/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
      {
        body,
        body_format: options?.body_format || 'plain',
      },
    );
    return response.data;
  },

  getThreadBootstrap: async (conversationId, params = {}, options = {}) => {
    const response = await apiClient.get(
      `/chat/conversations/${encodeURIComponent(conversationId)}/thread-bootstrap`,
      {
        params,
        signal: options?.signal,
      },
    );
    return response.data;
  },

  hydrateThreadMessages: async (conversationId, messageIds = [], options = {}) => {
    const normalizedIds = Array.isArray(messageIds)
      ? messageIds.map((item) => String(item || '').trim()).filter(Boolean)
      : [];
    const response = await apiClient.get(
      `/chat/conversations/${encodeURIComponent(conversationId)}/messages/hydrate`,
      {
        params: {
          message_ids: normalizedIds.join(','),
        },
        signal: options.signal,
      },
    );
    return response.data;
  },

  getMessages: async (conversationId, params = {}, options = {}) => {
    const response = await apiClient.get(
      `/chat/conversations/${encodeURIComponent(conversationId)}/messages`,
      {
        params,
        signal: options?.signal,
      },
    );
    return response.data;
  },

  searchMessages: async (conversationId, params = {}, options = {}) => {
    const response = await apiClient.get(
      `/chat/conversations/${encodeURIComponent(conversationId)}/messages/search`,
      { params, signal: options?.signal },
    );
    return response.data;
  },

  getMediaCalendar: async (conversationId, params = {}, options = {}) => {
    const response = await apiClient.get(
      `/chat/conversations/${encodeURIComponent(conversationId)}/media-calendar`,
      {
        params,
        signal: options?.signal,
      },
    );
    return response.data;
  },

  getMessageDays: async (conversationId, params = {}, options = {}) => {
    const response = await apiClient.get(
      `/chat/conversations/${encodeURIComponent(conversationId)}/message-days`,
      {
        params,
        signal: options?.signal,
      },
    );
    return response.data;
  },

  searchMessagesGlobal: async (params = {}) => {
    const response = await apiClient.get('/chat/messages/search', { params });
    return response.data;
  },

  getMessageReads: async (messageId) => {
    const response = await apiClient.get(`/chat/messages/${encodeURIComponent(messageId)}/reads`);
    return response.data;
  },

  markRead: async (conversationId, messageId) => {
    const response = await apiClient.post(`/chat/conversations/${encodeURIComponent(conversationId)}/read`, {
      message_id: messageId,
    });
    return response.data;
  },

  toggleReaction: async (conversationId, messageId, emoji) => {
    const response = await apiClient.post(
      `/chat/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/reactions`,
      { emoji },
    );
    return response.data;
  },

  votePoll: async (conversationId, messageId, optionIndex) => {
    const response = await apiClient.post(
      `/chat/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/poll-vote`,
      { option_index: optionIndex },
    );
    return response.data;
  },

  closePoll: async (conversationId, messageId) => {
    const response = await apiClient.post(
      `/chat/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/poll-close`,
    );
    return response.data;
  },
};

export default chatThreadMessagesAPI;

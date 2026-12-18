import apiClient from './http';

export const hubTaskDiscussionAPI = {
  getTaskDiscussion: async (taskId, options = {}) => {
    const response = await apiClient.get(
      `/hub/tasks/${encodeURIComponent(taskId)}/discussion`,
      options?.signal ? { signal: options.signal } : undefined,
    );
    return response.data;
  },

  openTaskDiscussion: async (taskId) => {
    const response = await apiClient.post(`/hub/tasks/${encodeURIComponent(taskId)}/discussion`);
    return response.data;
  },
};

export default hubTaskDiscussionAPI;

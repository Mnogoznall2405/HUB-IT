import apiClient from './http';
import { WAREHOUSE_1C_QUERY_TIMEOUT_MS } from './warehouse1c';

export const constructionOptions = projectId => String(projectId || '').startsWith('bsbf:')
  ? [{ timeout: WAREHOUSE_1C_QUERY_TIMEOUT_MS }] : [];

export const hubTasksAPI = {
  getTasks: async (params = {}, { signal } = {}) => {
    const response = await apiClient.get('/hub/tasks', { params, signal });
    return response.data;
  },

  getTask: async (taskId) => {
    const response = await apiClient.get(`/hub/tasks/${encodeURIComponent(taskId)}`);
    return response.data;
  },

  /**
   * @param {object} payload
   * @param {number[]} payload.assignee_user_ids
   * @param {number[]} [payload.observer_user_ids]
   */
  createTask: async (payload) => {
    const response = await apiClient.post('/hub/tasks', payload, ...constructionOptions(payload?.project_id));
    return response.data;
  },

  createTaskFromMessage: async (payload) => {
    const response = await apiClient.post('/hub/tasks/from-message', payload, ...constructionOptions(payload?.project_id));
    return response.data;
  },

  /**
   * @param {object} payload
   * @param {number[]} [payload.assignee_user_ids]
   * @param {number[]} [payload.observer_user_ids]
   */
  updateTask: async (taskId, payload) => {
    const response = await apiClient.patch(`/hub/tasks/${encodeURIComponent(taskId)}`, payload, ...constructionOptions(payload?.project_id));
    return response.data;
  },

  deleteTask: async (taskId) => {
    const response = await apiClient.delete(`/hub/tasks/${encodeURIComponent(taskId)}`);
    return response.data;
  },

  startTask: async (taskId) => {
    const response = await apiClient.post(`/hub/tasks/${encodeURIComponent(taskId)}/start`);
    return response.data;
  },

  submitTask: async ({ taskId, comment = '', file = null }) => {
    const formData = new FormData();
    formData.append('comment', String(comment || ''));
    if (file) {
      formData.append('file', file);
    }
    const response = await apiClient.post(`/hub/tasks/${encodeURIComponent(taskId)}/submit`, formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
    });
    return response.data;
  },

  reviewTask: async (taskId, payload) => {
    const response = await apiClient.post(`/hub/tasks/${encodeURIComponent(taskId)}/review`, payload);
    return response.data;
  },

  completeTask: async (taskId, payload = {}) => {
    const response = await apiClient.post(`/hub/tasks/${encodeURIComponent(taskId)}/complete`, payload);
    return response.data;
  },

  reopenTask: async (taskId, payload = {}) => {
    const response = await apiClient.post(`/hub/tasks/${encodeURIComponent(taskId)}/reopen`, payload);
    return response.data;
  },
};

export default hubTasksAPI;

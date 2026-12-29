import apiClient from './http';

export const hubTaskAnalyticsAPI = {
  getTaskControl: async (signal) => (await apiClient.get('/hub/tasks/analytics/control', { signal })).data,

  getTaskAnalytics: async (params = {}) => {
    const response = await apiClient.get('/hub/tasks/analytics', { params });
    return response.data;
  },

  exportTaskAnalyticsExcel: async (params = {}) => {
    const response = await apiClient.get('/hub/tasks/analytics/export', {
      params,
      responseType: 'blob',
    });
    return response;
  },
};

export default hubTaskAnalyticsAPI;

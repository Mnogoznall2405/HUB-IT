import apiClient from './http';

export const scanComputerUpdatesAPI = {
  preview: async (params, signal) => (await apiClient.get('/scan/computer-updates', { params, signal })).data,
  queue: async (payload) => (await apiClient.post('/scan/computer-updates', payload)).data,
  catalog: async (signal) => (await apiClient.get('/scan/computer-updates/catalog', { signal })).data,
};

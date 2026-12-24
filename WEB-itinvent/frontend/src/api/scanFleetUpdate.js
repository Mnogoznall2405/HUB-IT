import apiClient from './http';

export const scanFleetUpdateAPI = {
  status: async (signal) => (await apiClient.get('/scan/fleet-update', { signal })).data,
  control: async (action, release) => (await apiClient.post(`/scan/fleet-update/${action}`, null, { params: { release } })).data,
};

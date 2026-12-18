import apiClient from './http';

export const computersFleetAPI = {
  // Состояние парка агентов: давность отчётов, версии, fs_egress/scan, очереди, проблемные компьютеры.
  getHealth: async ({ scope = 'selected', limit = 500, signal } = {}) => {
    const params = {
      scope: String(scope || 'selected').toLowerCase() === 'all' ? 'all' : 'selected',
      limit: Math.max(1, Math.min(2000, Number(limit) || 500)),
    };
    const response = await apiClient.get('/inventory/computers/fleet/health', { params, signal });
    return response.data;
  },
  requestRefresh: async (mac, scope, signal) => (
    await apiClient.post(`/inventory/computers/${encodeURIComponent(mac)}/refresh`, null, { params: { scope }, signal })
  ).data,
  getAutomation: async (mac, scope, signal) => (
    await apiClient.get(`/inventory/computers/${encodeURIComponent(mac)}/automation`, { params: { scope }, signal })
  ).data,
  setAutomation: async (mac, scope, enabled, signal) => (
    await apiClient.put(`/inventory/computers/${encodeURIComponent(mac)}/automation`, { enabled }, { params: { scope }, signal })
  ).data,
  getCompliance: async ({ q, minimum, branch, scope, signal }) => (
    await apiClient.get('/inventory/computers/software/compliance', { params: { q, minimum, branch, scope, limit: 10000 }, signal })
  ).data,
};

export default computersFleetAPI;

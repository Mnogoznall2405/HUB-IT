import apiClient from './http';

function revisionHeaders(revision) {
  if (!/^\d+$/.test(String(revision))) throw new Error('Некорректная версия карточки');
  return { 'If-Match': `"${revision}"` };
}

export const equipmentRecordsAPI = {
  getByInvNo: async (invNo) => {
    const response = await apiClient.get(`/equipment/${encodeURIComponent(String(invNo ?? ''))}`);
    return response.data;
  },

  getEquipmentHistory: async (invNo) => {
    const response = await apiClient.get(`/equipment/${encodeURIComponent(String(invNo ?? ''))}/history`);
    return response.data;
  },

  getAllEquipment: async (page = 1, limit = 50) => {
    const response = await apiClient.get('/equipment/database', {
      params: { page, limit },
    });
    return response.data;
  },

  getAllEquipmentGrouped: async ({ page = 1, limit = 1000, branch } = {}) => {
    const response = await apiClient.get('/equipment/all-grouped', {
      params: { page, limit, branch: branch || undefined },
    });
    return response.data;
  },

  getByInvNos: async (invNos = []) => {
    const response = await apiClient.post('/equipment/by-inv-nos', {
      inv_nos: Array.isArray(invNos) ? invNos : [],
    });
    return response.data;
  },

  // Lazy batch for the "current act" column — kept off the list hot path.
  getCurrentActs: async (itemIds = []) => {
    const response = await apiClient.post('/equipment/current-acts', {
      item_ids: (Array.isArray(itemIds) ? itemIds : [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id)),
    });
    return response.data;
  },

  updateByInvNo: async (invNo, payload, revision) => {
    const url = `/equipment/${invNo}`;
    const response = revision == null
      ? await apiClient.patch(url, payload)
      : await apiClient.patch(url, payload, { headers: revisionHeaders(revision) });
    return response.data;
  },

  deleteByInvNo: async (invNo, { withHistory = false, revision } = {}) => {
    const url = `/equipment/${invNo}`;
    const config = withHistory ? { params: { with_history: true } } : {};
    if (revision != null) config.headers = revisionHeaders(revision);
    const response = withHistory || revision != null
      ? await apiClient.delete(url, config)
      : await apiClient.delete(url);
    return response.data;
  },

  createEquipment: async (payload) => {
    const response = await apiClient.post('/equipment/create', payload);
    return response.data;
  },
};

export default equipmentRecordsAPI;

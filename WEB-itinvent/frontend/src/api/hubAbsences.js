import apiClient from './http';

export async function listDayAbsences(on, signal) {
  const { data } = await apiClient.get('/hub/absences', { params: { on, limit: 500 }, signal });
  return data;
}

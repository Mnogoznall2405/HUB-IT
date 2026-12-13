import type { EquipmentRecord } from '../api/databaseApi';

// Keep the normalized fields for QR and search, never the untyped API payload.
export function offlineEquipmentRecord(record: EquipmentRecord): EquipmentRecord {
  return { ...record, raw: {} };
}

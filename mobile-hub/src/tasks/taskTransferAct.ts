import type { HubTask, TaskAttachment } from '../api/taskApi';

export type TaskActTarget = {
  taskId: string;
  reminderId: string;
  databaseId?: string;
  groups: string[][];
};

export function taskDocumentName(file: TaskAttachment) {
  if (file.scope !== 'transfer_act_generated' && !/^transfer_act_[a-f0-9-]{8,}\.\w+$/i.test(file.file_name)) return file.file_name;
  const extension = file.file_name.match(/\.([a-z0-9]{1,6})$/i)?.[1];
  return extension ? `Акт перемещения · ${extension.toUpperCase()}` : 'Акт перемещения';
}

export function transferActInfo(task: HubTask) {
  if (task.integration_kind?.trim().toLowerCase() !== 'transfer_act_upload') return null;
  const data = task.integration_payload;
  const pending = Number(data?.pending_groups_total);
  const completed = Number(data?.completed_groups_total);
  const groups = Array.isArray(data?.pending_groups) ? data.pending_groups.map(group =>
    Array.isArray(group?.inv_nos) ? group.inv_nos.map(n => String(n).trim()).filter(Boolean) : [],
  ) : [];
  const target: TaskActTarget | null = task.id && task.status !== 'done' && !task.is_observer
    && pending > 0 && pending === groups.length && groups.every(group => group.length > 0)
    && data?.reminder_id?.trim() && data.upload_url?.trim()
    ? { taskId: task.id, reminderId: data.reminder_id.trim(), databaseId: data.db_id?.trim() || undefined, groups }
    : null;
  return {
    pending: Number.isInteger(pending) && pending >= 0 ? pending : null,
    completed: Number.isInteger(completed) && completed > 0 ? completed : 0,
    target,
  };
}

// The server matches an exact union of pending groups after the document is recorded.
// Catch a wrong PDF before committing it when the task includes the group inventory.
export function matchesActGroups(groups: string[][], numbers: string[]) {
  if (!groups.length || groups.some(group => !group.length)) return false;
  const expected = new Set(numbers);
  const covered = new Set<string>();
  for (const group of groups) {
    const normalized = group.map(number => number.replace(/^0+(?=\d)/, ''));
    if (!normalized.every(number => expected.has(number))) continue;
    for (const number of normalized) {
      if (covered.has(number)) return false;
      covered.add(number);
    }
  }
  return covered.size > 0 && covered.size === expected.size;
}

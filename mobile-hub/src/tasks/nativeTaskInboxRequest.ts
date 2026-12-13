const TASK_PAGE_SIZE = 200;

export function nativeTaskInboxRequest(isAdmin: boolean) {
  return {
    q: '',
    status: '',
    focus_mode: '' as const,
    scope: isAdmin ? 'all' as const : 'my' as const,
    role_scope: isAdmin ? 'both' as const : 'assignee' as const,
    due_state: '' as const,
    department_id: '',
    controller_user_id: undefined,
    assignee_user_id: undefined,
    has_attachments: false,
    unread_comments_only: false,
    sort_by: 'updated_at' as const,
    sort_dir: 'desc' as const,
    limit: TASK_PAGE_SIZE,
    offset: 0,
  } as const;
}

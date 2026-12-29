import process from 'node:process';
import { test, expect } from '@playwright/test';

export async function createLocalTask(page) {
  test.skip(process.env.TASK_DISCUSSION_CHAT_ENABLED !== '1', 'Нужен локальный чат задач');
  const api = page.request;
  expect((await api.post('/api/v1/auth/login', {
    data: { username: process.env.E2E_USERNAME, password: process.env.E2E_PASSWORD },
  })).ok()).toBeTruthy();
  const users = await (await api.get('/api/v1/hub/users/assignees', { params: { q: process.env.E2E_USERNAME2 } })).json();
  const assignee = users.items.find(row => row.username === process.env.E2E_USERNAME2);
  const project = await (await api.post('/api/v1/hub/task-projects', { data: { name: 'Проверка ' + Date.now() } })).json();
  const result = await api.post('/api/v1/hub/tasks', { data: { title: 'Проверить поставку', project_id: project.id,
    assignee_user_ids: [assignee.id], assignee_user_id: assignee.id, priority: 'normal' } });
  expect(result.ok()).toBeTruthy();
  const [task] = (await result.json()).items;
  return task;
}

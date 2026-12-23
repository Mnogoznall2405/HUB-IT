import { describe, expect, it } from 'vitest';

import {
  buildTaskDetailPath,
  getDefaultTaskDetailTab,
  getTaskNotificationPath,
  normalizeTaskDetailTab,
  normalizeTaskDetailView,
} from './taskNavigation';

describe('taskNavigation', () => {
  it('defaults to comments tab when discussion is not enabled', () => {
    expect(getDefaultTaskDetailTab()).toBe('comments');
    expect(normalizeTaskDetailTab('')).toBe('comments');
    expect(normalizeTaskDetailTab('unexpected')).toBe('comments');
  });

  it('defaults to files tab when discussion is explicitly enabled', () => {
    expect(getDefaultTaskDetailTab(true)).toBe('files');
    expect(normalizeTaskDetailTab('', true)).toBe('files');
    expect(normalizeTaskDetailTab('history', true)).toBe('history');
  });

  it('builds neutral task paths when the discussion capability is unknown', () => {
    expect(buildTaskDetailPath('task-1')).toBe('/tasks?task=task-1');
    expect(buildTaskDetailPath('task-1', { tab: 'comments' })).toBe('/tasks?task=task-1&task_tab=comments');
    expect(buildTaskDetailPath('task-1', { view: 'canvas' })).toBe('/tasks?task=task-1&task_detail_view=canvas');
    expect(buildTaskDetailPath('task-1', {
      view: 'discussion',
      message: 'message-7',
    })).toBe('/tasks?task=task-1&task_detail_view=discussion&message=message-7');
    expect(normalizeTaskDetailView('unexpected')).toBe('overview');
  });

  it('pins the legacy comments tab only for an explicit disabled capability', () => {
    expect(buildTaskDetailPath('task-1', { taskDiscussionEnabled: false }))
      .toBe('/tasks?task=task-1&task_tab=comments');
    expect(buildTaskDetailPath('task-1', { taskDiscussionEnabled: true }))
      .toBe('/tasks?task=task-1');
  });

  it('keeps generic notification links neutral when the capability is unknown', () => {
    expect(getTaskNotificationPath({ entity_type: 'task', entity_id: 'task-1' }))
      .toBe('/tasks?task=task-1');
    expect(getTaskNotificationPath({
      entity_type: 'task',
      entity_id: 'task-1',
      event_type: 'task.assigned',
    })).toBe('/tasks?task=task-1');
  });

  it('always routes comment notifications to the comments/archive tab', () => {
    expect(getTaskNotificationPath({
      entity_type: 'task',
      entity_id: 'task-1',
      event_type: 'task.comment_added',
    })).toBe('/tasks?task=task-1&task_tab=comments');
    expect(getTaskNotificationPath({
      entity_type: 'task',
      entity_id: 'task-1',
      event_type: 'task.comment_added',
    }, { taskDiscussionEnabled: true })).toBe('/tasks?task=task-1&task_tab=comments');
  });
});

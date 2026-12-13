import { noteApiRequestEnd, noteApiRequestStart, resetApiInflight } from './apiInflight';
import { beginScreenLoadTrace, resetScreenLoadTrace } from './screenSettle';
import { getUiOpenSummary, resetUiOpenTiming } from './uiOpenTiming';

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(1_000_000);
  resetApiInflight();
  resetUiOpenTiming();
});
afterEach(() => {
  resetScreenLoadTrace();
  jest.useRealTimers();
});

describe('screen load trace (temporary)', () => {
  it('records how long a screen kept loading after navigation, until the API went quiet', () => {
    const first = { url: '/settings/notifications/preferences' };
    const second = { url: '/settings/profile' };
    beginScreenLoadTrace('settings');
    jest.advanceTimersByTime(100);
    noteApiRequestStart(first);
    jest.advanceTimersByTime(300);
    noteApiRequestStart(second);
    jest.advanceTimersByTime(200);
    noteApiRequestEnd(first);
    jest.advanceTimersByTime(500);
    noteApiRequestEnd(second); // last request finishes 1100 ms after the navigation
    jest.advanceTimersByTime(1_000);
    expect(getUiOpenSummary()['load:settings']).toMatchObject({ count: 1, p50: 1100 });
  });

  it('records nothing for a screen served from cache without any request', () => {
    beginScreenLoadTrace('menu');
    jest.advanceTimersByTime(5_000);
    expect(getUiOpenSummary()['load:menu']).toBeUndefined();
  });

  it('does not charge a previous screen response to the new screen', () => {
    const request = { url: '/mail/messages' };
    beginScreenLoadTrace('mail');
    noteApiRequestStart(request);
    beginScreenLoadTrace('chat');
    noteApiRequestEnd(request);
    jest.advanceTimersByTime(2_000);
    expect(getUiOpenSummary()['load:mail']).toBeUndefined();
    expect(getUiOpenSummary()['load:chat']).toBeUndefined();
  });

  it('measures only the task list, not a concurrent badge request or background sync', () => {
    const task = { url: '/hub/tasks?limit=50' };
    const background = { url: '/address-book/snapshot' };
    const badge = { url: '/hub/notifications/unread-counts' };
    beginScreenLoadTrace('tasks');
    noteApiRequestStart(background);
    noteApiRequestStart(task);
    noteApiRequestStart(badge);
    jest.advanceTimersByTime(120);
    noteApiRequestEnd(task);
    jest.advanceTimersByTime(2280);
    noteApiRequestEnd(background);
    noteApiRequestEnd(badge);
    jest.advanceTimersByTime(600);
    expect(getUiOpenSummary()['load:tasks']).toMatchObject({ count: 1, p50: 120 });
  });

  it('does not invent a load duration for cached mail during badge refresh', () => {
    const badge = { url: '/mail/unread-count' };
    beginScreenLoadTrace('mail');
    noteApiRequestStart(badge);
    jest.advanceTimersByTime(2400);
    noteApiRequestEnd(badge);
    jest.advanceTimersByTime(600);
    expect(getUiOpenSummary()['load:mail']).toBeUndefined();
  });
});

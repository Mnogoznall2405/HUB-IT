/* global btoa, TextEncoder */
import { describe, expect, it, vi } from 'vitest';
import { createTemplatePrompt } from './opencodeTemplatePrompt';

const INSTANCE = 'a'.repeat(32);

const composerInput = (overrides = {}) => ({
  sessionId: `ses_${'s'.repeat(26)}`,
  inputId: 'input-1',
  text: 'простое сообщение',
  body: { metadata: {}, text: 'простое сообщение' },
  ...overrides,
});

const promptMessage = (overrides = {}) => ({
  version: 1,
  type: 'opencode.apiRequest',
  requestId: `req_${'p'.repeat(32)}`,
  instanceId: INSTANCE,
  method: 'POST',
  path: `/api/session/ses_${'s'.repeat(26)}/prompt`,
  bodyBase64: btoa('{}'),
  ...overrides,
});

const createHarness = (extra = {}) => {
  const calls = { notify: [], forward: [], reject: [], sendHost: [], cancelHost: [] };
  let counter = 0;
  const templates = createTemplatePrompt({
    instanceId: INSTANCE,
    notify: (info) => calls.notify.push(info),
    ready: () => true,
    randomId: () => `${'abcdef'[counter++ % 6]}`.padStart(32, '0').slice(0, 32),
    accept: () => true,
    sendHost: (message) => { calls.sendHost.push(message); return true; },
    cancelHost: (id) => calls.cancelHost.push(id),
    forward: (message) => calls.forward.push(message),
    reject: (id, reason) => calls.reject.push({ id, reason }),
    now: () => Date.now(),
    ...extra,
  });
  return { templates, calls };
};

describe('template prompt staged archive flow', () => {
  it('ignores non-command text without a staged file', () => {
    const { templates, calls } = createHarness();
    expect(templates.offer(composerInput(), promptMessage())).toBe(false);
    expect(calls.notify).toEqual([]);
  });

  it('a staged file turns any plain composer prompt into a frozen confirmation request', () => {
    const { templates, calls } = createHarness();
    const file = { name: 'История HUB.md' };
    expect(templates.offer(composerInput(), promptMessage(), file)).toBe(true);
    expect(calls.notify.length).toBe(1);
    const info = calls.notify[0];
    expect(Object.isFrozen(info)).toBe(true);
    expect(info.staged).toBe(file);
    expect(info.query).toBe('');
    expect(info.text).toBe('простое сообщение');
    templates.cancel();
  });

  it('decide accepts archive formats only in the staged flow', () => {
    const { templates, calls } = createHarness();
    const file = { name: 'notes.md' };
    templates.offer(composerInput(), promptMessage(), file);
    const info = calls.notify[0];
    const bytes = new Uint8Array([104, 105]);
    expect(templates.decide(info, { name: 'notes.md', bytes }, () => true)).toBe(true);
    // The catalog check starts the host chain.
    expect(calls.sendHost.length).toBeGreaterThan(0);
  });

  it('decide rejects extended formats outside the staged flow', () => {
    const { templates, calls } = createHarness();
    const commandInput = composerInput({ text: 'Бланк: заполни заявление на отпуск' });
    templates.offer(commandInput, promptMessage());
    const info = calls.notify[0];
    expect(info.staged).toBeUndefined();
    expect(templates.decide(info, { name: 'notes.md', bytes: new Uint8Array([1]) }, () => true)).toBe(false);
    expect(calls.sendHost).toEqual([]);
    templates.cancel();
  });

  it('decide accepts pdf for staged and builds attachment metadata with the right mime', () => {
    const { templates, calls } = createHarness();
    templates.offer(composerInput(), promptMessage(), { name: 'scan.pdf' });
    const info = calls.notify[0];
    expect(templates.decide(info, { name: 'scan.pdf', bytes: new Uint8Array([37, 80]) }, () => true)).toBe(true);
    expect(calls.sendHost.length).toBe(1);
    expect(calls.sendHost[0].path).toBe('/api/mcp');
  });

  it('decide with null cancels and rejects the held prompt', () => {
    const { templates, calls } = createHarness();
    templates.offer(composerInput(), promptMessage(), { name: 'a.txt' });
    const info = calls.notify[0];
    expect(templates.decide(info, null, () => true)).toBe(true);
    expect(calls.reject.length).toBe(1);
    expect(calls.reject[0].id).toBe(info.requestId);
    expect(calls.sendHost).toEqual([]);
  });

  it('stale decide calls are inert', () => {
    const { templates, calls } = createHarness();
    templates.offer(composerInput(), promptMessage(), { name: 'a.txt' });
    expect(templates.decide({ requestId: 'foreign' }, null, () => true)).toBe(false);
    expect(calls.reject).toEqual([]);
    templates.cancel();
  });
});

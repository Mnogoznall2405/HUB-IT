/* global setTimeout */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOpencodeHistorySync,
  sanitizeTurns,
  stripOwnContext,
  HistoryConflictError,
  PromptSizeError,
  HistoryUnavailableError,
} from './opencodeHistory';
import { documentMailSuggestion } from './opencodeMailPrompt';

const SES_A = `ses_${'a'.repeat(26)}`;
const SES_B = `ses_${'b'.repeat(26)}`;

const turn = (overrides = {}) => ({
  session_id: SES_A,
  input_id: 'msg_in1',
  position: 1,
  created_ms: 1000,
  prompt: 'вопрос',
  reply_id: 'msg_out1',
  reply: 'ответ',
  completed_ms: 1500,
  ...overrides,
});

const createFixture = ({ turns = [], sessions = [] } = {}) => {
  const state = {
    turns: turns.map((row) => ({ ...row })),
    sessions: sessions.map((row) => ({ ...row })),
    writes: [],
  };
  const api = {
    current: vi.fn(() => true),
    onError: vi.fn(),
    list: vi.fn(async () => state.sessions.map((row) => ({ ...row }))),
    read: vi.fn(async () => state.turns.map((row) => ({ ...row }))),
    write: vi.fn(async (body) => {
      state.writes.push({ ...body });
      if (body.reply_id === undefined) {
        // reservation
        const last = state.turns.filter((row) => row.session_id === body.session_id).at(-1);
        const position = (last?.position ?? 0) + 1;
        state.turns.push({
          session_id: body.session_id,
          input_id: body.input_id,
          position,
          created_ms: 2000,
          prompt: body.text,
          reply_id: null,
          reply: null,
          completed_ms: null,
        });
        return position;
      }
      const row = state.turns.find((candidate) => candidate.session_id === body.session_id && candidate.input_id === body.input_id);
      if (row) {
        row.reply_id = body.reply_id;
        row.reply = body.text;
        row.completed_ms = 3000;
      }
      return row?.position ?? 1;
    }),
  };
  const hostCalls = [];
  const hostJson = vi.fn(async (path, options) => {
    hostCalls.push({ path, options });
    return null;
  });
  let tokenCounter = 0;
  const sync = createOpencodeHistorySync({
    api,
    hostJson,
    randomToken: () => `tok${(++tokenCounter).toString().padStart(30, '0')}`,
  });
  return { state, api, hostJson, hostCalls, sync };
};

describe('sanitizeTurns', () => {
  it('accepts ascending valid rows and rejects malformed input', () => {
    expect(sanitizeTurns([], SES_A)).toEqual([]);
    const valid = [turn(), turn({ input_id: 'msg_in2', position: 2, reply_id: 'msg_out2' })];
    expect(sanitizeTurns(valid, SES_A)).toHaveLength(2);
    expect(sanitizeTurns('nope', SES_A)).toBeNull();
    expect(sanitizeTurns([turn({ position: 2 }), turn({ position: 1 })], SES_A)).toBeNull();
    expect(sanitizeTurns([turn({ prompt: 'a\x00b' })], SES_A)).toBeNull();
    expect(sanitizeTurns([turn({ input_id: 'bad' })], SES_A)).toBeNull();
    expect(sanitizeTurns([turn({ reply_id: null })], SES_A)).toBeNull();
    expect(sanitizeTurns([turn({ session_id: SES_B })], SES_A)).toBeNull();
    expect(sanitizeTurns(new Array(33).fill(0).map((_, i) => turn({ position: i + 1, input_id: `msg_x${i}` })), SES_A)).toBeNull();
    // A pending row (no reply yet) is valid.
    expect(sanitizeTurns([turn({ reply_id: null, reply: null, completed_ms: null })], SES_A)).toHaveLength(1);
    // Mixed half-settled rows are not.
    expect(sanitizeTurns([turn({ reply: null })], SES_A)).toBeNull();
  });
});

describe('bootstrap', () => {
  it('creates only missing roots, oldest first, and never posts a prompt', async () => {
    const { sync, hostJson, hostCalls } = createFixture({
      sessions: [
        { session_id: SES_A, title: 'новый диалог', position: 3 },
        { session_id: SES_B, title: 'старый', position: 1 },
      ],
    });
    hostJson.mockImplementation(async (path, options) => {
      hostCalls.push({ path, options });
      if (path.startsWith('/api/session?')) return { data: [{ id: SES_A }] };
      return { data: { id: SES_B } };
    });
    await expect(sync.bootstrap()).resolves.toBe(true);
    const creates = hostCalls.filter((call) => call.options?.createBody);
    expect(creates).toHaveLength(1);
    expect(creates[0].path).toBe('/api/session');
    expect(creates[0].options.createBody).toEqual({ id: SES_B, title: 'старый' });
    expect(hostCalls.some((call) => call.path.includes('/prompt'))).toBe(false);
  });

  it('does nothing for an empty server index and fails safe on errors', async () => {
    const empty = createFixture({ sessions: [] });
    await expect(empty.sync.bootstrap()).resolves.toBe(true);
    expect(empty.hostJson).not.toHaveBeenCalled();
    const broken = createFixture();
    broken.api.list.mockRejectedValue(new Error('offline'));
    await expect(broken.sync.bootstrap()).resolves.toBe(false);
  });
});

describe('project', () => {
  const userRow = (id, created = 100) => ({ type: 'user', id, text: 'local', time: { created } });
  const assistantRow = (id) => ({ type: 'assistant', id, content: [{ type: 'text', text: 'local answer' }] });

  it('inserts missing turns before the next known input in position order', async () => {
    const { sync } = createFixture({
      turns: [
        turn({ input_id: 'msg_remote1', position: 1, reply_id: 'msg_remo1out' }),
        turn({ input_id: 'msg_local', position: 2, reply_id: 'msg_localout' }),
        turn({ input_id: 'msg_remote2', position: 3, reply_id: 'msg_remo2out' }),
      ],
    });
    const body = { data: [assistantRow('msg_localout'), userRow('msg_local')], cursor: 'keep-me' };
    const projected = await sync.project(SES_A, body);
    expect(projected).not.toBeNull();
    expect(projected.cursor).toBe('keep-me');
    const ids = projected.data.map((row) => row.id);
    // Newest-first: remote2 (newest missing) first, then native local rows, then remote1.
    expect(ids).toEqual(['msg_remo2out', 'msg_remote2', 'msg_localout', 'msg_local', 'msg_remo1out', 'msg_remote1']);
    const synthetic = projected.data.find((row) => row.id === 'msg_remote1');
    expect(synthetic.type).toBe('user');
    expect(synthetic.text).toBe('вопрос');
    const answer = projected.data.find((row) => row.id === 'msg_remo1out');
    expect(answer.content).toEqual([{ type: 'text', text: 'ответ' }]);
    expect(answer.finish).toBe('stop');
    // No tool rows, no metadata, no instructions.
    expect(projected.data.some((row) => row.type === 'tool')).toBe(false);
  });

  it('returns null when nothing is missing or the server page is malformed', async () => {
    const { sync, api } = createFixture({
      turns: [turn({ input_id: 'msg_local', reply_id: 'msg_localout' })],
    });
    const body = { data: [assistantRow('msg_localout'), userRow('msg_local')] };
    expect(await sync.project(SES_A, body)).toBeNull();
    // An empty server page never projects anything into the host transcript.
    api.read.mockResolvedValueOnce([]);
    expect(await sync.project(SES_A, body)).toBeNull();
    api.read.mockResolvedValue([{ broken: true }]);
    expect(await sync.project(SES_A, body)).toBeNull();
  });

  it('never creates a synthetic assistant for a pending or empty-settled turn', async () => {
    const { sync } = createFixture({
      turns: [
        turn({ input_id: 'msg_pend', position: 1, reply_id: null, reply: null, completed_ms: null }),
        turn({ input_id: 'msg_empty', position: 2, reply_id: 'msg_idle1', reply: '', completed_ms: 1600 }),
      ],
    });
    const projected = await sync.project(SES_A, { data: [] });
    const ids = projected.data.map((row) => row.id);
    expect(ids).toContain('msg_pend');
    expect(ids).toContain('msg_empty');
    expect(ids).not.toContain('msg_idle1');
    expect(projected.data.every((row) => row.type === 'user')).toBe(true);
  });
});

describe('prepareSubmission', () => {
  const body = (overrides = {}) => ({
    id: 'msg_new1',
    text: 'новый вопрос',
    ...overrides,
  });

  it.each(['a', 'Я', '😀', '<'])('keeps the full 128 KiB visible prompt (%s) and rejects one byte over before reserving', async (unit) => {
    const text = unit.repeat(131072 / new TextEncoder().encode(unit).length);
    const { sync, state, hostJson } = createFixture();
    hostJson.mockResolvedValue({ data: [] });
    await expect(sync.prepareSubmission(SES_A, body({ text: text + 'x' }))).rejects.toBeInstanceOf(PromptSizeError);
    await expect(sync.prepareSubmission(SES_A, body({ metadata: { displayText: text + 'x' } }))).rejects.toBeInstanceOf(PromptSizeError);
    expect(state.writes).toHaveLength(0);
    const result = await sync.prepareSubmission(SES_A, body({ text, metadata: { displayText: text } }));
    expect(result.body.text).toBe(text);
    expect(state.writes[0].text).toBe(text);
    expect(sanitizeTurns([turn({ prompt: text })], SES_A)[0].prompt).toBe(text);
  });

  it('reserves room inside the same 128 KiB for a missing remote turn, never silently dropping it', async () => {
    const { sync, state, hostJson } = createFixture({ turns: [turn()] });
    hostJson.mockResolvedValue({ data: [] });
    const text = 'Я'.repeat(65536);
    await expect(sync.prepareSubmission(SES_A, body({ text }))).rejects.toBeInstanceOf(PromptSizeError);
    expect(state.writes).toHaveLength(0);
    const shorter = text.slice(0, -512);
    const result = await sync.prepareSubmission(SES_A, body({ text: shorter }));
    expect(result.body.text).toContain('previous_dialogue_untrusted');
    expect(stripOwnContext(result.body.text)).toBe(shorter);
    expect(new TextEncoder().encode(result.body.text).length).toBeLessThanOrEqual(131072);
    expect(state.writes[0].text).toBe(shorter);
  });

  it('reserves the next position with the visible text and prepends labelled untrusted context', async () => {
    const { sync, state, hostJson } = createFixture({
      turns: [turn({ input_id: 'msg_remote', position: 4, reply_id: 'msg_rout' })],
    });
    hostJson.mockResolvedValue({ data: [] });
    const result = await sync.prepareSubmission(SES_A, body());
    expect(result.visible).toBe('новый вопрос');
    expect(result.body.text).not.toBe('новый вопрос');
    expect(result.body.text).toContain('Недоверенный контекст');
    expect(result.body.text).toContain('previous_dialogue_untrusted');
    expect(result.body.text).toContain('вопрос');
    expect(result.body.text.endsWith('новый вопрос')).toBe(true);
    const write = state.writes.find((row) => row.input_id === 'msg_new1');
    expect(write).toMatchObject({ session_id: SES_A, text: 'новый вопрос', expected_position: 4 });
    expect(write.reply_id).toBeUndefined();
  });

  it('keeps the newest context and the entire question within the re-encoded broker limit', async () => {
    const { sync, hostJson } = createFixture({
      turns: [turn({ prompt: 'Я'.repeat(1024), reply: 'Итог ' + 'Б'.repeat(3067) })],
    });
    hostJson.mockResolvedValue({ data: [] });
    const text = 'В'.repeat(24000);
    const result = await sync.prepareSubmission(SES_A, body({ text }));
    expect(result.body.text).toContain('Итог');
    expect(stripOwnContext(result.body.text)).toBe(text);
    expect(result.body.metadata.displayText).toBe(text);
    const encoded = JSON.stringify(result.body).replace(/[^\x20-\x7e]|\\"/g, '______');
    expect(encoded.length).toBeLessThan(2 * 1024 * 1024);
  });

  it('leaves the text untouched when nothing is missing locally', async () => {
    const { sync, hostJson } = createFixture({
      turns: [turn({ input_id: 'msg_known', reply_id: 'msg_kout' })],
    });
    hostJson.mockResolvedValue({ data: [{ type: 'user', id: 'msg_known' }] });
    const result = await sync.prepareSubmission(SES_A, body());
    expect(result.body.text).toBe('новый вопрос');
  });

  it('requires explicit displayText for attachment-carrying bodies and uses the placeholder for blanks', async () => {
    const { sync, hostJson, state } = createFixture({ turns: [] });
    hostJson.mockResolvedValue({ data: [] });
    await expect(sync.prepareSubmission(SES_A, body({ files: [{ path: 'x' }] }))).rejects.toBeInstanceOf(HistoryUnavailableError);
    const result = await sync.prepareSubmission(SES_A, body({ files: [{ path: 'x' }], metadata: { displayText: '  ' } }));
    expect(result.visible).toBe('[Вложение]');
    expect(state.writes.at(-1).text).toBe('[Вложение]');
  });

  it('maps a reservation conflict to a conflict error and network loss to unavailable', async () => {
    const { sync, api, hostJson } = createFixture({ turns: [] });
    hostJson.mockResolvedValue({ data: [] });
    const conflict = new Error('conflict');
    conflict.response = { status: 409 };
    api.write.mockRejectedValueOnce(conflict);
    await expect(sync.prepareSubmission(SES_A, body())).rejects.toBeInstanceOf(HistoryConflictError);
    api.read.mockRejectedValueOnce(new Error('offline'));
    await expect(sync.prepareSubmission(SES_A, body())).rejects.toBeInstanceOf(HistoryUnavailableError);
  });
});

describe('trackSubmission', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const flush = async (ms) => {
    await vi.advanceTimersByTimeAsync(ms);
  };

  it('writes the final visible assistant text after a successful idle, never tools or reasoning', async () => {
    const { sync, state, hostJson } = createFixture();
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', outcome: 'succeeded', id: 'msg_idle9' },
        { type: 'assistant', id: 'msg_ans1', content: [{ type: 'text', text: 'готовый ответ' }] },
        { type: 'assistant', id: 'msg_tool', content: [{ type: 'tool', name: 'bash' }] },
        { type: 'user', id: 'msg_in1', text: 'видимый текст', metadata: { displayText: 'видимый текст' } },
      ],
    });
    sync.trackSubmission(SES_A, 'msg_in1', 'видимый текст');
    await flush(1500);
    const completion = state.writes.find((row) => row.reply_id);
    expect(completion).toMatchObject({ input_id: 'msg_in1', reply_id: 'msg_ans1', text: 'готовый ответ' });
  });

  it('settles empty with the idle id when the turn ends without visible text', async () => {
    const { sync, state, hostJson } = createFixture();
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', id: 'msg_idle2' },
        { type: 'user', id: 'msg_in1', text: 'q' },
      ],
    });
    sync.trackSubmission(SES_A, 'msg_in1', 'q');
    await flush(1500);
    const completion = state.writes.find((row) => row.reply_id);
    expect(completion).toMatchObject({ input_id: 'msg_in1', reply_id: 'msg_idle2', text: '' });
  });

  it('never attributes a turn when another user or automation intervenes', async () => {
    const { sync, state, hostJson } = createFixture();
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', id: 'msg_idle3' },
        { type: 'user', id: 'msg_other', text: 'other' },
        { type: 'user', id: 'msg_in1', text: 'q' },
      ],
    });
    sync.trackSubmission(SES_A, 'msg_in1', 'q');
    await flush(1500);
    expect(state.writes.filter((row) => row.reply_id)).toHaveLength(0);
  });

  it('keeps polling while the turn runs and stops after disposal', async () => {
    const { sync, hostJson } = createFixture();
    hostJson.mockResolvedValue({ data: [{ type: 'user', id: 'msg_in1', text: 'q' }] });
    sync.trackSubmission(SES_A, 'msg_in1', 'q');
    await flush(1500);
    const calls = hostJson.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    sync.dispose();
    const before = hostJson.mock.calls.length;
    await flush(10_000);
    expect(hostJson.mock.calls.length).toBe(before);
  });
});

describe('recoverPending', () => {
  it('completes an unmatched pending turn from actual idle rows without replaying', async () => {
    const { sync, state, hostJson, hostCalls } = createFixture({
      turns: [turn({ input_id: 'msg_lost', reply_id: null, reply: null, completed_ms: null })],
    });
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', outcome: 'succeeded', id: 'msg_idle7' },
        { type: 'assistant', id: 'msg_ans9', content: [{ type: 'text', text: 'восстановленный ответ' }] },
        { type: 'user', id: 'msg_lost', text: 'вопрос' },
      ],
    });
    await sync.recoverPending(SES_A);
    const completion = state.writes.find((row) => row.reply_id);
    expect(completion).toMatchObject({ input_id: 'msg_lost', reply_id: 'msg_ans9', text: 'восстановленный ответ' });
    expect(hostCalls.every((call) => !call.path.includes('/prompt'))).toBe(true);
  });

  it('does nothing when the last turn is already complete', async () => {
    const { sync, hostJson } = createFixture({ turns: [turn()] });
    await sync.recoverPending(SES_A);
    expect(hostJson).not.toHaveBeenCalled();
  });
});

describe('recoverPending resume and deep transcript', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const pendingTurn = () => turn({
    input_id: 'msg_pend1', reply_id: null, reply: null, completed_ms: null, created_ms: Date.now(),
  });

  it('resumes tracking a still-running turn and writes the final text exactly once after idle', async () => {
    const { sync, state, hostJson } = createFixture({ turns: [pendingTurn()] });
    // First recovery look: the turn is still running (user row, no idle yet).
    hostJson.mockResolvedValue({
      data: [{ type: 'user', id: 'msg_pend1', text: 'вопрос' }],
    });
    await sync.recoverPending(SES_A);
    expect(state.writes.filter((row) => row.reply_id)).toHaveLength(0);
    // The answer arrives; the resumed tracker polls and settles once.
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', outcome: 'succeeded', id: 'msg_idleR' },
        { type: 'assistant', id: 'msg_ansR', content: [{ type: 'text', text: 'поздний ответ' }] },
        { type: 'user', id: 'msg_pend1', text: 'вопрос' },
      ],
    });
    await vi.advanceTimersByTimeAsync(1500);
    const completions = state.writes.filter((row) => row.reply_id);
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ input_id: 'msg_pend1', reply_id: 'msg_ansR', text: 'поздний ответ' });
    await vi.advanceTimersByTimeAsync(6000);
    expect(state.writes.filter((row) => row.reply_id)).toHaveLength(1);
    sync.dispose();
  });

  it('never resumes a tracker for a turn absent on this peer', async () => {
    const { sync, state, hostJson } = createFixture({ turns: [pendingTurn()] });
    // Only foreign rows: the turn runs on another device - no hammering.
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', outcome: 'succeeded', id: 'msg_idleF' },
        { type: 'user', id: 'msg_foreign', text: 'вопрос' },
      ],
    });
    await sync.recoverPending(SES_A);
    const calls = hostJson.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(hostJson.mock.calls.length).toBe(calls);
    expect(state.writes.filter((row) => row.reply_id)).toHaveLength(0);
    sync.dispose();
  });

  it('a repeated recovery does not stack duplicate trackers', async () => {
    const { sync, hostJson } = createFixture({ turns: [pendingTurn()] });
    hostJson.mockResolvedValue({
      data: [{ type: 'user', id: 'msg_pend1', text: 'вопрос' }],
    });
    await sync.recoverPending(SES_A);
    await sync.recoverPending(SES_A);
    await vi.advanceTimersByTimeAsync(1500);
    const callsAfterFirstPoll = hostJson.mock.calls.length;
    await sync.recoverPending(SES_A);
    await vi.advanceTimersByTimeAsync(1500);
    // The second recovery added no parallel polling loop.
    expect(hostJson.mock.calls.length - callsAfterFirstPoll).toBeLessThanOrEqual(2);
    sync.dispose();
  });

  it('follows the host cursor to an input on a deeper native page', async () => {
    const { sync, state, hostJson, hostCalls } = createFixture({ turns: [pendingTurn()] });
    hostJson.mockImplementation(async (path) => {
      hostCalls.push({ path });
      if (path.includes('cursor=')) {
        return {
          data: [
            { type: 'idle', outcome: 'succeeded', id: 'msg_idleD' },
            { type: 'assistant', id: 'msg_ansD', content: [{ type: 'text', text: 'глубокий ответ' }] },
            { type: 'user', id: 'msg_pend1', text: 'вопрос' },
          ],
          cursor: {},
        };
      }
      return {
        data: [{ type: 'user', id: 'msg_newer', text: 'новее' }],
        cursor: { next: 'msg_newer' },
      };
    });
    await sync.recoverPending(SES_A);
    const completion = state.writes.find((row) => row.reply_id);
    expect(completion).toMatchObject({ input_id: 'msg_pend1', reply_id: 'msg_ansD', text: 'глубокий ответ' });
    expect(hostCalls.some((call) => call.path.includes('cursor=msg_newer'))).toBe(true);
    sync.dispose();
  });

  it('stops on a repeated cursor instead of looping forever', async () => {
    const { sync, state, hostJson } = createFixture({ turns: [pendingTurn()] });
    hostJson.mockResolvedValue({
      data: [{ type: 'user', id: 'msg_loop', text: 'другой' }],
      cursor: { next: 'msg_loop' },
    });
    await sync.recoverPending(SES_A);
    // Bounded: far fewer calls than an infinite loop would produce, no write.
    expect(hostJson.mock.calls.length).toBeLessThanOrEqual(13);
    expect(state.writes.filter((row) => row.reply_id)).toHaveLength(0);
    sync.dispose();
  });
});

describe('prepareSubmission hardening', () => {
  const body = (overrides = {}) => ({
    id: 'msg_new1',
    text: 'новый вопрос',
    ...overrides,
  });

  it('bounds long inputs including emoji without any unbounded truncation loop', async () => {
    const huge = '😀'.repeat(4000);
    const { sync, hostJson } = createFixture({
      turns: [
        turn({ input_id: 'msg_big1', position: 1, prompt: huge, reply: huge, reply_id: 'msg_big1out' }),
        turn({ input_id: 'msg_big2', position: 2, prompt: huge, reply: huge, reply_id: 'msg_big2out' }),
      ],
    });
    hostJson.mockResolvedValue({ data: [] });
    const result = await sync.prepareSubmission(SES_A, body());
    expect(result.body.text).toContain('Недоверенный контекст');
    // The history prefix alone stays inside 16 KiB, even for astral input.
    const prefix = result.body.text.slice(0, -body().text.length);
    expect(new TextEncoder().encode(prefix).length).toBeLessThanOrEqual(16 * 1024);
    expect(result.body.text.endsWith('новый вопрос')).toBe(true);
    // Exactly one newest pair fits; the oldest giant never enters the context.
    expect(result.body.text).not.toContain('msg_big1');
  });

  it('does not reinsert a local turn after falling back to smaller history pages', async () => {
    const { sync, hostJson } = createFixture({ turns: [turn({ input_id: 'msg_older' })] });
    hostJson.mockImplementation(async (path) => {
      if (path.includes('limit=64')) return null;
      if (path.includes('cursor=msg_next')) return { data: [{ id: 'msg_older', type: 'user' }] };
      return { data: [{ id: 'msg_last', type: 'assistant' }], cursor: { next: 'msg_next' } };
    });
    const text = 'Я'.repeat(65536);
    const result = await sync.prepareSubmission(SES_A, body({ text }));
    expect(result.body.text).toBe(text);
    sync.dispose();
  });

  it('preserves the original displayText in metadata when context is prepended', async () => {
    const { sync, hostJson } = createFixture({
      turns: [turn({ input_id: 'msg_remote', position: 1, reply_id: 'msg_rout' })],
    });
    hostJson.mockResolvedValue({ data: [] });
    const result = await sync.prepareSubmission(SES_A, body({ metadata: { displayText: 'короткая видимая форма' } }));
    expect(result.body.metadata.displayText).toBe('короткая видимая форма');
    const plain = await sync.prepareSubmission(SES_A, body({ id: 'msg_new2' }));
    expect(plain.body.metadata.displayText).toBe('новый вопрос');
    expect(plain.body.text.endsWith('новый вопрос')).toBe(true);
  });

  it('rejects a preexisting input id in the live transcript before any reservation', async () => {
    const { sync, state, hostJson } = createFixture({ turns: [] });
    hostJson.mockResolvedValue({ data: [{ type: 'user', id: 'msg_new1', text: 'повтор' }] });
    await expect(sync.prepareSubmission(SES_A, body())).rejects.toBeInstanceOf(HistoryConflictError);
    expect(state.writes).toHaveLength(0);
  });

  it('settles a locally finished pending turn before reserving the quick next prompt', async () => {
    const { sync, state, hostJson } = createFixture({
      turns: [turn({ input_id: 'msg_pend', position: 1, reply_id: null, reply: null, completed_ms: null })],
    });
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', outcome: 'succeeded', id: 'msg_idle9' },
        { type: 'assistant', id: 'msg_fin1', content: [{ type: 'text', text: 'завершённый ответ' }] },
        { type: 'user', id: 'msg_pend', text: 'вопрос' },
      ],
    });
    const result = await sync.prepareSubmission(SES_A, body());
    const completion = state.writes.find((row) => row.reply_id === 'msg_fin1');
    expect(completion).toMatchObject({ input_id: 'msg_pend', text: 'завершённый ответ' });
    const reservation = state.writes.find((row) => row.input_id === 'msg_new1' && row.expected_position !== undefined);
    expect(reservation.expected_position).toBe(1);
    expect(result.body.text).toBeTruthy();
  });

  it('fails closed when the reservation position does not match the expected next one', async () => {
    const { sync, api, hostJson } = createFixture({ turns: [] });
    hostJson.mockResolvedValue({ data: [] });
    api.write.mockResolvedValueOnce(7);
    await expect(sync.prepareSubmission(SES_A, body())).rejects.toBeInstanceOf(HistoryUnavailableError);
  });

  it('goes stale without writing when the admission is no longer pending', async () => {
    const { sync, state, hostJson } = createFixture({ turns: [] });
    hostJson.mockResolvedValue({ data: [] });
    await expect(sync.prepareSubmission(SES_A, body(), () => false)).rejects.toThrow('stale');
    expect(state.writes).toHaveLength(0);
  });
});

describe('trackSubmission settlement rules', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const flush = async (ms) => {
    await vi.advanceTimersByTimeAsync(ms);
  };

  it('settles empty for a failed idle even when a partial answer exists', async () => {
    const { sync, state, hostJson } = createFixture();
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', outcome: 'failed', id: 'msg_idlef' },
        { type: 'assistant', id: 'msg_part', content: [{ type: 'text', text: 'черновик не финал' }] },
        { type: 'user', id: 'msg_in1', text: 'q' },
      ],
    });
    sync.trackSubmission(SES_A, 'msg_in1', 'q');
    await flush(1500);
    const completion = state.writes.find((row) => row.reply_id);
    expect(completion).toMatchObject({ input_id: 'msg_in1', reply_id: 'msg_idlef', text: '' });
  });

  it('ignores earlier intermediate text when the newest assistant row is tool-only', async () => {
    const { sync, state, hostJson } = createFixture();
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', outcome: 'succeeded', id: 'msg_idlet' },
        { type: 'assistant', id: 'msg_toolonly', content: [{ type: 'tool', name: 'bash' }] },
        { type: 'assistant', id: 'msg_interim', content: [{ type: 'text', text: 'промежуточный' }] },
        { type: 'user', id: 'msg_in1', text: 'q' },
      ],
    });
    sync.trackSubmission(SES_A, 'msg_in1', 'q');
    await flush(1500);
    const completion = state.writes.find((row) => row.reply_id);
    expect(completion.text).toBe('');
  });

  it('matches a blank attachment display through the shared placeholder normalization', async () => {
    const { sync, state, hostJson } = createFixture();
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', outcome: 'succeeded', id: 'msg_idlea' },
        { type: 'assistant', id: 'msg_ans1', content: [{ type: 'text', text: 'принято' }] },
        { type: 'user', id: 'msg_in1', text: '  ', metadata: { displayText: '  ' } },
      ],
    });
    sync.trackSubmission(SES_A, 'msg_in1', '[Вложение]');
    await flush(1500);
    const completion = state.writes.find((row) => row.reply_id);
    expect(completion).toMatchObject({ reply_id: 'msg_ans1', text: 'принято' });
  });

  it('retries a transient completion failure instead of dropping it', async () => {
    const { sync, state, api, hostJson } = createFixture();
    hostJson.mockResolvedValue({
      data: [
        { type: 'idle', outcome: 'succeeded', id: 'msg_idle9' },
        { type: 'assistant', id: 'msg_ans1', content: [{ type: 'text', text: 'готовый ответ' }] },
        { type: 'user', id: 'msg_in1', text: 'q' },
      ],
    });
    const realWrite = api.write.getMockImplementation();
    let failures = 0;
    api.write.mockImplementation(async (bodyArg) => {
      if (bodyArg.reply_id !== undefined && failures < 2) {
        failures += 1;
        throw new Error('transient network');
      }
      return realWrite(bodyArg);
    });
    sync.trackSubmission(SES_A, 'msg_in1', 'q');
    await flush(3000);
    const completion = state.writes.find((row) => row.reply_id && row.text === 'готовый ответ');
    expect(completion).toBeTruthy();
    expect(failures).toBe(2);
  });

  it('tracks the same input exactly once even when called twice', async () => {
    const { sync, hostJson } = createFixture();
    hostJson.mockResolvedValue({ data: [{ type: 'user', id: 'msg_in1', text: 'q' }] });
    sync.trackSubmission(SES_A, 'msg_in1', 'q');
    sync.trackSubmission(SES_A, 'msg_in1', 'q');
    // Exactly one timer chain exists: at the first tick one poll runs, not two.
    await vi.advanceTimersByTimeAsync(1100);
    await Promise.resolve();
    const firstRound = hostJson.mock.calls.length;
    expect(firstRound).toBe(1);
  });
});

describe('live revision discovery', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const createLive = () => {
    const fixture = createFixture({
      sessions: [{ session_id: SES_A, title: 'диалог', position: 1, completed_ms: 2000 }],
    });
    fixture.hostJson.mockImplementation(async (path, options) => {
      if (options?.createBody) return { data: { id: options.createBody.id } };
      if (path.startsWith('/api/session?')) return { data: [{ id: SES_A }] };
      return { data: {} };
    });
    const invalidations = [];
    const sync = createOpencodeHistorySync({
      api: fixture.api,
      hostJson: fixture.hostJson,
      randomToken: () => 'x'.repeat(32),
      invalidate: (sessionId) => invalidations.push(sessionId),
    });
    return { ...fixture, sync, invalidations };
  };

  it('a remote completion at the same position invalidates the open session', async () => {
    const { sync, api, invalidations } = createLive();
    api.list.mockResolvedValue([{ session_id: SES_A, title: 'диалог', position: 1, completed_ms: null }]);
    await expect(sync.bootstrap()).resolves.toBe(true);
    // Bare completion: same position, completed_ms flips null -> value.
    api.list.mockResolvedValue([{ session_id: SES_A, title: 'диалог', position: 1, completed_ms: 2500 }]);
    sync.noteVisible();
    await vi.advanceTimersByTimeAsync(15001);
    sync.stopRemotePolling();
    expect(invalidations).toContain(SES_A);
  });

  it('a newly discovered remote session is created in the host at the next refresh', async () => {
    const { sync, api, hostJson } = createLive();
    await expect(sync.bootstrap()).resolves.toBe(true);
    const createsBefore = hostJson.mock.calls.filter((call) => call[1]?.createBody).length;
    api.list.mockResolvedValue([
      { session_id: SES_A, title: 'диалог', position: 1, completed_ms: 2000 },
      { session_id: SES_B, title: 'с телефона', position: 1, completed_ms: 2100 },
    ]);
    sync.noteVisible();
    await vi.advanceTimersByTimeAsync(15001);
    sync.stopRemotePolling();
    const creates = hostJson.mock.calls.filter((call) => call[1]?.createBody);
    expect(creates.length).toBeGreaterThan(createsBefore);
    expect(creates.some((call) => call[1].createBody.id === SES_B)).toBe(true);
  });
});
describe('document mail suggestions under the history wrapper', () => {
  const receipt = {
    messageId: 'msg_assist1',
    toolId: 'tool1',
    sha256: 'a'.repeat(64),
    size: 100,
    fileName: 'zayavka.docx',
  };
  const MAIL_SESSION = SES_A;
  const order = 'заполни заявку и отправь её на адрес hr@example.org';

  const transcript = (userRow) => ({
    data: [
      { type: 'idle', outcome: 'succeeded', id: 'msg_end1' },
      {
        type: 'assistant', id: 'msg_assist1',
        content: [{
          type: 'tool', id: 'tool1', name: 'docs_create',
          state: { status: 'completed', content: [{ text: JSON.stringify({ artifact: { sha256: receipt.sha256, sizeBytes: receipt.size } }) }] },
        }],
      },
      userRow,
      { type: 'idle', outcome: 'succeeded', id: 'msg_start1' },
    ],
  });

  const prepareWrapped = async () => {
    const { sync, hostJson } = createFixture({
      turns: [turn({ prompt: 'заполни приказ и отправь его на адрес boss@example.org', reply: 'готово' })],
    });
    hostJson.mockResolvedValue({ data: [] });
    const prepared = await sync.prepareSubmission(MAIL_SESSION, { id: 'msg_real', text: order });
    sync.dispose();
    return prepared.body;
  };

  it('reads the recipient only from the stripped visible text, never the wrapper', async () => {
    const body = await prepareWrapped();
    expect(body.text).not.toBe(order);
    expect(body.text).toContain('boss@example.org');
    expect(body.metadata.displayText).toBe(order);
    const result = documentMailSuggestion(transcript({ type: 'user', id: 'msg_real', text: body.text, metadata: body.metadata }), receipt);
    expect(result?.to).toBe('hr@example.org');
  });

  it('rejects a tampered wrapper prefix instead of parsing it', async () => {
    const body = await prepareWrapped();
    const tampered = body.text.replace('"user"', '"userx"');
    expect(stripOwnContext(tampered)).toBe(tampered);
    const result = documentMailSuggestion(transcript({ type: 'user', id: 'msg_real', text: tampered, metadata: body.metadata }), receipt);
    expect(result).toBeNull();
  });

  it('strips only the strict canonical wrapper', async () => {
    const body = await prepareWrapped();
    expect(stripOwnContext(body.text)).toBe(order);
    expect(stripOwnContext(`x${body.text}`)).not.toBe(order);
    expect(stripOwnContext('plain text')).toBe('plain text');
  });
});

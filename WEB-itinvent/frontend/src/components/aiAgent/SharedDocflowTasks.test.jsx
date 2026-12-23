import { act, render, screen, waitFor } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SharedDocflowTasks from './SharedDocflowTasks';
import { synchronizeBrowserAccount } from '../../lib/browserAccountSession';

// The embedded real page is covered in src/pages/Docflow.test.jsx; here the panel
// contract is exactly which opaque ref crosses the boundary, and when.
const embeddedProps = vi.hoisted(() => ({ current: null }));
vi.mock('../../pages/Docflow', () => ({
  default: (props) => {
    embeddedProps.current = props;
    return <div data-testid="embedded-docflow" data-ref={props.assistantTaskRef} data-inline={String(props.assistantInline)} />;
  },
}));

const USER_ID = 7;
const SESSION_ID = `ses_${'d'.repeat(26)}`;
const REF_ONE = '11111111-1111-4111-8111-111111111111';
const REF_TWO = '22222222-2222-4222-8222-222222222222';

const trustedClick = (element) => {
  act(() => {
    Simulate.click(element, { nativeEvent: { isTrusted: true } });
  });
};

const untrustedClick = (element) => {
  act(() => {
    Simulate.click(element, { nativeEvent: { isTrusted: false } });
  });
};

const flush = async () => {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
    }
  });
};

const envelope = (payload, nonce = 'ab12cd34') => (
  `<<UNTRUSTED_tool_result nonce=${nonce} source=hub_mcp>>\n${JSON.stringify(payload)}\n<<END_UNTRUSTED_tool_result nonce=${nonce}>>`
);

const toolRow = ({ name, payload, nonce, messageId = 'msg_a1', partId = 'part-1' }) => ({
  type: 'assistant',
  id: messageId,
  content: [{
    type: 'tool',
    id: partId,
    executed: false,
    name,
    state: {
      status: 'completed',
      content: [{ type: 'text', text: envelope(payload, nonce) }],
    },
  }],
});

const taskItem = (ref, title, extra = {}) => ({
  ref,
  title,
  number: '00-1234',
  author: 'Иванов И.И.',
  due_at: '2025-01-20T10:00:00',
  completed: false,
  state_token: 'test-only-model-sentinel',
  available_actions: [{ code: 'approve' }],
  ...extra,
});

const searchPayload = (items, nonce = 'ab12cd34') => ({
  ok: true,
  tool_id: 'docflow.tasks.search',
  mcp_trust: { nonce },
  data: { scope: 'inbox', items, returned_count: items.length, truncated: false },
});

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const REF_THREE = '33333333-3333-4333-8333-333333333333';

// Server-shaped paged search: one exact search_key per term, offsets chaining forward.
const pagedSearchPayload = ({ items, offset, hasMore, nextOffset, total, key = KEY_A, scope = 'inbox', nonce = 'ab12cd34' }) => ({
  ok: true,
  tool_id: 'docflow.tasks.search',
  mcp_trust: { nonce },
  data: {
    scope, items, offset, has_more: hasMore, next_offset: nextOffset, total,
    search_key: key, returned_count: items.length, truncated: hasMore,
  },
});

const pagedRows = ({ firstPage, lastPage }) => turnRows({
  assistantRows: [
    toolRow({ name: 'hub_docflow_tasks_search', payload: lastPage, messageId: 'msg_page2', partId: 'part-p2' }),
    toolRow({ name: 'hub_docflow_tasks_search', payload: firstPage, messageId: 'msg_page1', partId: 'part-p1' }),
  ],
});

const getPayload = (item, nonce = 'ab12cd34') => ({
  ok: true,
  tool_id: 'docflow.tasks.get',
  mcp_trust: { nonce },
  data: item,
});

// Newest-first /message shape: idle outcome row, then assistant rows, then the user row.
const turnRows = ({ assistantRows = [], outcome = 'succeeded', userId = 'msg_u1', userMeta = undefined }) => [
  { type: 'idle', outcome },
  ...assistantRows,
  { type: 'user', id: userId, metadata: userMeta },
];

const createController = (rows) => ({
  listSharedDocuments: vi.fn(async () => rows),
});

const renderPanel = (controller, props = {}) => render(
  <SharedDocflowTasks
    getController={() => controller}
    sessionId={SESSION_ID}
    userId={USER_ID}
    activity={null}
    canAct
    {...props}
  />,
);

describe('SharedDocflowTasks contextual panel', () => {
  beforeEach(() => {
    embeddedProps.current = null;
    localStorage.setItem('user', JSON.stringify({ id: USER_ID }));
    synchronizeBrowserAccount(String(USER_ID));
  });

  it('has no toolbar trigger button at all', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([taskItem(REF_ONE, 'Задание А')]) })],
    });
    renderPanel(createController(rows));
    await flush();
    expect(screen.queryByRole('button', { name: 'Задания ДО' })).toBeNull();
    expect(await screen.findByText('1С:Документооборот')).toBeTruthy();
  });

  it('shows nothing for an ordinary non-DO turn, a failed turn or automation', async () => {
    for (const rows of [
      turnRows({ assistantRows: [{ type: 'assistant', id: 'msg_t', content: [{ type: 'text', text: 'обычный ответ' }] }] }),
      turnRows({ outcome: 'failed', assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([taskItem(REF_ONE, 'А')]) })] }),
      turnRows({ userMeta: { automation: 'revoke' }, assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([taskItem(REF_ONE, 'А')]) })] }),
      turnRows({ assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([]) })] }),
    ]) {
      const { unmount } = renderPanel(createController(rows));
      await flush();
      expect(screen.queryByText('1С:Документооборот')).toBeNull();
      unmount();
    }
  });

  it('lists search results without auto-selecting when several tasks match', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({
        name: 'hub_hub_docflow_tasks_search',
        payload: searchPayload([taskItem(REF_ONE, 'Одинаковое'), taskItem(REF_TWO, 'Одинаковое')]),
      })],
    });
    renderPanel(createController(rows));
    expect((await screen.findAllByText('Одинаковое')).length).toBe(2);
    expect(screen.queryByTestId('embedded-docflow')).toBeNull();
  });

  it('selects exactly the clicked ref among identical titles, without history fields crossing', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({
        name: 'hub_docflow_tasks_search',
        payload: searchPayload([taskItem(REF_ONE, 'Одинаковое'), taskItem(REF_TWO, 'Одинаковое')]),
      })],
    });
    renderPanel(createController(rows));
    const buttons = await screen.findAllByRole('button', { name: 'Действия' });
    trustedClick(buttons[1]);
    await flush();

    const embedded = await screen.findByTestId('embedded-docflow');
    expect(embedded.getAttribute('data-ref')).toBe(REF_TWO);
    expect(embedded.getAttribute('data-inline')).toBe('true');
    expect(embeddedProps.current.assistantTaskRef).toBe(REF_TWO);
    expect(embeddedProps.current.stateToken).toBeUndefined();
    expect(typeof embeddedProps.current.onAssistantClose).toBe('function');
    // The panel itself stays mounted: success and command UI must remain visible.
    expect(screen.getByText('1С:Документооборот')).toBeTruthy();
  });

  it('denies synthetic clicks on row actions', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({
        name: 'hub_docflow_tasks_search',
        payload: searchPayload([taskItem(REF_ONE, 'Одинаковое'), taskItem(REF_TWO, 'Одинаковое')]),
      })],
    });
    renderPanel(createController(rows));
    const buttons = await screen.findAllByRole('button', { name: 'Действия' });
    untrustedClick(buttons[0]);
    await flush();
    expect(screen.queryByTestId('embedded-docflow')).toBeNull();
  });

  it('auto-displays live actions for a single found task without any click', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([taskItem(REF_ONE, 'Единственное')]) })],
    });
    renderPanel(createController(rows));
    await flush();
    const embedded = await screen.findByTestId('embedded-docflow');
    expect(embedded.getAttribute('data-ref')).toBe(REF_ONE);
  });

  it('prefers the explicit detail read over the search list in the same turn', async () => {
    const rows = turnRows({
      assistantRows: [
        // Newest-first: the get is the later, explicit choice.
        toolRow({ name: 'hub_docflow_tasks_get', messageId: 'msg_a2', partId: 'p2', payload: getPayload(taskItem(REF_TWO, 'Выбранное'), 'aa00aa00'), nonce: 'aa00aa00' }),
        toolRow({ name: 'hub_docflow_tasks_search', messageId: 'msg_a1', partId: 'p1', payload: searchPayload([taskItem(REF_ONE, 'Первое'), taskItem(REF_TWO, 'Выбранное')]) }),
      ],
    });
    renderPanel(createController(rows));
    await flush();
    const embedded = await screen.findByTestId('embedded-docflow');
    expect(embedded.getAttribute('data-ref')).toBe(REF_TWO);
    expect(screen.queryByText('Первое')).toBeNull();
  });

  it('clears a visible panel synchronously on prompt activity', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([taskItem(REF_ONE, 'Задание А'), taskItem(REF_TWO, 'Задание Б')]) })],
    });
    const controller = createController(rows);
    const { rerender } = renderPanel(controller);
    expect(await screen.findByText('Задание А')).toBeTruthy();

    rerender(
      <SharedDocflowTasks
        getController={() => controller}
        sessionId={SESSION_ID}
        userId={USER_ID}
        activity={{ sessionId: SESSION_ID, kind: 'prompt' }}
      />,
    );
    expect(screen.queryByText('Задание А')).toBeNull();
    expect(screen.queryByText('1С:Документооборот')).toBeNull();
  });

  it('drops an in-flight history read that lands after a prompt invalidated it', async () => {
    let resolveRows;
    const controller = { listSharedDocuments: vi.fn(() => new Promise((resolve) => { resolveRows = resolve; })) };
    const rows = turnRows({
      assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([taskItem(REF_ONE, 'Задание А'), taskItem(REF_TWO, 'Задание Б')]) })],
    });
    const { rerender } = render(
      <SharedDocflowTasks
        getController={() => controller}
        sessionId={SESSION_ID}
        userId={USER_ID}
        activity={{ sessionId: SESSION_ID, kind: 'view' }}
      />,
    );
    // The debounced read is in flight; the prompt invalidates before it lands.
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 150); }); });
    rerender(
      <SharedDocflowTasks
        getController={() => controller}
        sessionId={SESSION_ID}
        userId={USER_ID}
        activity={{ sessionId: SESSION_ID, kind: 'prompt' }}
      />,
    );
    await act(async () => { resolveRows(rows); });
    await flush();
    expect(screen.queryByText('Задание А')).toBeNull();
    expect(screen.queryByText('1С:Документооборот')).toBeNull();
  });

  it('re-reads on view activity and keeps dismissal for the same turn', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([taskItem(REF_ONE, 'Задание А'), taskItem(REF_TWO, 'Задание Б')]) })],
    });
    const controller = createController(rows);
    const { rerender } = renderPanel(controller);
    expect(await screen.findByText('Задание А')).toBeTruthy();

    trustedClick(screen.getByRole('button', { name: 'Скрыть' }));
    await flush();
    expect(screen.queryByText('Задание А')).toBeNull();

    // A repeated settled view of the same turn must not resurrect the dismissed panel.
    rerender(
      <SharedDocflowTasks
        getController={() => controller}
        sessionId={SESSION_ID}
        userId={USER_ID}
        activity={{ sessionId: SESSION_ID, kind: 'view' }}
      />,
    );
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 150); }); });
    expect(screen.queryByText('Задание А')).toBeNull();
  });

  it('never resurrects detail reads when a newer search is empty or failed', async () => {
    const olderGet = toolRow({ name: 'hub_docflow_tasks_get', messageId: 'msg_a1', partId: 'p1', payload: getPayload(taskItem(REF_ONE, 'Старое'), 'aa00aa00'), nonce: 'aa00aa00' });
    for (const newerRow of [
      // Newer empty search: the turn's latest word is "nothing found".
      toolRow({ name: 'hub_docflow_tasks_search', messageId: 'msg_a2', partId: 'p2', payload: searchPayload([]) }),
      // Newer failed search: ok is false, so nothing in this turn may surface.
      toolRow({ name: 'hub_docflow_tasks_search', messageId: 'msg_a2', partId: 'p2', payload: { ...searchPayload([taskItem(REF_ONE, 'Старое')]), ok: false } }),
    ]) {
      const rows = turnRows({ assistantRows: [newerRow, olderGet] });
      const { unmount } = renderPanel(createController(rows));
      await flush();
      expect(screen.queryByText('1С:Документооборот')).toBeNull();
      expect(screen.queryByTestId('embedded-docflow')).toBeNull();
      unmount();
    }
  });

  it('never auto-opens when several distinct detail reads answer the turn', async () => {
    const rows = turnRows({
      assistantRows: [
        toolRow({ name: 'hub_docflow_tasks_get', messageId: 'msg_a2', partId: 'p2', payload: getPayload(taskItem(REF_TWO, 'Второе'), 'bb00bb00'), nonce: 'bb00bb00' }),
        toolRow({ name: 'hub_docflow_tasks_get', messageId: 'msg_a1', partId: 'p1', payload: getPayload(taskItem(REF_ONE, 'Первое'), 'aa00aa00'), nonce: 'aa00aa00' }),
      ],
    });
    renderPanel(createController(rows));
    await flush();
    expect(await screen.findByText('Первое')).toBeTruthy();
    expect(screen.getByText('Второе')).toBeTruthy();
    expect(screen.queryByTestId('embedded-docflow')).toBeNull();
  });

  it('removes the entire region on dismiss and keeps it gone after a duplicate refresh', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([taskItem(REF_ONE, 'Задание А')]) })],
    });
    const controller = createController(rows);
    const { rerender } = renderPanel(controller);
    expect(await screen.findByRole('region', { name: 'Задания 1С:Документооборота' })).toBeTruthy();

    trustedClick(screen.getByRole('button', { name: 'Скрыть' }));
    await flush();
    // Nothing of the surface remains: no padding, margin or border over the composer.
    expect(screen.queryByRole('region', { name: 'Задания 1С:Документооборота' })).toBeNull();
    expect(screen.queryByText('1С:Документооборот')).toBeNull();

    rerender(
      <SharedDocflowTasks
        getController={() => controller}
        sessionId={SESSION_ID}
        userId={USER_ID}
        activity={{ sessionId: SESSION_ID, kind: 'view' }}
        canAct
      />,
    );
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 150); }); });
    expect(screen.queryByRole('region', { name: 'Задания 1С:Документооборота' })).toBeNull();
  });

  it('offers read-only rows as Открыть without the act permission', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({
        name: 'hub_docflow_tasks_search',
        payload: searchPayload([taskItem(REF_ONE, 'Одинаковое'), taskItem(REF_TWO, 'Одинаковое')]),
      })],
    });
    renderPanel(createController(rows), { canAct: false });
    const buttons = await screen.findAllByRole('button', { name: 'Открыть' });
    expect(buttons.length).toBe(2);
    expect(screen.queryByRole('button', { name: 'Действия' })).toBeNull();
    trustedClick(buttons[1]);
    await flush();
    expect((await screen.findByTestId('embedded-docflow')).getAttribute('data-ref')).toBe(REF_TWO);
  });

  it('pages: contiguous keyed pages render in search order with no truncation warning', async () => {
    const rows = pagedRows({
      firstPage: pagedSearchPayload({
        items: [taskItem(REF_ONE, 'Задание 1'), taskItem(REF_TWO, 'Задание 2')],
        offset: 0, hasMore: true, nextOffset: 2, total: 3,
      }),
      lastPage: pagedSearchPayload({
        items: [taskItem(REF_THREE, 'Задание 3')],
        offset: 2, hasMore: false, nextOffset: null, total: 3,
      }),
    });
    renderPanel(createController(rows));
    expect(await screen.findByText('Задание 1')).toBeTruthy();
    expect(screen.getByText('Задание 2')).toBeTruthy();
    expect(screen.getByText('Задание 3')).toBeTruthy();
    // Rows render in search order 1, 2, 3.
    const titles = screen.getAllByText(/Задание \d/).map((node) => node.textContent);
    expect(titles).toEqual(['Задание 1', 'Задание 2', 'Задание 3']);
    // A complete chain is not truncated: no warning, but no auto-open either (3 rows).
    expect(screen.queryByText(/Показаны не все задания/)).toBeNull();
    expect(screen.queryByTestId('embedded-docflow')).toBeNull();

    const buttons = screen.getAllByRole('button', { name: 'Действия' });
    trustedClick(buttons[2]);
    await flush();
    expect((await screen.findByTestId('embedded-docflow')).getAttribute('data-ref')).toBe(REF_THREE);
  });

  it.each([
    ['a different search key', { key: KEY_B }],
    ['a different scope', { scope: 'completed' }],
    ['a discontinuity in the offset chain', { nextOffset: 99 }],
  ])('pages: %s excludes the older page and never auto-selects the lone remainder', async (_label, mutation) => {
    const rows = pagedRows({
      firstPage: pagedSearchPayload({
        items: [taskItem(REF_ONE, 'Задание 1'), taskItem(REF_TWO, 'Задание 2')],
        offset: 0, hasMore: true, nextOffset: 2, total: 3, ...mutation,
      }),
      lastPage: pagedSearchPayload({
        items: [taskItem(REF_THREE, 'Задание 3')],
        offset: 2, hasMore: false, nextOffset: null, total: 3,
      }),
    });
    renderPanel(createController(rows));
    expect(await screen.findByText('Задание 3')).toBeTruthy();
    // The unprovable continuation is never merged: page one rows stay out.
    expect(screen.queryByText('Задание 1')).toBeNull();
    expect(screen.queryByText('Задание 2')).toBeNull();
    // One remaining row of an incomplete chain: warning shown, nothing auto-selected.
    expect(screen.getByText(/Показаны не все задания/)).toBeTruthy();
    expect(screen.queryByTestId('embedded-docflow')).toBeNull();
  });

  it('pages: a repeated ref across pages resolves to the newest page version', async () => {
    const rows = pagedRows({
      firstPage: pagedSearchPayload({
        items: [taskItem(REF_ONE, 'Задание 1'), taskItem(REF_TWO, 'Старая версия')],
        offset: 0, hasMore: true, nextOffset: 2, total: 3,
      }),
      lastPage: pagedSearchPayload({
        items: [taskItem(REF_TWO, 'Новая версия')],
        offset: 2, hasMore: false, nextOffset: null, total: 3,
      }),
    });
    renderPanel(createController(rows));
    expect(await screen.findByText('Новая версия')).toBeTruthy();
    expect(screen.queryByText('Старая версия')).toBeNull();
    // Dedup leaves fewer unique rows than the server total: a row may have shifted
    // between page fetches, so the truncation warning correctly stays.
    expect(screen.getByText(/Показаны не все задания/)).toBeTruthy();
  });

  it('pages: a lone continuation page without its start is truncated and never auto-selected', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({
        name: 'hub_docflow_tasks_search',
        payload: pagedSearchPayload({
          items: [taskItem(REF_THREE, 'Задание 3')],
          offset: 2, hasMore: false, nextOffset: null, total: 3,
        }),
      })],
    });
    renderPanel(createController(rows));
    expect(await screen.findByText('Задание 3')).toBeTruthy();
    expect(screen.getByText(/Показаны не все задания/)).toBeTruthy();
    expect(screen.queryByTestId('embedded-docflow')).toBeNull();
  });

  it('closes everything when the browser account switches', async () => {
    const rows = turnRows({
      assistantRows: [toolRow({ name: 'hub_docflow_tasks_search', payload: searchPayload([taskItem(REF_ONE, 'Задание А'), taskItem(REF_TWO, 'Задание Б')]) })],
    });
    renderPanel(createController(rows));
    expect(await screen.findByText('Задание А')).toBeTruthy();

    act(() => { synchronizeBrowserAccount('999'); });
    await waitFor(() => expect(screen.queryByText('Задание А')).toBeNull());
  });
});

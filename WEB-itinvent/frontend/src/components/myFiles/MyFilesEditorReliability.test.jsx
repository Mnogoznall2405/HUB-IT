import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Network-recovery reliability layer regression tests (P0 program, stage 4).
// Behavior under test, proven necessary by the fault-injection matrix:
//  - the editor protocol reports connection loss via onInfo within ~0.1s, but the
//    integration never saw it (onInfo was unsubscribed);
//  - a bare reconnect must NEVER restore a success indication: sync is only proven
//    by a completed dirty->clean cycle of the client's own changes;
//  - dirty stuck while the editor claims connectivity is the zombie signature and
//    must end in an explicit recovery state, not silent loss;
//  - the refresh key cannot rotate faster than checkpoint boundaries; waiting past
//    one interval + margin is the production deadlock and must break into recovery.

const {
  mockGetEditorConfig,
  mockGetViewConfig,
  mockRequestCheckpoint,
  mockGetOfficePresence,
  mockListCollaborators,
} = vi.hoisted(() => ({
  mockGetEditorConfig: vi.fn(),
  mockGetViewConfig: vi.fn(),
  mockRequestCheckpoint: vi.fn(),
  mockGetOfficePresence: vi.fn(),
  mockListCollaborators: vi.fn(),
}));

vi.mock('../../api/myFilesOffice', () => ({
  myFilesOfficeAPI: {
    getEditorConfig: mockGetEditorConfig,
    getViewConfig: mockGetViewConfig,
    requestCheckpoint: mockRequestCheckpoint,
    getOfficePresence: mockGetOfficePresence,
    listCollaborators: mockListCollaborators,
  },
}));

import MyFilesEditorSurface from './MyFilesEditorSurface';

const baseConfig = () => ({
  documentType: 'cell',
  document: { key: 'k-file-1-v1', title: 'matrix.xlsx', permissions: { edit: true }, url: 'https://ds/source' },
  token: 'signed-edit',
  editorConfig: { mode: 'edit', user: { id: '77', name: 'Test' }, customization: {} },
});

const configPayload = (key = 'k-file-1-v1') => ({
  config: { ...baseConfig(), document: { ...baseConfig().document, key } },
  public_path: '/onlyoffice',
  role: 'edit',
  can_rename: false,
  can_manage_access: false,
  can_view_history: false,
  checkpoint_interval_sec: 120,
});

const mountEditor = async () => {
  const editorApi = {
    destroyEditor: vi.fn(),
    refreshFile: vi.fn(),
    requestClose: vi.fn(),
  };
  const DocEditor = vi.fn(() => editorApi);
  window.DocsAPI = { DocEditor };
  mockGetEditorConfig.mockResolvedValue(configPayload());
  mockRequestCheckpoint.mockResolvedValue({ result: 'no_changes' });
  render(<MyFilesEditorSurface fileId="f1" active />);
  await waitFor(() => expect(DocEditor).toHaveBeenCalledTimes(1));
  const [, options] = DocEditor.mock.calls[0];
  const events = options.events;
  await act(async () => {
    events.onAppReady?.();
    events.onDocumentReady?.();
  });
  return { events, editorApi };
};

describe('editor network-recovery reliability states', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete window.DocsAPI;
    vi.useRealTimers();
  });

  it('shows protocol-reported disconnect even when the browser stays online', async () => {
    const { events } = await mountEditor();
    await act(async () => {
      events.onInfo?.({ data: { mode: 'edit', connection: 'connected' } });
      events.onInfo?.({ data: { connection: 'disconnected' } });
    });
    expect(screen.getByTestId('my-files-office-save-state')).toHaveTextContent('Нет связи с редактором');
    expect(screen.getByTestId('my-files-office-recovery')).toHaveTextContent('Связь с сервером редактора потеряна');
  });

  it.each([
    ['disconnected', 'reconnecting'],
    ['reconnecting'],
  ])('never restores a success indication after %s without a fresh acknowledgement', async (...outage) => {
    const { events } = await mountEditor();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      // A change synced before the drop: the legacy chip would call this "submitted".
      events.onDocumentStateChange?.({ data: true });
      events.onDocumentStateChange?.({ data: false });
      outage.forEach(connection => events.onInfo?.({ data: { connection } }));
      events.onInfo?.({ data: { connection: 'connected' } });
    });
    const chip = screen.getByTestId('my-files-office-save-state');
    expect(chip).toHaveTextContent('Синхронизация не подтверждена');
    expect(chip).not.toHaveTextContent('Синхронизировано');
  });

  it('proves synchronization only through a completed dirty cycle of client changes', async () => {
    const { events } = await mountEditor();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      events.onDocumentStateChange?.({ data: true });
      events.onDocumentStateChange?.({ data: false });
      events.onInfo?.({ data: { connection: 'disconnected' } });
      events.onInfo?.({ data: { connection: 'connected' } });
    });
    expect(screen.getByTestId('my-files-office-save-state')).toHaveTextContent('Синхронизация не подтверждена');
    await act(async () => {
      events.onDocumentStateChange?.({ data: true });
      events.onDocumentStateChange?.({ data: false });
    });
    expect(screen.getByTestId('my-files-office-save-state')).not.toHaveTextContent('Синхронизация не подтверждена');
  });

  it('gives pending edits time to settle after a long outage without reusing the previous sync proof', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      events.onDocumentStateChange?.({ data: true });
      events.onInfo?.({ data: { connection: 'disconnected' } });
      await vi.advanceTimersByTimeAsync(60000);
      events.onInfo?.({ data: { connection: 'connected' } });
      await vi.advanceTimersByTimeAsync(2000);
    });
    const chip = screen.getByTestId('my-files-office-save-state');
    expect(chip).toHaveTextContent('Есть неотправленные правки');
    expect(screen.queryByTestId('my-files-office-input-shield')).not.toBeInTheDocument();
    await act(async () => { events.onDocumentStateChange?.({ data: false }); });
    expect(chip).toHaveTextContent('Синхронизация не подтверждена');
  });

  it('escalates dirty stuck while connected into an explicit recovery state', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      events.onDocumentStateChange?.({ data: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31000);
    });
    expect(screen.getByTestId('my-files-office-save-state')).toHaveTextContent('Требуется восстановление');
    expect(screen.getByTestId('my-files-office-recovery')).toHaveTextContent('не восстановилась автоматически');
    expect(screen.getByTestId('my-files-office-recovery')).toHaveTextContent('Скопируйте важное содержимое');
  });

  it('does not declare recovery while the editor honestly reports disconnect', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      events.onDocumentStateChange?.({ data: true });
      events.onInfo?.({ data: { connection: 'disconnected' } });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45000);
    });
    expect(screen.queryByText('Требуется восстановление')).not.toBeInTheDocument();
    expect(screen.getByTestId('my-files-office-save-state')).toHaveTextContent('Нет связи с редактором');
  });

  it('breaks the same-key refresh deadlock after the checkpoint deadline', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      events.onRequestRefreshFile?.();
    });
    const callsBefore = mockGetEditorConfig.mock.calls.length;
    // The deadline is checkpoint interval (120s) + margin (60s) = 180s. Detection happens
    // inside a retry, and the jittered backoff is capped at 30s per step - so the detecting
    // retry may land as late as 210s. Advancing 250s keeps the test deterministic;
    // a shorter window turns it into a coin flip on Math.random jitter.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250000);
    });
    expect(screen.getByTestId('my-files-office-recovery')).toHaveTextContent('не восстановилась автоматически');
    const callsAtRecovery = mockGetEditorConfig.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120000);
    });
    expect(mockGetEditorConfig.mock.calls.length).toBe(callsAtRecovery);
    expect(callsAtRecovery).toBeGreaterThan(callsBefore);
  });

  it('waits for a fresh acknowledgement after dispatching a refresh with a rotated key', async () => {
    const { events, editorApi } = await mountEditor();
    // The refresh-time config fetch returns a rotated key: refresh proceeds through refreshFile.
    mockGetEditorConfig.mockResolvedValue(configPayload('k-file-1-v2'));
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      events.onDocumentStateChange?.({ data: true });
      events.onDocumentStateChange?.({ data: false });
      events.onRequestRefreshFile?.();
    });
    await waitFor(() => expect(editorApi.refreshFile).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(screen.getByTestId('my-files-office-save-state')).toHaveTextContent('Синхронизация не подтверждена');
    await act(async () => {
      events.onDocumentStateChange?.({ data: true });
      events.onDocumentStateChange?.({ data: false });
    });
    expect(screen.getByTestId('my-files-office-save-state')).toHaveTextContent('Синхронизировано');
  });
});


describe('input shield (blocking input when sync is provably dead)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete window.DocsAPI;
    vi.useRealTimers();
  });

  it('keeps input free during the disconnect grace window, then blocks', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      events.onInfo?.({ data: { connection: 'disconnected' } });
    });
    expect(screen.queryByTestId('my-files-office-input-shield')).not.toBeInTheDocument();
    // 4.9s into the 5s grace: still no shield - brief blips must not punish the user.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4900);
    });
    expect(screen.queryByTestId('my-files-office-input-shield')).not.toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.getByTestId('my-files-office-input-shield')).toBeInTheDocument();
    expect(screen.getByTestId('my-files-office-shield-message')).toHaveTextContent('ввод заблокирован');
  });

  it('releases the shield immediately when the protocol reports reconnection', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      events.onInfo?.({ data: { connection: 'disconnected' } });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(screen.getByTestId('my-files-office-input-shield')).toBeInTheDocument();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'reconnecting' } });
    });
    // reconnecting is still the outage: shield stays (it is cumulative, not re-armed)
    expect(screen.getByTestId('my-files-office-input-shield')).toBeInTheDocument();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
    });
    expect(screen.queryByTestId('my-files-office-input-shield')).not.toBeInTheDocument();
    // the sync honesty gate is separate: unverified may remain, but input is free
  });

  it('engages the shield immediately in terminal recovery, no grace', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      // zombie signature: dirty stuck while connected, past the dead threshold
      events.onDocumentStateChange?.({ data: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31000);
    });
    expect(screen.getByTestId('my-files-office-recovery')).toHaveTextContent('не восстановилась автоматически');
    expect(screen.getByTestId('my-files-office-input-shield')).toBeInTheDocument();
    expect(screen.getByTestId('my-files-office-shield-message')).toHaveTextContent('Синхронизация потеряна окончательно');
  });

  it('never engages during healthy operation with continuous dirty cycles', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
    });
    // sustained healthy typing: dirty cycles completing within ~1s for 3 minutes
    for (let i = 0; i < 90; i += 1) {
      await act(async () => {
        events.onDocumentStateChange?.({ data: true });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await act(async () => {
        events.onDocumentStateChange?.({ data: false });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
    }
    expect(screen.queryByTestId('my-files-office-input-shield')).not.toBeInTheDocument();
    expect(screen.queryByTestId('my-files-office-recovery')).not.toBeInTheDocument();
  });

  it('does not engage for the unverified state alone - warning, not a block', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      events.onDocumentStateChange?.({ data: true });
      events.onDocumentStateChange?.({ data: false });
      events.onInfo?.({ data: { connection: 'disconnected' } });
      events.onInfo?.({ data: { connection: 'connected' } });
    });
    // reconnect inside grace: connection restored before the shield ever engages,
    // but sync is unproven - the warning state must NOT block input.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(screen.queryByTestId('my-files-office-input-shield')).not.toBeInTheDocument();
    expect(screen.getByTestId('my-files-office-save-state')).toHaveTextContent('Синхронизация не подтверждена');
  });

  it('shield reopen passes through the explicit loss confirmation when dirty', async () => {
    const { events } = await mountEditor();
    vi.useFakeTimers();
    await act(async () => {
      events.onInfo?.({ data: { connection: 'connected' } });
      // user typed something: the session owes them those changes
      events.onDocumentStateChange?.({ data: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31000);
    });
    // terminal recovery, shield up
    expect(screen.getByTestId('my-files-office-input-shield')).toBeInTheDocument();
    await act(async () => {
      screen.getByTestId('my-files-office-shield-reopen').click();
    });
    // the reopen must NOT happen silently: the user faces an explicit decision
    expect(screen.getByText('Переоткрыть документ?')).toBeInTheDocument();
    expect(screen.getByText(/Неотправленные изменения будут потеряны/)).toBeInTheDocument();
    // and can back out without losing the editor
    await act(async () => {
      screen.getByText('Продолжить работу').click();
    });
    // behavioral contract of backing out: the editor instance is not restarted and
    // the protection stays exactly as it was. (Node-unmount timing of the MUI exit
    // transition is jsdom-inconsistent and not what this test is about.)
    expect(screen.getByTestId('my-files-office-input-shield')).toBeInTheDocument();
    expect(screen.getByTestId('my-files-office-editor')).toBeInTheDocument();
  });
});

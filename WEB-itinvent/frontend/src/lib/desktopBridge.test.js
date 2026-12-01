import { afterEach, describe, expect, it, vi } from 'vitest';

const installTransport = () => {
  const listeners = new Set();
  const transport = {
    addEventListener: vi.fn((type, listener) => {
      if (type === 'message') listeners.add(listener);
    }),
    postMessage: vi.fn(),
    emit(data) {
      listeners.forEach((listener) => listener({ data }));
    },
  };

  Object.defineProperty(window, 'chrome', {
    configurable: true,
    value: { webview: transport },
  });
  return transport;
};

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  delete window.chrome;
  document.documentElement.removeAttribute('data-desktop-shell');
});

describe('desktopBridge', () => {
  it.each(['accepted', 'rejected', 'timeout'])('settles notification confirmation: %s', async (mode) => {
    vi.useFakeTimers();
    const transport = installTransport();
    const { initializeDesktopBridge, showDesktopNotification } = await import('./desktopBridge');
    const initialized = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialized;
    const onResult = vi.fn();
    showDesktopNotification({ id: 'chat:ack', title: 'Title', body: 'Body', route: '/chat', onResult });
    expect(onResult).not.toHaveBeenCalled();
    transport.emit({ type: 'notification.result', version: 1, id: 'chat:wrong', accepted: true });
    expect(onResult).not.toHaveBeenCalled();
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(10000);
    else transport.emit({ type: 'notification.result', version: 1, id: 'chat:ack', accepted: mode === 'accepted' });
    expect(onResult).toHaveBeenCalledExactlyOnceWith(mode === 'accepted');
    transport.emit({ type: 'notification.result', version: 1, id: 'chat:ack', accepted: true });
    expect(onResult).toHaveBeenCalledTimes(1);
  });

  it('asks the second window for the editor of a file and accepts only the editor route', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, requestDesktopEditorWindow } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;

    await expect(requestDesktopEditorWindow('/my-files/edit/abc')).resolves.toEqual({ status: 'unavailable' });

    transport.emit({ type: 'desktop.capabilities', version: 1, capabilities: ['workspace-window'] });
    await expect(requestDesktopEditorWindow('/my-files?x=1')).resolves.toEqual({ status: 'unavailable' });
    await expect(requestDesktopEditorWindow('/my-files/edit/abc?x=1')).resolves.toEqual({ status: 'unavailable' });

    const pending = requestDesktopEditorWindow('/my-files/edit/abc');
    const sent = transport.postMessage.mock.calls.map(([message]) => message).find((message) => message.type === 'workspace.window.open');
    expect(sent).toMatchObject({ version: 1, route: '/my-files/edit/abc' });
    transport.emit({ type: 'workspace.window.result', version: 1, requestId: 'other', status: 'opened' });
    transport.emit({ type: 'workspace.window.result', version: 1, requestId: sent.requestId, status: 'opened' });
    await expect(pending).resolves.toEqual({ status: 'opened' });
  });

  it('syncs workspace chrome only with the capability and routes native commands', async () => {
    const transport = installTransport();
    const {
      DESKTOP_WORKSPACE_CHROME_COMMAND_EVENT,
      initializeDesktopBridge,
      syncDesktopWorkspaceChrome,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;

    const snapshot = {
      documents: [
        { id: 'doc-1', title: 'Отчёт.xlsx', dirty: true },
        { id: 'doc-2', title: '', dirty: false },
      ],
      activeId: 'doc-1',
      history: true,
    };
    expect(syncDesktopWorkspaceChrome(snapshot)).toBe(false);

    transport.emit({ type: 'desktop.capabilities', version: 1, capabilities: ['workspace-window', 'workspace-chrome'] });
    expect(syncDesktopWorkspaceChrome(snapshot)).toBe(true);
    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'workspace.chrome',
      version: 1,
      documents: snapshot.documents,
      activeId: 'doc-1',
      history: true,
    });

    const status = {
      save: 'submitted', phase: 'ready', offline: false, busy: false, savedAt: 1762444800000,
      othersCount: 2, others: ['Мария', 'Иван'], docType: 'cell', message: '', warning: '',
    };
    expect(syncDesktopWorkspaceChrome({ ...snapshot, status })).toBe(true);
    expect(transport.postMessage.mock.calls.at(-1)[0].status).toBeUndefined();
    transport.emit({ type: 'desktop.capabilities', version: 1, capabilities: [
      'command-palette', 'desktop-actions', 'equipment-qr-print', 'file-actions-v2', 'file-actions-v3',
      'file-actions-v4', 'mail-compose-window', 'microphone-diagnostics', 'print-document',
      'notification-clear-group', 'print', 'quick-routes', 'shell-status', 'vnc-preflight',
      'workspace-window', 'workspace-chrome', 'workspace-chrome-status',
    ] });
    expect(syncDesktopWorkspaceChrome({ ...snapshot, status })).toBe(true);
    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'workspace.chrome',
      version: 1,
      documents: snapshot.documents,
      activeId: 'doc-1',
      history: true,
      status,
    });
    expect(syncDesktopWorkspaceChrome({ ...snapshot, status: { ...status, save: 'lost' } })).toBe(false);
    expect(syncDesktopWorkspaceChrome({ ...snapshot, status: { ...status, extra: true } })).toBe(false);

    // Невалидные снимки не уходят: activeId вне списка, лишние поля, слишком длинный id.
    expect(syncDesktopWorkspaceChrome({ ...snapshot, activeId: 'other' })).toBe(false);
    expect(syncDesktopWorkspaceChrome({ ...snapshot, documents: [{ id: 'a b', title: 't', dirty: false }] })).toBe(false);

    const commands = [];
    const listener = (event) => commands.push(event.detail);
    window.addEventListener(DESKTOP_WORKSPACE_CHROME_COMMAND_EVENT, listener);
    transport.emit({ type: 'workspace.chrome.command', version: 1, command: 'activate', id: 'doc-2' });
    transport.emit({ type: 'workspace.chrome.command', version: 1, command: 'close', id: 'doc-2' });
    transport.emit({ type: 'workspace.chrome.command', version: 1, command: 'history' });
    // Мусорные команды отбрасываются валидатором.
    transport.emit({ type: 'workspace.chrome.command', version: 1, command: 'wipe', id: 'doc-2' });
    transport.emit({ type: 'workspace.chrome.command', version: 1, command: 'close' });
    transport.emit({ type: 'workspace.chrome.command', version: 1, command: 'history', id: 'doc-2' });
    expect(commands).toEqual([
      { command: 'activate', id: 'doc-2' },
      { command: 'close', id: 'doc-2' },
      { command: 'history', id: '' },
    ]);
    window.removeEventListener(DESKTOP_WORKSPACE_CHROME_COMMAND_EVENT, listener);
  });

  it('stays disabled in a regular browser', async () => {
    const { initializeDesktopBridge, isDesktopBridgeReady } = await import('./desktopBridge');

    await expect(initializeDesktopBridge()).resolves.toBe(false);
    expect(isDesktopBridgeReady()).toBe(false);
  });

  it('completes the versioned WebView2 handshake', async () => {
    const transport = installTransport();
    const {
      DESKTOP_BRIDGE_PROTOCOL_VERSION,
      getDesktopWindowsUsername,
      initializeDesktopBridge,
      isDesktopBridgeReady,
    } = await import('./desktopBridge');

    const initialization = initializeDesktopBridge();
    expect(transport.postMessage).toHaveBeenCalledWith({
      type: 'desktop.ready',
      version: DESKTOP_BRIDGE_PROTOCOL_VERSION,
    });

    transport.emit({
      type: 'desktop.hostReady',
      version: DESKTOP_BRIDGE_PROTOCOL_VERSION,
      capabilities: { notifications: true },
      windowsUsername: 'ivanov',
    });

    await expect(initialization).resolves.toBe(true);
    expect(isDesktopBridgeReady()).toBe(true);
    expect(getDesktopWindowsUsername()).toBe('ivanov');
    expect(document.documentElement.dataset.desktopShell).toBe('true');

    const { isNativeShellRuntime } = await import('./platform');
    expect(isNativeShellRuntime()).toBe(true);
  });

  it('publishes shell status only after the separate capability arrives', async () => {
    const transport = installTransport();
    const {
      initializeDesktopBridge,
      isDesktopCapabilityAvailable,
      syncDesktopShellStatus,
    } = await import('./desktopBridge');
    const status = {
      authenticated: true,
      online: true,
      unread_total: 7,
      chat_unread: 4,
      mail_unread: 2,
      tasks_attention: 1,
    };

    const initialization = initializeDesktopBridge();
    expect(syncDesktopShellStatus(status)).toBe(false);
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    expect(isDesktopCapabilityAvailable('shell-status')).toBe(false);
    expect(transport.postMessage).toHaveBeenCalledTimes(1);

    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['shell-status'],
    });

    expect(isDesktopCapabilityAvailable('shell-status')).toBe(true);
    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'shell.status',
      version: 1,
      ...status,
    });
  });

  it('sends only the semantic print command after print capability arrives', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, requestDesktopPrintCurrent } = await import('./desktopBridge');

    expect(requestDesktopPrintCurrent()).toBe(false);
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;
    expect(requestDesktopPrintCurrent()).toBe(false);

    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['print'],
    });

    expect(requestDesktopPrintCurrent()).toBe(true);
    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'document.printCurrent',
      version: 1,
    });
  });

  it('requests strict quick QR printing and resolves the matching native result', async () => {
    const transport = installTransport();
    const {
      initializeDesktopBridge,
      requestDesktopEquipmentQrPrint,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;
    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['equipment-qr-print'],
    });

    const request = requestDesktopEquipmentQrPrint('quick');
    const message = transport.postMessage.mock.calls
      .map(([value]) => value)
      .find((value) => value.type === 'equipmentQr.print');
    expect(message).toMatchObject({ version: 1, mode: 'quick' });
    expect(Object.keys(message).sort()).toEqual(['mode', 'requestId', 'type', 'version']);

    transport.emit({
      type: 'equipmentQr.printResult',
      version: 1,
      requestId: message.requestId,
      status: 'succeeded',
    });
    await expect(request).resolves.toEqual({ accepted: true, status: 'succeeded' });
  });

  it('rejects unsupported QR print modes and malformed native results', async () => {
    const transport = installTransport();
    const {
      initializeDesktopBridge,
      requestDesktopEquipmentQrPrint,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;
    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['equipment-qr-print'],
    });

    await expect(requestDesktopEquipmentQrPrint('silent'))
      .resolves.toEqual({ accepted: false, status: 'unavailable' });

    const request = requestDesktopEquipmentQrPrint('dialog');
    const message = transport.postMessage.mock.calls
      .map(([value]) => value)
      .find((value) => value.type === 'equipmentQr.print');
    transport.emit({
      type: 'equipmentQr.printResult',
      version: 1,
      requestId: message.requestId,
      status: 'succeeded',
      printer: 'unsafe',
    });
    expect(transport.postMessage).toHaveBeenCalledWith(message);
    transport.emit({
      type: 'equipmentQr.printResult',
      version: 1,
      requestId: message.requestId,
      status: 'dialog-opened',
    });
    await expect(request).resolves.toEqual({ accepted: true, status: 'dialog-opened' });
  });

  it('sends a strict document print request and resolves the host result', async () => {
    const transport = installTransport();
    const {
      initializeDesktopBridge,
      requestDesktopPrintDocument,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    // Without the capability the request never reaches the host.
    await expect(requestDesktopPrintDocument({ kind: 'pdf', url: 'blob:https://h/x' }))
      .resolves.toEqual({ accepted: false, status: 'unavailable' });

    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['print-document'],
    });

    // Only blob: object URLs are accepted for PDF printing.
    await expect(requestDesktopPrintDocument({ kind: 'pdf', url: 'https://evil/x.pdf' }))
      .resolves.toEqual({ accepted: false, status: 'invalid-source' });

    const request = requestDesktopPrintDocument({
      kind: 'pdf',
      url: 'blob:https://hub.local/doc-1',
      title: 'Отчёт',
    });
    const message = transport.postMessage.mock.calls
      .map(([value]) => value)
      .find((value) => value.type === 'document.print');
    expect(message).toMatchObject({
      version: 1,
      kind: 'pdf',
      url: 'blob:https://hub.local/doc-1',
      title: 'Отчёт',
    });
    expect(Object.keys(message).sort()).toEqual(['kind', 'requestId', 'title', 'type', 'url', 'version']);

    // A malformed result must not resolve the request.
    transport.emit({
      type: 'document.printResult',
      version: 1,
      requestId: message.requestId,
      status: 'printed-everything',
    });
    transport.emit({
      type: 'document.printResult',
      version: 1,
      requestId: message.requestId,
      status: 'dialog-opened',
    });
    await expect(request).resolves.toEqual({ accepted: true, status: 'dialog-opened' });
  });

  it('dispatches palette requests and sends only closed Desktop action commands', async () => {
    const transport = installTransport();
    const openPalette = vi.fn();
    window.addEventListener('itinvent:desktop-open-command-palette', openPalette);
    const {
      initializeDesktopBridge,
      requestDesktopCheckForUpdates,
      requestDesktopOpenCurrentInBrowser,
      requestDesktopOpenDiagnostics,
      requestDesktopOpenDownloads,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;
    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['command-palette', 'desktop-actions'],
    });
    transport.emit({ type: 'command.openPalette', version: 1 });

    expect(openPalette).toHaveBeenCalledTimes(1);
    expect(requestDesktopOpenDownloads()).toBe(true);
    expect(requestDesktopOpenDiagnostics()).toBe(true);
    expect(requestDesktopCheckForUpdates()).toBe(true);
    expect(requestDesktopOpenCurrentInBrowser()).toBe(true);
    expect(transport.postMessage.mock.calls.slice(-4).map(([message]) => message.type)).toEqual([
      'desktop.openDownloads',
      'desktop.openDiagnostics',
      'desktop.checkForUpdates',
      'desktop.openCurrentInBrowser',
    ]);

    window.removeEventListener('itinvent:desktop-open-command-palette', openPalette);
  });

  it('checks only VNC handler availability without sending an address or credentials', async () => {
    const transport = installTransport();
    const {
      initializeDesktopBridge,
      requestDesktopVncPreflight,
    } = await import('./desktopBridge');

    await expect(requestDesktopVncPreflight()).resolves.toEqual({
      available: false,
      status: 'unavailable',
    });
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;
    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['vnc-preflight'],
    });

    const preflight = requestDesktopVncPreflight();
    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'remote.vncPreflight',
      version: 1,
    });
    transport.emit({
      type: 'remote.vncPreflightResult',
      version: 1,
      status: 'available',
    });
    await expect(preflight).resolves.toEqual({ available: true, status: 'available' });
  });

  it('rejects expanded VNC preflight results', async () => {
    vi.useFakeTimers();
    const transport = installTransport();
    const { initializeDesktopBridge, requestDesktopVncPreflight } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;
    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['vnc-preflight'],
    });

    const preflight = requestDesktopVncPreflight();
    transport.emit({
      type: 'remote.vncPreflightResult',
      version: 1,
      status: 'available',
      uri: 'vnc://host?token=secret',
    });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(preflight).resolves.toEqual({ available: false, status: 'unavailable' });
  });

  it('rejects malformed shell capabilities and status values', async () => {
    const transport = installTransport();
    const {
      initializeDesktopBridge,
      isDesktopCapabilityAvailable,
      syncDesktopShellStatus,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['shell-status'],
      command: 'open',
    });
    expect(isDesktopCapabilityAvailable('shell-status')).toBe(false);
    expect(syncDesktopShellStatus({
      authenticated: true,
      online: true,
      unread_total: -1,
      chat_unread: 0,
      mail_unread: 0,
      tasks_attention: 0,
    })).toBe(false);
    expect(transport.postMessage).toHaveBeenCalledTimes(1);
  });

  it('publishes only strict quick routes after capability negotiation', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, syncDesktopQuickRoutes } = await import('./desktopBridge');
    const routes = [
      { id: 'tasks', label: 'Задачи', route: '/tasks', badge: 3 },
      { id: 'mail', label: 'Почта', route: '/mail', badge: 2 },
    ];
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    expect(syncDesktopQuickRoutes(routes)).toBe(false);
    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['quick-routes', 'shell-status'],
    });

    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'shell.quickRoutes',
      version: 1,
      routes,
    });
    expect(syncDesktopQuickRoutes(routes)).toBe(true);
  });

  it('rejects duplicate, unsafe, or oversized quick routes', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, syncDesktopQuickRoutes } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;
    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['quick-routes'],
    });

    expect(syncDesktopQuickRoutes([
      { id: 'tasks', label: 'Задачи', route: '/tasks', badge: 1 },
      { id: 'tasks', label: 'Подмена', route: '/mail', badge: 0 },
    ])).toBe(false);
    expect(syncDesktopQuickRoutes([
      { id: 'bad route', label: 'Bad', route: 'https://evil.example', badge: -1 },
    ])).toBe(false);
    expect(syncDesktopQuickRoutes(Array.from({ length: 13 }, (_, index) => ({
      id: `route-${index}`,
      label: `Route ${index}`,
      route: `/route-${index}`,
      badge: 0,
    })))).toBe(false);
    expect(transport.postMessage).toHaveBeenCalledTimes(1);
  });

  it('syncs only supported themes after the desktop handshake', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, syncDesktopTheme } = await import('./desktopBridge');

    expect(syncDesktopTheme('dark')).toBe(false);
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    expect(syncDesktopTheme('dark')).toBe(true);
    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'appearance.theme',
      version: 1,
      mode: 'dark',
    });
    expect(syncDesktopTheme('system')).toBe(false);
  });

  it('tracks strict host window foreground state messages', async () => {
    const transport = installTransport();
    const {
      DESKTOP_WINDOW_STATE_CHANGED_EVENT,
      getDesktopWindowForeground,
      initializeDesktopBridge,
    } = await import('./desktopBridge');
    const stateChanged = vi.fn();
    window.addEventListener(DESKTOP_WINDOW_STATE_CHANGED_EVENT, stateChanged);

    expect(getDesktopWindowForeground()).toBeNull();
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    transport.emit({ type: 'desktop.windowState', version: 1, foreground: false });
    expect(getDesktopWindowForeground()).toBe(false);
    expect(stateChanged).toHaveBeenCalledWith(expect.objectContaining({
      detail: { foreground: false },
    }));

    transport.emit({ type: 'desktop.windowState', version: 1, foreground: true, command: 'open' });
    expect(getDesktopWindowForeground()).toBe(false);
    expect(stateChanged).toHaveBeenCalledTimes(1);
    window.removeEventListener(DESKTOP_WINDOW_STATE_CHANGED_EVENT, stateChanged);
  });

  it('posts a strictly shaped native notification only when the capability is available', async () => {
    const transport = installTransport();
    const {
      initializeDesktopBridge,
      isDesktopNotificationAvailable,
      showDesktopNotification,
    } = await import('./desktopBridge');

    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    expect(isDesktopNotificationAvailable()).toBe(true);
    expect(showDesktopNotification({
      id: 'chat:msg:42',
      title: 'Иван',
      body: 'Новое сообщение',
      route: '/chat?conversation=7&message=42',
    })).toBe(true);
    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'notification.show',
      version: 1,
      id: 'chat:msg:42',
      title: 'Иван',
      body: 'Новое сообщение',
      route: '/chat?conversation=7&message=42',
    });
  });

  it('requests that the desktop host open the next downloaded document', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, requestDesktopOpenDownloadedFile } = await import('./desktopBridge');

    await expect(requestDesktopOpenDownloadedFile()).resolves.toEqual({
      accepted: false,
      status: 'unavailable',
    });
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    const request = requestDesktopOpenDownloadedFile();
    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'file.openDownloaded',
      version: 1,
    });
    transport.emit({
      type: 'file.openDownloadedResult',
      version: 1,
      status: 'accepted',
    });
    await expect(request).resolves.toEqual({ accepted: true, status: 'accepted' });
  });

  it('prepares strict native print, copy and save-as download actions', async () => {
    const transport = installTransport();
    const {
      initializeDesktopBridge,
      requestDesktopDownloadedFileAction,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;
    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['file-actions-v2'],
    });

    for (const action of ['print', 'copy', 'saveAs']) {
      const request = requestDesktopDownloadedFileAction(action);
      expect(transport.postMessage).toHaveBeenLastCalledWith({
        type: 'file.prepareDownload',
        version: 1,
        action,
      });
      transport.emit({
        type: 'file.prepareDownloadResult',
        version: 1,
        action,
        status: 'accepted',
      });
      await expect(request).resolves.toEqual({ accepted: true, status: 'accepted' });
    }

    await expect(requestDesktopDownloadedFileAction('execute')).resolves.toEqual({
      accepted: false,
      status: 'unsupported',
    });
  });

  it('returns a controlled busy result and allows only one pending open intent', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, requestDesktopOpenDownloadedFile } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    const firstRequest = requestDesktopOpenDownloadedFile();
    await expect(requestDesktopOpenDownloadedFile()).resolves.toEqual({
      accepted: false,
      status: 'busy',
    });
    expect(transport.postMessage).toHaveBeenCalledTimes(2);

    transport.emit({
      type: 'file.openDownloadedResult',
      version: 1,
      status: 'busy',
    });
    await expect(firstRequest).resolves.toEqual({ accepted: false, status: 'busy' });
  });

  it('keeps compatibility with a legacy host that does not acknowledge the open intent', async () => {
    vi.useFakeTimers();
    const transport = installTransport();
    const { initializeDesktopBridge, requestDesktopOpenDownloadedFile } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    const request = requestDesktopOpenDownloadedFile();
    await vi.advanceTimersByTimeAsync(600);
    await expect(request).resolves.toEqual({ accepted: true, status: 'legacy' });
  });

  it('rejects unsafe native notification input', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, showDesktopNotification } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    expect(showDesktopNotification({
      id: 'chat:msg:42',
      title: 'Иван',
      body: 'Новое сообщение',
      route: 'https://evil.example/chat',
    })).toBe(false);
    expect(transport.postMessage).toHaveBeenCalledTimes(1);
  });

  it('queues a trusted desktop navigation until React subscribes', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, subscribeDesktopNavigation } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;

    transport.emit({
      type: 'navigation.open',
      version: 1,
      route: '/chat?conversation=7&message=42',
    });

    const listener = vi.fn();
    const unsubscribe = subscribeDesktopNavigation(listener);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith('/chat?conversation=7&message=42');

    transport.emit({ type: 'navigation.open', version: 1, route: '/tasks?task=9' });
    expect(listener).toHaveBeenLastCalledWith('/tasks?task=9');

    unsubscribe();
    transport.emit({ type: 'navigation.open', version: 1, route: '/dashboard' });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('rejects unsafe or malformed desktop navigation messages', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, subscribeDesktopNavigation } = await import('./desktopBridge');
    const listener = vi.fn();
    subscribeDesktopNavigation(listener);
    const initialization = initializeDesktopBridge();

    transport.emit({ type: 'navigation.open', version: 1, route: '/chat' });
    transport.emit({
      type: 'desktop.hostReady',
      version: 1,
      capabilities: { notifications: true },
    });
    await initialization;
    transport.emit({ type: 'navigation.open', version: 2, route: '/chat' });
    transport.emit({ type: 'navigation.open', version: 1, route: 'https://evil.example/chat' });
    transport.emit({ type: 'navigation.open', version: 1, route: '/chat', command: 'open' });

    expect(listener).not.toHaveBeenCalled();
  });

  it('rejects mismatched versions and unknown fields', async () => {
    vi.useFakeTimers();
    const transport = installTransport();
    const { initializeDesktopBridge, isDesktopBridgeReady } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge({ timeoutMs: 25 });

    transport.emit({ type: 'desktop.hostReady', version: 2, capabilities: { notifications: true } });
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true }, command: 'open' });
    await vi.advanceTimersByTimeAsync(25);

    await expect(initialization).resolves.toBe(false);
    expect(isDesktopBridgeReady()).toBe(false);
  });

  it('initializes only once per app load', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge } = await import('./desktopBridge');

    const first = initializeDesktopBridge();
    const second = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(transport.postMessage).toHaveBeenCalledTimes(1);
    expect(transport.addEventListener).toHaveBeenCalledTimes(1);
  });

  it('keeps the last lifecycle event until a subscriber is ready', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-19T10:00:00Z'));
    const transport = installTransport();
    const { initializeDesktopBridge, subscribeDesktopLifecycle } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;

    transport.emit({
      type: 'desktop.system.resume',
      version: 1,
      generation: 12,
      occurredUtc: '2026-08-19T10:00:00Z',
    });
    transport.emit({
      type: 'desktop.network.changed',
      version: 1,
      generation: 13,
      available: true,
      occurredUtc: '2026-08-19T10:00:02Z',
    });

    const listener = vi.fn();
    const unsubscribe = subscribeDesktopLifecycle(listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({
      type: 'desktop.network.changed',
      generation: 13,
      occurredUtc: '2026-08-19T10:00:02Z',
      available: true,
      isRecoveryAttempt: true,
    });

    const lateSubscriber = vi.fn();
    subscribeDesktopLifecycle(lateSubscriber);
    expect(lateSubscriber).not.toHaveBeenCalled();

    transport.emit({
      type: 'desktop.system.resume',
      version: 1,
      generation: 14,
      occurredUtc: '2026-08-19T10:00:04Z',
    });
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    transport.emit({
      type: 'desktop.system.resume',
      version: 1,
      generation: 15,
      occurredUtc: '2026-08-19T10:00:05Z',
    });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('rejects oversized or extra-field lifecycle payloads', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, subscribeDesktopLifecycle } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;
    const listener = vi.fn();
    subscribeDesktopLifecycle(listener);

    transport.emit({
      type: 'desktop.system.resume',
      version: 1,
      generation: 12,
      occurredUtc: '2026-08-19T10:00:00Z',
      ip: '10.0.0.1',
    });
    transport.emit({
      type: 'desktop.network.changed',
      version: 1,
      generation: 13,
      available: true,
      occurredUtc: '2026-08-19T10:00:02Z',
      ssid: 'office',
    });

    expect(listener).not.toHaveBeenCalled();
  });

  it('drops a pending lifecycle event after the freshness TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-19T10:00:00Z'));
    const transport = installTransport();
    const { initializeDesktopBridge, subscribeDesktopLifecycle } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;

    transport.emit({
      type: 'desktop.system.resume',
      version: 1,
      generation: 12,
      occurredUtc: '2026-08-19T10:00:00Z',
    });

    vi.setSystemTime(new Date('2026-08-19T10:03:00Z'));
    const listener = vi.fn();
    subscribeDesktopLifecycle(listener);
    expect(listener).not.toHaveBeenCalled();
  });

  it('notifies a late bridge-ready waiter exactly once', async () => {
    const transport = installTransport();
    const { initializeDesktopBridge, subscribeDesktopBridgeReady } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    const waiter = vi.fn();
    const unsubscribe = subscribeDesktopBridgeReady(waiter);
    expect(waiter).not.toHaveBeenCalled();

    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;
    expect(waiter).toHaveBeenCalledTimes(1);

    unsubscribe();
    const alreadyReady = vi.fn();
    subscribeDesktopBridgeReady(alreadyReady);
    expect(alreadyReady).toHaveBeenCalledTimes(1);
  });

  it('opens only a strict compose route and resolves the native window status', async () => {
    const transport = installTransport();
    const {
      initializeDesktopBridge,
      requestDesktopMailComposeWindow,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;
    transport.emit({
      type: 'desktop.capabilities',
      version: 1,
      capabilities: ['mail-compose-window'],
    });

    await expect(requestDesktopMailComposeWindow('/mail/compose?draft_id=draft-1#unsafe'))
      .resolves.toEqual({ status: 'failed' });
    await expect(requestDesktopMailComposeWindow('/mail/compose?draft_id=one&draft_id=two'))
      .resolves.toEqual({ status: 'failed' });

    const pending = requestDesktopMailComposeWindow('/mail/compose?draft_id=draft-1&mailbox_id=mb-1');
    const openMessage = transport.postMessage.mock.calls
      .map(([message]) => message)
      .find((message) => message.type === 'mail.composeWindow.open');
    expect(openMessage).toMatchObject({
      version: 1,
      route: '/mail/compose?draft_id=draft-1&mailbox_id=mb-1',
    });
    transport.emit({
      type: 'mail.composeWindow.result',
      version: 1,
      requestId: openMessage.requestId,
      status: 'opened',
    });
    await expect(pending).resolves.toEqual({ status: 'opened' });
  });

  it('completes the native close handshake and dispatches compose completion', async () => {
    const transport = installTransport();
    const {
      DESKTOP_MAIL_COMPOSE_COMPLETED_EVENT,
      completeDesktopMailComposeClose,
      initializeDesktopBridge,
      subscribeDesktopMailComposeCloseRequested,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;

    const closeListener = vi.fn();
    const completedListener = vi.fn();
    const unsubscribe = subscribeDesktopMailComposeCloseRequested(closeListener);
    window.addEventListener(DESKTOP_MAIL_COMPOSE_COMPLETED_EVENT, completedListener);

    transport.emit({
      type: 'mail.composeWindow.closeRequested',
      version: 1,
      requestId: 'close-1',
    });
    expect(closeListener).toHaveBeenCalledWith('close-1');
    expect(completeDesktopMailComposeClose('close-1', { saved: true })).toBe(true);
    expect(transport.postMessage).toHaveBeenLastCalledWith({
      type: 'mail.composeWindow.closeResult',
      version: 1,
      requestId: 'close-1',
      status: 'saved',
    });
    expect(completeDesktopMailComposeClose('bad request', { saved: true })).toBe(false);

    transport.emit({ type: 'mail.composeWindow.completed', version: 1 });
    expect(completedListener).toHaveBeenCalledTimes(1);

    unsubscribe();
    window.removeEventListener(DESKTOP_MAIL_COMPOSE_COMPLETED_EVENT, completedListener);
  });

  it.each(['file.shared', 'file.dropped'])('collects %s payloads into pending desktop files', async (type) => {
    const transport = installTransport();
    const {
      consumeDesktopSharedFiles,
      DESKTOP_SHARED_FILES_EVENT,
      initializeDesktopBridge,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response(new Blob(['hello']))));
    const listener = vi.fn();
    window.addEventListener(DESKTOP_SHARED_FILES_EVENT, listener);

    transport.emit({
      type,
      version: 1,
      files: [
        { name: 'a.txt', size: 5, url: `${window.location.origin}/__desktop_share__/tok1`, relativePath: null },
        { name: 'b.txt', size: 5, url: `${window.location.origin}/__desktop_share__/tok2`, relativePath: 'Docs/b.txt' },
      ],
    });

    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(fetchSpy).toHaveBeenCalledWith(
      `${window.location.origin}/__desktop_share__/tok1`,
      expect.objectContaining({ credentials: 'same-origin' }),
    );
    const files = consumeDesktopSharedFiles();
    expect(files).toHaveLength(2);
    expect(files[0].name).toBe('a.txt');
    expect(files[1].webkitRelativePath).toBe('Docs/b.txt');
    expect(consumeDesktopSharedFiles()).toHaveLength(0);
    window.removeEventListener(DESKTOP_SHARED_FILES_EVENT, listener);
    fetchSpy.mockRestore();
  });

  it('ignores shared file messages with foreign origins and failed fetches', async () => {
    const transport = installTransport();
    const {
      consumeDesktopSharedFiles,
      DESKTOP_SHARED_FILES_EVENT,
      initializeDesktopBridge,
    } = await import('./desktopBridge');
    const initialization = initializeDesktopBridge();
    transport.emit({ type: 'desktop.hostReady', version: 1, capabilities: { notifications: true } });
    await initialization;

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('x', { status: 404 }));
    const listener = vi.fn();
    window.addEventListener(DESKTOP_SHARED_FILES_EVENT, listener);

    transport.emit({
      type: 'file.shared',
      version: 1,
      files: [
        { name: 'evil.txt', size: 1, url: 'https://evil.example/__desktop_share__/x', relativePath: null },
      ],
    });
    transport.emit({
      type: 'file.shared',
      version: 1,
      files: [
        { name: 'gone.txt', size: 1, url: `${window.location.origin}/__desktop_share__/tok404`, relativePath: null },
      ],
    });

    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listener).not.toHaveBeenCalled();
    expect(consumeDesktopSharedFiles()).toHaveLength(0);
    window.removeEventListener(DESKTOP_SHARED_FILES_EVENT, listener);
    fetchSpy.mockRestore();
  });
});

using System.IO;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Hub.Desktop.Downloads;
using Hub.Desktop.Diagnostics;
using Hub.Desktop.Lifecycle;
using Hub.Desktop.Audio;
using Hub.Desktop.Notifications;
using Hub.Desktop.Security;
using Hub.Desktop.Shell;
using Hub.Desktop.Remote;
using Hub.Desktop.Printing;
using Hub.Desktop.Transfers;
using Hub.Desktop.OpenCode;
using Hub.AgentIsolation;

namespace Hub.Desktop.Interop;

public sealed class DesktopBridgeHost : IDisposable
{
    private static readonly TimeSpan OpenCodeDisposeWait = TimeSpan.FromSeconds(2);

    internal static bool IsOpenCodeInstanceMessage(DesktopInboundMessageType type) =>
        type is DesktopInboundMessageType.OpenCodeOpen
            or DesktopInboundMessageType.OpenCodeBind
            or DesktopInboundMessageType.OpenCodeClose
            or DesktopInboundMessageType.OpenCodeRevoke
            or DesktopInboundMessageType.OpenCodeApiRequest
            or DesktopInboundMessageType.OpenCodeCancel
            or DesktopInboundMessageType.OpenCodeGrant
            or DesktopInboundMessageType.OpenCodeInstallOcr
            or DesktopInboundMessageType.OpenCodeReadSaved
            or DesktopInboundMessageType.OpenCodePermissionReply;

    private readonly CoreWebView2 _core;
    private readonly IDesktopNotificationService _notifications;
    private readonly NavigationPolicy _navigationPolicy;
    private readonly string _windowsUsername;
    private readonly DesktopVncHandlerProbe _vncHandlerProbe;
    private readonly DesktopSharedFileRegistry _sharedFiles;
    private readonly DesktopMicrophoneBridge _microphone;
    private readonly bool _workspaceChrome;
    private readonly IOpenCodeBrokerHost? _openCodeHost;
    private readonly OpenCodeInstanceCoordinator? _openCodeInstances;
    private readonly SynchronizationContext? _uiContext;
    private readonly BoundedUiPostGate _openCodePostGate;
    private bool _bridgeReady;
    private bool _disposed;

    public event EventHandler? Ready;
    public event EventHandler<DesktopOpenDownloadedFileRequestedEventArgs>? OpenDownloadedFileRequested;
    public event EventHandler<DesktopPrepareDownloadedFileRequestedEventArgs>? PrepareDownloadedFileRequested;
    public event EventHandler<DesktopThemeChangedEventArgs>? ThemeChanged;
    public event EventHandler<DesktopShellStatusChangedEventArgs>? ShellStatusChanged;
    public event EventHandler<DesktopQuickRoutesChangedEventArgs>? QuickRoutesChanged;
    public event EventHandler? PrintCurrentDocumentRequested;
    public event EventHandler<DesktopDocumentPrintRequestedEventArgs>? DocumentPrintRequested;
    public event EventHandler<DesktopEquipmentQrPrintRequestedEventArgs>? EquipmentQrPrintRequested;
    public event EventHandler? OpenDownloadsRequested;
    public event EventHandler? OpenDiagnosticsRequested;
    public event EventHandler? CheckForUpdatesRequested;
    public event EventHandler? OpenCurrentInBrowserRequested;
    public event EventHandler<DesktopMailComposeWindowRequestedEventArgs>? MailComposeWindowRequested;
    public event EventHandler<DesktopWorkspaceWindowRequestedEventArgs>? WorkspaceWindowRequested;
    public event EventHandler<DesktopMailComposeWindowCloseResultEventArgs>? MailComposeWindowCloseResult;
    public event EventHandler? MailComposeWindowSent;
    public event EventHandler<DesktopOpenFileDialogRequestedEventArgs>? OpenFileDialogRequested;
    public event EventHandler<DesktopWorkspaceChromeChangedEventArgs>? WorkspaceChromeChanged;

    public DesktopBridgeHost(
        CoreWebView2 core,
        NavigationPolicy navigationPolicy,
        IDesktopNotificationService notifications,
        string windowsUsername,
        DesktopVncHandlerProbe vncHandlerProbe,
        Uri trustedBaseUri,
        bool workspaceChrome = false,
        IOpenCodeBrokerHost? openCodeBrokerHost = null,
        OpenCodeApiPolicyOptions? openCodeValidation = null)
    {
        _core = core;
        _navigationPolicy = navigationPolicy;
        _notifications = notifications;
        _windowsUsername = windowsUsername;
        _vncHandlerProbe = vncHandlerProbe ?? throw new ArgumentNullException(nameof(vncHandlerProbe));
        _workspaceChrome = workspaceChrome;
        _uiContext = SynchronizationContext.Current;
        // Eight outstanding posts cap the queued-but-undrained base64 UTF-16 payload at roughly
        // 350 KiB for maximum-size 16 KiB response chunks (plus small control frames), versus a
        // previously unbounded queue that could hold nearly a whole response (~21 MiB per 8 MiB).
        _openCodePostGate = new BoundedUiPostGate(_uiContext, maxOutstandingPosts: 8);
        _openCodeHost = openCodeBrokerHost;
        _openCodeInstances = openCodeBrokerHost is null
            ? null
            : new OpenCodeInstanceCoordinator(
                openCodeBrokerHost,
                openCodeValidation ?? new OpenCodeApiPolicyOptions(),
                PostOpenCodeMessage,
                trustedBaseUri,
                PostSavedCopy);
        _sharedFiles = new DesktopSharedFileRegistry(trustedBaseUri);
        _microphone = new DesktopMicrophoneBridge(navigationPolicy);
        // This WebView2 event is top-level only. Do not attach the bridge to Frame.WebMessageReceived.
        _core.WebMessageReceived += Core_WebMessageReceived;
        _core.AddWebResourceRequestedFilter(
            _sharedFiles.ShareUrlFilter,
            CoreWebView2WebResourceContext.All);
        _core.WebResourceRequested += Core_WebResourceRequested;
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        _bridgeReady = false;
        // Release gate-blocked producers before any teardown waits: a pump thread parked inside the
        // backpressure window must wake up and drop its post rather than hold a stream open while
        // the instance coordinator cancels and the broker disposal budget ticks.
        _openCodePostGate.Dispose();
        _core.WebMessageReceived -= Core_WebMessageReceived;
        _core.WebResourceRequested -= Core_WebResourceRequested;
        _sharedFiles.Clear();
        // Instance teardown is synchronous and cheap: it prevents newly queued native work and
        // cancels every captured API stream before the heavier broker/process cleanup begins.
        _openCodeInstances?.Dispose();
        if (_openCodeHost is not null)
        {
            try
            {
                var disposal = _openCodeHost.DisposeAsync().AsTask();
                if (!disposal.Wait(OpenCodeDisposeWait))
                {
                    // Shutdown must not freeze WebView recovery or window close for the full broker
                    // shutdown budget. The detached disposal still completes against the already
                    // cancelled broker ownership state; no new work can be accepted meanwhile.
                    DesktopLog.Warning("OpenCode broker disposal exceeded the bounded desktop shutdown wait");
                }
            }
            catch (Exception exception)
            {
                // Shutdown is best-effort and must never make WebView disposal or window close fail.
                DesktopLog.Error("OpenCode broker disposal failed during desktop bridge cleanup", exception);
            }
        }
    }

    public void ResetDocumentReady()
    {
        _bridgeReady = false;
        _ = _openCodeInstances?.ResetDocumentAsync();
    }

    public bool TryOpenInternalRoute(string? route)
    {
        if (_disposed
            || !_bridgeReady
            || !DesktopBridgeProtocol.IsValidInternalRoute(route)
            || !IsTrustedDocument(_core.Source))
        {
            return false;
        }

        try
        {
            _core.PostWebMessageAsJson(DesktopBridgeProtocol.CreateOpenNavigationMessage(route));
            DesktopLog.Info("Desktop navigation request posted");
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop navigation request failed", exception);
            return false;
        }
    }

    public bool TrySetWindowForeground(bool foreground)
    {
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }

        try
        {
            _core.PostWebMessageAsJson(DesktopBridgeProtocol.CreateWindowStateMessage(foreground));
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop window state update failed", exception);
            return false;
        }
    }

    public bool TryPostSystemLifecycle(DesktopSystemLifecycleMessage message)
    {
        ArgumentNullException.ThrowIfNull(message);
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }

        try
        {
            _core.PostWebMessageAsJson(DesktopBridgeProtocol.CreateSystemLifecycleMessage(message));
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop system lifecycle update failed", exception);
            return false;
        }
    }

    public bool TryOpenCommandPalette()
    {
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }

        try
        {
            _core.PostWebMessageAsJson(DesktopBridgeProtocol.CreateOpenCommandPaletteMessage());
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop command palette request failed", exception);
            return false;
        }
    }

    public bool TryRequestMailComposeWindowClose(string requestId)
    {
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }
        try
        {
            _core.PostWebMessageAsJson(DesktopBridgeProtocol.CreateMailComposeWindowCloseRequestedMessage(requestId));
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop compose close request failed", exception);
            return false;
        }
    }

    public bool TryPostMailComposeWindowCompleted()
    {
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }
        try
        {
            _core.PostWebMessageAsJson(DesktopBridgeProtocol.CreateMailComposeWindowCompletedMessage());
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop compose completion notification failed", exception);
            return false;
        }
    }

    public bool TryPostAccessibility(bool highContrast, bool reducedMotion, string? scheme)
    {
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }

        try
        {
            _core.PostWebMessageAsJson(
                DesktopBridgeProtocol.CreateAccessibilityMessage(highContrast, reducedMotion, scheme));
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop accessibility notification failed", exception);
            return false;
        }
    }

    public bool TryPostOpenFileDialogResult(string requestId, IReadOnlyList<string> paths)
    {
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }

        try
        {
            _core.PostWebMessageAsJson(
                DesktopBridgeProtocol.CreateOpenFileDialogResultMessage(requestId, paths));
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop open file dialog result failed", exception);
            return false;
        }
    }

    public bool TryPostFileDropped(IReadOnlyList<string> paths)
    {
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }

        try
        {
            var files = _sharedFiles.Register(paths);
            if (files.Count == 0)
            {
                return false;
            }

            _core.PostWebMessageAsJson(DesktopBridgeProtocol.CreateFileDroppedMessage(files));
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop file drop notification failed", exception);
            return false;
        }
    }

    /// <summary>Команда нативной вкладочной полосы → странице workspace (activate/close/history).</summary>
    public bool TryPostWorkspaceChromeCommand(DesktopWorkspaceChromeCommand command, string? id)
    {
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }

        try
        {
            _core.PostWebMessageAsJson(
                DesktopBridgeProtocol.CreateWorkspaceChromeCommandMessage(command, id));
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop workspace chrome command failed", exception);
            return false;
        }
    }

    public bool TryPostFileShared(IReadOnlyList<string> paths)
    {
        if (_disposed || !_bridgeReady || !IsTrustedDocument(_core.Source))
        {
            return false;
        }

        try
        {
            var files = _sharedFiles.Register(paths);
            if (files.Count == 0)
            {
                return true;
            }

            _core.PostWebMessageAsJson(DesktopBridgeProtocol.CreateFileSharedMessage(files));
            return true;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop file share notification failed", exception);
            return false;
        }
    }

    private async Task HandleOpenCodeMessageAsync(DesktopInboundMessage message)
    {
        if (_openCodeHost is null || _openCodeInstances is null)
        {
            PostOpenCodeError(message.RequestId ?? "invalid", "relay-unavailable", "The OpenCode relay is not configured on this host.");
            return;
        }

        try
        {
            await _openCodeInstances.DispatchAsync(message).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            DesktopLog.Error("OpenCode bridge message dispatch failed", exception);
            PostOpenCodeError(message.RequestId ?? "invalid", "relay-error", "The OpenCode relay request failed.");
        }
    }
    private void PostOpenCodeError(string requestId, string code, string message)
    {
        if (string.IsNullOrWhiteSpace(requestId) || requestId == "invalid")
        {
            return;
        }

        PostOpenCodeMessage(DesktopBridgeProtocol.CreateOpenCodeErrorMessage(requestId, code, message));
    }

    private void PostSavedCopy(OpenCodeReadSavedCommand command, byte[]? bytes, Func<bool> current)
    {
        _openCodePostGate.Post(() =>
        {
            if (_disposed || !current() || !IsTrustedDocument(_core.Source)) return;
            try
            {
                OpenCodeSavedCopy.PostResult(_core, command, bytes);
            }
            catch (Exception exception)
            {
                DesktopLog.Warning($"Saved document transfer unavailable; error={exception.GetType().Name}");
            }
        });
    }

    private void PostOpenCodeMessage(string json, Func<bool>? currencyProbe = null)
    {
        if (_disposed)
        {
            return;
        }

        // OpenCode response pumps run on broker/pipe threads. WebView2 COM members are UI-thread
        // affine, so both the trusted-source check and the post itself must be marshalled back.
        // The gate bounds how far ahead of the UI thread those pumps may queue: once the window is
        // full the producing pump simply waits, which is exactly the backpressure the unbounded
        // fire-and-forget post used to miss. The draining UI thread itself always bypasses the
        // gate, so it can never deadlock against its own queue.
        _openCodePostGate.Post(() => PostOpenCodeMessageOnUiThread(json, currencyProbe));
    }

    private void PostOpenCodeMessageOnUiThread(string json, Func<bool>? currencyProbe = null)
    {
        // Currency is re-evaluated here — at callback execution time on the UI thread —
        // because the producing pump may have been parked inside the gate while the
        // request was cancelled or the instance invalidated.
        if (_disposed || !IsTrustedDocument(_core.Source) || currencyProbe?.Invoke() == false)
        {
            return;
        }

        try
        {
            _core.PostWebMessageAsJson(json);
        }
        catch (Exception exception)
        {
            DesktopLog.Error("OpenCode bridge response post failed", exception);
        }
    }

    private void Core_WebResourceRequested(
        object? sender,
        CoreWebView2WebResourceRequestedEventArgs e)
    {
        if (!Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out var uri)
            || !_sharedFiles.TryGetFilePath(uri, out var path))
        {
            return;
        }

        if (!IsTrustedDocument(_core.Source))
        {
            e.Response = _core.Environment.CreateWebResourceResponse(
                null, 403, "Forbidden", string.Empty);
            return;
        }

        try
        {
            var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            var headers = string.Join(
                "\r\n",
                "Content-Type: application/octet-stream",
                $"Content-Length: {stream.Length}",
                $"Content-Disposition: attachment; filename*=UTF-8''{Uri.EscapeDataString(Path.GetFileName(path))}",
                "Cache-Control: no-store",
                "X-Content-Type-Options: nosniff");
            e.Response = _core.Environment.CreateWebResourceResponse(stream, 200, "OK", headers);
            DesktopLog.Info($"Serving shared file {Path.GetFileName(path)} ({stream.Length} bytes)");
        }
        catch (Exception exception) when (
            exception is IOException
            or UnauthorizedAccessException
            or System.Security.SecurityException)
        {
            DesktopLog.Warning($"Shared file could not be served; error={exception.Message}");
            e.Response = _core.Environment.CreateWebResourceResponse(
                null, 404, "Not Found", string.Empty);
        }
    }

    /// <summary>
    /// A rejected opencode message must not die silently: the frontend would otherwise wait
    /// out the ~20s handshake timeout and show the misleading «Runtime агента не ответил
    /// вовремя». When the request id can still be recovered best-effort, the host answers with
    /// a terminal error through the standard bridge contract so the frontend settles fast with
    /// the real reason. The rejection reason is a static parser diagnostic string (never
    /// client-controlled content), and the request id passed strict charset validation inside
    /// <see cref="DesktopBridgeProtocol.TryExtractMessageIdentity"/>, so both are safe to echo.
    /// </summary>
    private void ReportRejectedInboundMessage(string? json, string? rejectionReason)
    {
        DesktopBridgeProtocol.TryExtractMessageIdentity(json, out var messageType, out var requestId);
        var reason = rejectionReason ?? "validation failed";
        if (messageType is not null && messageType.StartsWith("opencode.", StringComparison.Ordinal))
        {
            DesktopLog.Warning($"Rejected opencode bridge message type={messageType}; reason={reason}");
            if (requestId is not null)
            {
                PostOpenCodeError(
                    requestId,
                    "bridge-message-invalid",
                    $"The desktop build rejected this assistant bridge message ({reason}).");
            }

            return;
        }

        DesktopLog.Warning($"Rejected invalid desktop bridge message type={messageType ?? "unknown"}; reason={reason}");
    }

    private async void Core_WebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            await HandleWebMessageAsync(e);
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Desktop bridge message handler failed", exception);
        }
    }

    private async Task HandleWebMessageAsync(CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!IsTrustedDocument(e.Source) || !IsTrustedDocument(_core.Source))
        {
            DesktopLog.Warning("Rejected desktop bridge message from an untrusted origin");
            return;
        }

        if (!DesktopBridgeProtocol.TryParseInbound(e.WebMessageAsJson, out var message, out var rejectionReason))
        {
            ReportRejectedInboundMessage(e.WebMessageAsJson, rejectionReason);
            return;
        }

        if (message.Type == DesktopInboundMessageType.Ready)
        {
            _bridgeReady = true;
            var notificationsAvailable = _notifications.IsAvailable;
            _core.PostWebMessageAsJson(
                DesktopBridgeProtocol.CreateHostReadyMessage(
                    notificationsAvailable,
                    _windowsUsername));
            _core.PostWebMessageAsJson(
                DesktopBridgeProtocol.CreateCapabilitiesMessage(notificationsAvailable, _workspaceChrome, _openCodeHost is SharedOpenCodeBroker.Window));
            DesktopLog.Info("Desktop bridge handshake completed");
            Ready?.Invoke(this, EventArgs.Empty);
            return;
        }

        if (IsOpenCodeInstanceMessage(message.Type))
        {
            if (!_bridgeReady)
            {
                PostOpenCodeError(message.RequestId ?? "invalid", "bridge-not-ready", "The desktop bridge handshake is not complete.");
                return;
            }

            await HandleOpenCodeMessageAsync(message);
            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenMailComposeWindow
            && message.MailComposeWindow is { } openCompose)
        {
            var eventArgs = new DesktopMailComposeWindowRequestedEventArgs(openCompose.Route);
            if (_bridgeReady)
            {
                MailComposeWindowRequested?.Invoke(this, eventArgs);
            }
            _core.PostWebMessageAsJson(
                DesktopBridgeProtocol.CreateMailComposeWindowResultMessage(
                    openCompose.RequestId,
                    eventArgs.Status));
            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenWorkspaceWindow
            && message.WorkspaceWindow is { } openWorkspace)
        {
            var eventArgs = new DesktopWorkspaceWindowRequestedEventArgs(openWorkspace.Route);
            if (_bridgeReady)
            {
                WorkspaceWindowRequested?.Invoke(this, eventArgs);
            }
            _core.PostWebMessageAsJson(
                DesktopBridgeProtocol.CreateWorkspaceWindowResultMessage(
                    openWorkspace.RequestId,
                    eventArgs.Status));
            return;
        }

        if (message.Type == DesktopInboundMessageType.MailComposeWindowCloseResult
            && message.MailComposeWindow is { } closeCompose)
        {
            MailComposeWindowCloseResult?.Invoke(
                this,
                new DesktopMailComposeWindowCloseResultEventArgs(
                    closeCompose.RequestId,
                    closeCompose.Status == "saved"));
            return;
        }

        if (message.Type == DesktopInboundMessageType.MailComposeWindowSent)
        {
            MailComposeWindowSent?.Invoke(this, EventArgs.Empty);
            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenFileDialog
            && message.OpenFileDialog is { } openFileDialog)
        {
            var eventArgs = new DesktopOpenFileDialogRequestedEventArgs(
                openFileDialog.RequestId,
                openFileDialog.Multiple,
                openFileDialog.Accept,
                openFileDialog.Title);
            if (_bridgeReady)
            {
                OpenFileDialogRequested?.Invoke(this, eventArgs);
            }

            TryPostOpenFileDialogResult(openFileDialog.RequestId, eventArgs.Paths);
            return;
        }

        if (message.Type == DesktopInboundMessageType.UpdateShellStatus
            && message.ShellStatus is not null)
        {
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected desktop shell status before bridge handshake");
                return;
            }

            ShellStatusChanged?.Invoke(
                this,
                new DesktopShellStatusChangedEventArgs(message.ShellStatus));
            return;
        }

        if (message.Type == DesktopInboundMessageType.UpdateQuickRoutes
            && message.QuickRoutes is not null)
        {
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected desktop quick routes before bridge handshake");
                return;
            }

            QuickRoutesChanged?.Invoke(
                this,
                new DesktopQuickRoutesChangedEventArgs(message.QuickRoutes));
            return;
        }

        if (message.Type == DesktopInboundMessageType.UpdateWorkspaceChrome
            && message.WorkspaceChrome is { } workspaceChrome)
        {
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected workspace chrome state before bridge handshake");
                return;
            }

            WorkspaceChromeChanged?.Invoke(
                this,
                new DesktopWorkspaceChromeChangedEventArgs(workspaceChrome));
            return;
        }

        if (message.Type == DesktopInboundMessageType.PrintCurrentDocument)
        {
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected desktop print request before bridge handshake");
                return;
            }

            PrintCurrentDocumentRequested?.Invoke(this, EventArgs.Empty);
            return;
        }

        if (message.Type == DesktopInboundMessageType.PrintDocument
            && message.DocumentPrint is { } documentPrint)
        {
            var status = "failed";
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected document print request before bridge handshake");
                status = "unavailable";
            }
            else
            {
                var eventArgs = new DesktopDocumentPrintRequestedEventArgs(documentPrint);
                try
                {
                    DocumentPrintRequested?.Invoke(this, eventArgs);
                    if (eventArgs.Completion is not null)
                    {
                        status = await eventArgs.Completion;
                    }
                }
                catch (Exception exception)
                {
                    DesktopLog.Error("Document print request failed", exception);
                }
            }

            try
            {
                _core.PostWebMessageAsJson(
                    DesktopBridgeProtocol.CreateDocumentPrintResultMessage(
                        documentPrint.RequestId,
                        status));
            }
            catch (Exception exception)
            {
                DesktopLog.Error("Document print response failed", exception);
            }
            return;
        }

        if (message.Type == DesktopInboundMessageType.PrintEquipmentQrBatch
            && message.EquipmentQrPrint is { } qrPrint)
        {
            var status = DesktopEquipmentQrPrintStatus.Failed;
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected equipment QR print request before bridge handshake");
            }
            else
            {
                var eventArgs = new DesktopEquipmentQrPrintRequestedEventArgs(qrPrint.Mode);
                EquipmentQrPrintRequested?.Invoke(this, eventArgs);
                if (eventArgs.Completion is not null)
                {
                    try
                    {
                        status = await eventArgs.Completion;
                    }
                    catch (Exception exception)
                    {
                        DesktopLog.Error("Equipment QR print request failed", exception);
                    }
                }
            }

            try
            {
                _core.PostWebMessageAsJson(
                    DesktopBridgeProtocol.CreateEquipmentQrPrintResultMessage(
                        qrPrint.RequestId,
                        status));
            }
            catch (Exception exception)
            {
                DesktopLog.Error("Equipment QR print response failed", exception);
            }
            return;
        }

        if (message.Type is
            DesktopInboundMessageType.OpenDownloads
            or DesktopInboundMessageType.OpenDiagnostics
            or DesktopInboundMessageType.CheckForUpdates
            or DesktopInboundMessageType.OpenCurrentInBrowser)
        {
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected desktop action before bridge handshake");
                return;
            }

            switch (message.Type)
            {
                case DesktopInboundMessageType.OpenDownloads:
                    OpenDownloadsRequested?.Invoke(this, EventArgs.Empty);
                    break;
                case DesktopInboundMessageType.OpenDiagnostics:
                    OpenDiagnosticsRequested?.Invoke(this, EventArgs.Empty);
                    break;
                case DesktopInboundMessageType.CheckForUpdates:
                    CheckForUpdatesRequested?.Invoke(this, EventArgs.Empty);
                    break;
                case DesktopInboundMessageType.OpenCurrentInBrowser:
                    OpenCurrentInBrowserRequested?.Invoke(this, EventArgs.Empty);
                    break;
            }

            return;
        }

        if (message.Type == DesktopInboundMessageType.SetTheme
            && message.ThemeMode is DesktopThemeMode themeMode)
        {
            ThemeChanged?.Invoke(this, new DesktopThemeChangedEventArgs(themeMode));
            return;
        }

        if (message.Type == DesktopInboundMessageType.VncPreflight)
        {
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected VNC preflight before bridge handshake");
                return;
            }

            try
            {
                _core.PostWebMessageAsJson(
                    DesktopBridgeProtocol.CreateVncPreflightResultMessage(
                        _vncHandlerProbe.IsAvailable()));
            }
            catch (Exception exception)
            {
                DesktopLog.Error("Desktop VNC preflight response failed", exception);
            }

            return;
        }

        if (message.Type == DesktopInboundMessageType.DiagnoseMicrophone
            && message.RequestId is { } diagnoseRequestId)
        {
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected microphone diagnostics before bridge handshake");
                return;
            }

            var response = await _microphone.CreateDiagnosisResponseAsync(
                _core.Source,
                diagnoseRequestId,
                GetCaptureExecutablePaths(),
                async () => await DesktopPermissionPolicy.InspectAndRepairAsync(_navigationPolicy, _core.Profile));
            if (response is null || _disposed || !IsTrustedDocument(_core.Source))
            {
                return;
            }

            try
            {
                _core.PostWebMessageAsJson(response);
            }
            catch (Exception exception)
            {
                DesktopLog.Error("Microphone diagnostics response failed", exception);
            }

            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenMediaSettings
            && message.MediaSettings is DesktopMediaSettingsKind settingsKind)
        {
            if (!_bridgeReady)
            {
                DesktopLog.Warning("Rejected Windows settings request before bridge handshake");
                return;
            }

            _microphone.OpenSettings(_core.Source, settingsKind);
            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenDownloadedFile)
        {
            var eventArgs = new DesktopOpenDownloadedFileRequestedEventArgs();
            OpenDownloadedFileRequested?.Invoke(this, eventArgs);
            try
            {
                _core.PostWebMessageAsJson(
                    DesktopBridgeProtocol.CreateOpenDownloadedFileResultMessage(eventArgs.Accepted));
            }
            catch (Exception exception)
            {
                DesktopLog.Error("Desktop open-download response failed", exception);
            }
            return;
        }

        if (message.Type == DesktopInboundMessageType.PrepareDownloadedFile)
        {
            var eventArgs = new DesktopPrepareDownloadedFileRequestedEventArgs(
                message.DownloadedFileAction,
                message.DownloadedFileName,
                message.DownloadedFileDownloadRef);
            PrepareDownloadedFileRequested?.Invoke(this, eventArgs);
            try
            {
                _core.PostWebMessageAsJson(
                    DesktopBridgeProtocol.CreatePrepareDownloadedFileResultMessage(
                        eventArgs.Action,
                        eventArgs.Accepted));
            }
            catch (Exception exception)
            {
                DesktopLog.Error("Desktop file-action response failed", exception);
            }
            return;
        }

        if (message.Type == DesktopInboundMessageType.ClearNotificationGroup
            && message.NotificationGroup is { } notificationGroup)
        {
            try
            {
                _notifications.ClearGroup(notificationGroup);
            }
            catch (Exception exception)
            {
                DesktopLog.Error("Desktop notification group clear failed", exception);
            }
            return;
        }

        if (message.Type == DesktopInboundMessageType.ShowNotification && message.Notification is not null)
        {
            var accepted = false;
            try
            {
                accepted = _notifications.TryShow(message.Notification);
            }
            catch (Exception exception)
            {
                DesktopLog.Error("Desktop notification delivery failed", exception);
            }
            if (!accepted) DesktopLog.Warning("Windows app notification could not be shown");
            _core.PostWebMessageAsJson(DesktopBridgeProtocol.CreateNotificationResultMessage(
                message.Notification.Id, accepted));
        }
    }

    /// <summary>
    /// HUB.Desktop.exe and the msedgewebview2.exe of the running WebView2 Runtime:
    /// Windows keeps a separate microphone consent for each of them.
    /// </summary>
    private List<string> GetCaptureExecutablePaths()
    {
        var paths = new List<string>(2);
        if (!string.IsNullOrWhiteSpace(Environment.ProcessPath))
        {
            paths.Add(Environment.ProcessPath);
        }

        try
        {
            using var browser = System.Diagnostics.Process.GetProcessById(checked((int)_core.BrowserProcessId));
            if (browser.MainModule?.FileName is { Length: > 0 } browserPath)
            {
                paths.Add(browserPath);
            }
        }
        catch (Exception exception)
        {
            DesktopLog.Warning($"WebView2 browser path unavailable; error={exception.GetType().Name}");
        }

        return paths;
    }

    private bool IsTrustedDocument(string? source)
    {
        return Uri.TryCreate(source, UriKind.Absolute, out var uri)
            && _navigationPolicy.IsTrustedOrigin(uri);
    }
}

internal sealed class OpenCodeInstanceCoordinator : IDisposable
{
    private static readonly TimeSpan ApiStartTimeout = TimeSpan.FromSeconds(15);
    private readonly IOpenCodeBrokerHost _host;
    private readonly OpenCodeApiPolicyOptions _validation;
    private readonly Action<string, Func<bool>?> _postMessage;
    private readonly Uri? _trustedBaseUri;
    private readonly object _sync = new();
    private readonly CancellationTokenSource _disposeCancellation = new();
    private readonly Dictionary<OpenCodeRequestKey, ActiveOpenCodeRequest> _requests = new();
    private readonly Dictionary<string, OpenCodeRequestKey> _webPermissionSnapshots = new(StringComparer.Ordinal);
    private readonly Queue<OpenCodeSavedCopy> _savedCopies = new();
    private readonly Action<OpenCodeReadSavedCommand, byte[]?, Func<bool>>? _postSavedCopy;
    private int _readingCopy;
    private Task _tail = Task.CompletedTask;
    private string? _activeInstanceId;
    private OpenCodeRequestKey? _installingRequest;
    private Action? _cancelInstallation;
    private OpenCodeUserBinding? _activeBinding;
    private OpenCodeAssistantRuntime? _activeAssistantRuntime;
    private long _stateVersion;
    private bool _disposed;
    private readonly object _intentOwner = new();

    // Package metadata is only available on the concrete physical host, either directly or
    // behind a shared-window lease. Binding always goes through the lease, never the physical host.
    private OpenCodeBrokerHost? PackageHost => _host as OpenCodeBrokerHost ?? (_host as SharedOpenCodeBroker.Window)?.PackageHost;

    public OpenCodeInstanceCoordinator(
        IOpenCodeBrokerHost host,
        OpenCodeApiPolicyOptions validation,
        Action<string, Func<bool>?> postMessage,
        Uri? trustedBaseUri = null,
        Action<OpenCodeReadSavedCommand, byte[]?, Func<bool>>? postSavedCopy = null)
    {
        _host = host ?? throw new ArgumentNullException(nameof(host));
        _validation = validation ?? throw new ArgumentNullException(nameof(validation));
        _postMessage = postMessage ?? throw new ArgumentNullException(nameof(postMessage));
        _postSavedCopy = postSavedCopy;
        _trustedBaseUri = trustedBaseUri;
    }

    public Task DispatchAsync(DesktopInboundMessage message)
    {
        ArgumentNullException.ThrowIfNull(message);
        return Enqueue(() => ExecuteSafelyAsync(message));
    }

    public Task ResetDocumentAsync() => Enqueue(RevokeDocumentRuntimeAsync);

    private Task Enqueue(Func<Task> operation)
    {
        lock (_sync)
        {
            if (_disposed)
            {
                return Task.CompletedTask;
            }

            // ContinueWith chaining is deliberate rather than a semaphore: enqueue order is fixed
            // synchronously in WebMessageReceived order, so an overlapping async open cannot let a
            // later stale close run before the replacement lifecycle operation that preceded it.
            var current = _tail.ContinueWith(
                (_, state) => ((Func<Task>)state!)(),
                operation,
                CancellationToken.None,
                TaskContinuationOptions.None,
                TaskScheduler.Default).Unwrap();
            _tail = current;
            return current;
        }
    }

    private async Task RevokeDocumentRuntimeAsync()
    {
        IReadOnlyList<ActiveOpenCodeRequest> captured;
        lock (_sync)
        {
            if (_disposed || (_activeInstanceId is null && _installingRequest is null && _host.Binding is null))
            {
                return;
            }

            captured = InvalidateActiveInstanceLocked();
        }

        CancelRequests(captured);
        try
        {
            await _host.RevokeAsync(_disposeCancellation.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (_disposeCancellation.IsCancellationRequested)
        {
        }
        catch (Exception exception)
        {
            DesktopLog.Warning($"OpenCode document runtime cleanup failed; error={exception.GetType().Name}");
        }
    }

    public void Dispose()
    {
        IReadOnlyList<ActiveOpenCodeRequest> captured;
        lock (_sync)
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            captured = InvalidateActiveInstanceLocked();
        }

        try
        {
            _disposeCancellation.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // Dispose is idempotent; a concurrent caller may already have completed cancellation.
        }

        CancelRequests(captured);
        // The cancellation source intentionally remains undisposed: serialized lifecycle operations
        // may still be awaiting broker work and must observe cancellation through their token.
    }

    private async Task ExecuteSafelyAsync(DesktopInboundMessage message)
    {
        try
        {
            await ExecuteAsync(message).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            DesktopLog.Error("OpenCode instance operation failed", exception);
            PostOpenCodeError(message.RequestId ?? "invalid", "relay-error", "The OpenCode relay request failed.");
        }
    }

    private async Task ExecuteAsync(DesktopInboundMessage message)
    {
        if (IsDisposed())
        {
            return;
        }

        if (message.Type is DesktopInboundMessageType.OpenCodeOpen or DesktopInboundMessageType.OpenCodeBind
            && message.OpenCodeBind is { } bind)
        {
            await ExecuteOpenAsync(bind, message.Type).ConfigureAwait(false);
            return;
        }

        if (message.Type is DesktopInboundMessageType.OpenCodeClose or DesktopInboundMessageType.OpenCodeRevoke
            && message.OpenCodeLifecycle is { } lifecycle)
        {
            await ExecuteLifecycleEndAsync(lifecycle, message.Type == DesktopInboundMessageType.OpenCodeRevoke).ConfigureAwait(false);
            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenCodeCancel && message.OpenCodeCancel is { } cancel)
        {
            ExecuteCancel(cancel);
            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenCodeInstallOcr && message.OpenCodeGrant is { } ocr)
        {
            await ExecuteOcrInstallAsync(ocr).ConfigureAwait(false);
            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenCodeGrant && message.OpenCodeGrant is { } grantUpdate)
        {
            await ExecuteGrantUpdateAsync(grantUpdate).ConfigureAwait(false);
            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenCodeReadSaved && message.OpenCodeReadSaved is { } read)
        {
            StartSavedCopyRead(read);
            return;
        }

        if (message.Type == DesktopInboundMessageType.OpenCodeApiRequest && message.OpenCodeApi is { } api)
        {
            await ExecuteApiRequestAsync(api).ConfigureAwait(false);
        }
        else if (message.Type == DesktopInboundMessageType.OpenCodePermissionReply && message.OpenCodePermissionReply is { } reply)
        {
            await ExecuteApiRequestAsync(new(reply.RequestId, reply.InstanceId, "POST",
                    $"/api/session/{reply.SessionId}/permission/{reply.PermissionRequestId}/reply",
                    [new("content-type", "application/json")], JsonSerializer.SerializeToUtf8Bytes(new { decision = reply.Decision })),
                new(reply.SessionId, reply.PermissionRequestId, reply.Action, reply.Target)).ConfigureAwait(false);
        }
    }

    private void RegisterSavedCopy(OpenCodeRequestKey key, OpenCodeSavedCopy copy)
    {
        lock (_sync)
        {
            if (_disposed || _activeInstanceId != key.InstanceId || !_requests.ContainsKey(key)) return;
            if (_savedCopies.Count >= 16) _savedCopies.Dequeue();
            _savedCopies.Enqueue(copy);
        }
    }

    private void StartSavedCopyRead(OpenCodeReadSavedCommand command)
    {
        if (_postSavedCopy is null) return;
        OpenCodeSavedCopy? copy;
        long version;
        lock (_sync)
        {
            if (_disposed || _activeInstanceId != command.InstanceId) return;
            version = _stateVersion;
            copy = _savedCopies.FirstOrDefault(item => item.Id == command.ReceiptId);
        }
        bool Current() => IsStateCurrent(version);
        if (copy is null || Interlocked.CompareExchange(ref _readingCopy, 1, 0) != 0)
        {
            _postSavedCopy(command, null, Current);
            return;
        }
        // Documents can be redirected to a network share. Never block revoke or close on disk I/O.
        _ = Task.Run(() =>
        {
            try
            {
                if (Current()) _postSavedCopy(command, copy.ReadVerified(), Current);
            }
            finally
            {
                Interlocked.Exchange(ref _readingCopy, 0);
            }
        });
    }

    private async Task ExecuteOpenAsync(OpenCodeBindCommand command, DesktopInboundMessageType messageType)
    {
        DesktopPerfBench.Mark("opencode_open_request_received");
        if (!_host.TryValidateBindingEvidence(
            new OpenCodeUserBindingEvidence(command.HubUserId, command.HubUsername, command.SessionGeneration),
            out var validatedBinding,
            out var evidenceError))
        {
            PostOpenCodeError(command.RequestId, evidenceError ?? "invalid-user-binding", "The OpenCode user binding evidence is invalid.");
            return;
        }

        var binding = validatedBinding!;
        OpenCodeAssistantRuntime? assistantRuntime = null;
        if (command.AssistantGrant is not null)
        {
            if (_trustedBaseUri is null || _host is not IOpenCodeAssistantBrokerHost)
            {
                PostOpenCodeError(command.RequestId, "assistant-runtime-unavailable", "The OpenCode assistant runtime is not configured on this host.");
                return;
            }

            DesktopPerfBench.Mark("opencode_bind_grant_binding_start");
            var bindingVerified = await OpenCodeGrantBindingVerifier.VerifyAsync(
                _trustedBaseUri, binding, command.AssistantGrant.Grant, _disposeCancellation.Token).ConfigureAwait(false);
            DesktopPerfBench.Mark("opencode_bind_grant_binding_end");
            if (!bindingVerified)
            {
                PostOpenCodeError(command.RequestId, "invalid-assistant-binding", "The HUB server did not confirm this assistant identity.");
                return;
            }

            DesktopPerfBench.Mark("opencode_bind_grant_profile_start");
            var webProfile = await OpenCodeAssistantProfileClient.GetWebProfileAsync(
                _trustedBaseUri, command.AssistantGrant.Grant, _disposeCancellation.Token).ConfigureAwait(false);
            DesktopPerfBench.Mark("opencode_bind_grant_profile_end");
            try
            {
                assistantRuntime = OpenCodeAssistantRuntimeFactory.Create(_trustedBaseUri, command.AssistantGrant, webProfile);
            }
            catch (ArgumentException)
            {
                PostOpenCodeError(command.RequestId, "invalid-assistant-profile", "The assistant grant profile is invalid.");
                return;
            }
        }
        else if (_trustedBaseUri is not null)
        {
            PostOpenCodeError(command.RequestId, "invalid-assistant-binding", "A verified HUB assistant grant is required.");
            return;
        }

        await CompleteOpenAsync(command, messageType, binding, assistantRuntime).ConfigureAwait(false);
    }

    private Task<OpenCodeBrokerBindResult> BindWithOptionalAssistantAsync(
        OpenCodeUserBinding binding,
        OpenCodeAssistantRuntime? assistantRuntime,
        IOpenCodeAssistantBrokerHost? assistantHost)
    {
        return assistantRuntime is not null && assistantHost is not null
            ? assistantHost.BindAsync(binding, assistantRuntime, _disposeCancellation.Token)
            : _host.BindAsync(binding, _disposeCancellation.Token);
    }

    internal static async Task<(bool AgentInstalled, bool OcrInstalled, OpenCodeBrokerBindResult? BindResult)> ResolvePackageStatusAsync(
        OpenCodeAgentDownload agent, OpenCodeAgentDownload? ocr, string? installPackage,
        Func<Task<OpenCodeBrokerBindResult>> bind)
    {
        // Binding validates the downloaded tree and the sealed session copy. A directory
        // is only a hint to try binding, never evidence that the package is intact.
        OpenCodeBrokerBindResult? result = null;
        if (installPackage is null && Directory.Exists(agent.RuntimeRoot))
        {
            result = await bind().ConfigureAwait(false);
            if (result.IsSuccess) return (true, result.SeparateOcrInstalled, result);
        }

        // Setup, first use and failed binds still need component-specific repair choices.
        return (agent.IsInstalled(), ocr?.IsInstalled() == true, result);
    }

    private async Task CompleteOpenAsync(
        OpenCodeBindCommand command,
        DesktopInboundMessageType messageType,
        OpenCodeUserBinding binding,
        OpenCodeAssistantRuntime? assistantRuntime)
    {
        IReadOnlyList<ActiveOpenCodeRequest> staleRequests;
        long version;
        lock (_sync)
        {
            if (_disposed)
            {
                return;
            }

            // Every open is a new lifecycle authority, even if the same user/runtime can be reused.
            // Old API streams belong to the old frame instance and are cancelled before the bind.
            staleRequests = InvalidateActiveInstanceLocked();
            version = _stateVersion;
        }

        CancelRequests(staleRequests);
        OpenCodeBrokerBindResult? precomputedResult = null;
        if (assistantRuntime is not null && PackageHost is { } broker)
        {
            try
            {
                if (broker.AgentPackage is { } agent)
                {
                    var ocr = broker.OcrPackage;
                    var status = await ResolvePackageStatusAsync(agent, ocr, command.InstallPackage,
                        () => ((IOpenCodeAssistantBrokerHost)_host).BindAsync(binding, assistantRuntime, _disposeCancellation.Token)).ConfigureAwait(false);
                    precomputedResult = status.BindResult;
                    var agentInstalled = status.AgentInstalled;
                    PostMessageIfAlive(JsonSerializer.Serialize(new
                    {
                        type = "opencode.packageStatus", version = DesktopBridgeProtocol.CurrentVersion,
                        requestId = command.RequestId, agentInstalled,
                        ocrInstalled = status.OcrInstalled,
                        agentBytes = agent.SizeBytes, ocrBytes = ocr?.SizeBytes ?? 0,
                    }), () => IsStateCurrent(version));
                    if (command.InstallPackage == "ocr" && ocr is null)
                    {
                        PostOpenCodeError(command.RequestId, "agent-package-failed", "OCR is unavailable in this installation.");
                        return;
                    }
                    if (command.InstallPackage is not null || !agentInstalled)
                    {
                        if (_host.Binding is not null)
                        {
                            await _host.RevokeAsync(_disposeCancellation.Token).ConfigureAwait(false);
                        }

                        if (command.InstallPackage is not { } component)
                        {
                            PostOpenCodeError(command.RequestId, "agent-package-required", "The assistant is not installed.");
                            return;
                        }

                        // Don't hold up the lifecycle queue for a large transfer or retain the grant.
                        _ = InstallAgentAsync((component == "ocr" ? ocr! : agent).InstallAsync,
                            component, command.InstanceId, command.RequestId, version);
                        return;
                    }
                }
            }
            catch (Exception exception)
            {
                DesktopLog.Warning($"Agent package setup failed; error={exception.GetType().Name}");
                PostOpenCodeError(command.RequestId, "agent-package-failed", "Cannot prepare the assistant package.");
                return;
            }
        }

        var result = precomputedResult ?? (assistantRuntime is not null
            ? await ((IOpenCodeAssistantBrokerHost)_host).BindAsync(binding, assistantRuntime, _disposeCancellation.Token).ConfigureAwait(false)
            : await _host.BindAsync(binding, _disposeCancellation.Token).ConfigureAwait(false));
        lock (_sync)
        {
            if (_disposed || version != _stateVersion)
            {
                return;
            }

            if (result.IsSuccess)
            {
                _activeInstanceId = command.InstanceId;
                _activeBinding = binding;
                _activeAssistantRuntime = (_host as SharedOpenCodeBroker.Window)?.Runtime ?? assistantRuntime;
            }
        }

        if (!IsStateCurrent(version))
        {
            return;
        }

        if (result.IsSuccess)
        {
            var resultType = messageType == DesktopInboundMessageType.OpenCodeOpen ? "opencode.openResult" : "opencode.bindResult";
            PostMessageIfAlive(DesktopBridgeProtocol.CreateOpenCodeResultMessage(
                resultType,
                command.RequestId,
                "bound",
                result.WorkingDirectory));
        }
        else
        {
            PostOpenCodeError(command.RequestId, result.ErrorCode ?? "relay-start-failed", result.ErrorMessage ?? "The OpenCode relay failed to bind.");
        }
    }

    internal async Task InstallAgentAsync(
        Func<Action<string, long, long>, CancellationToken, Task> install,
        string component, string instanceId, string requestId, long version, bool inChat = false)
    {
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(_disposeCancellation.Token);
        var cancellation = Task.CompletedTask;
        lock (_sync)
        {
            if (_disposed || version != _stateVersion || (inChat
                    ? component != "ocr" || _activeInstanceId != instanceId || _activeBinding is null || _host.Binding != _activeBinding
                    : _activeInstanceId is not null)) return;
            if (_installingRequest is not null)
            {
                if (inChat) PostOpenCodeError(requestId, "agent-package-failed", "Another installation is in progress.");
                return;
            }

            _installingRequest = new(instanceId, requestId);
            // CancelAsync marks the token immediately but runs callbacks off the lifecycle queue.
            _cancelInstallation = () => cancellation = lifetime.CancelAsync();
        }

        bool Current() => !lifetime.IsCancellationRequested && IsStateCurrent(version);
        void Progress(string stage, long receivedBytes, long totalBytes)
        {
            if (Current())
            {
                PostMessageIfAlive(JsonSerializer.Serialize(new
                {
                    type = "opencode.packageProgress", version = DesktopBridgeProtocol.CurrentVersion,
                    requestId, component, stage, receivedBytes, totalBytes,
                }), Current);
            }
        }

        string result;
        try
        {
            await Task.Run(() => install(Progress, lifetime.Token), lifetime.Token).ConfigureAwait(false);
            // A first download may outlive the grant. Only a fresh verified open can start the broker.
            result = DesktopBridgeProtocol.CreateOpenCodeErrorMessage(requestId, "agent-package-ready", "Reopen with a fresh grant.");
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested)
        {
            return;
        }
        catch (Exception exception)
        {
            DesktopLog.Warning($"Agent package installation failed; error={exception.GetType().Name}");
            result = DesktopBridgeProtocol.CreateOpenCodeErrorMessage(requestId, "agent-package-failed", "Cannot install the assistant package.");
        }
        finally
        {
            lock (_sync)
            {
                // Keep the frame identity for queued UI posts, but never detach a newer install.
                if (version == _stateVersion && _installingRequest == new OpenCodeRequestKey(instanceId, requestId) && !lifetime.IsCancellationRequested)
                {
                    _cancelInstallation = null;
                    if (inChat) _installingRequest = null;
                }
            }

            try
            {
                await cancellation.ConfigureAwait(false);
            }
            catch (Exception exception)
            {
                DesktopLog.Warning($"Agent package cancellation failed; error={exception.GetType().Name}");
            }
        }

        if (Current())
        {
            PostMessageIfAlive(result, Current);
        }
    }

    private async Task ExecuteLifecycleEndAsync(OpenCodeLifecycleCommand command, bool revoke)
    {
        var resultType = revoke ? "opencode.revokeResult" : "opencode.closeResult";
        IReadOnlyList<ActiveOpenCodeRequest> captured;
        long version;
        lock (_sync)
        {
            if (_disposed)
            {
                return;
            }

            if (_activeInstanceId != command.InstanceId && _installingRequest?.InstanceId != command.InstanceId)
            {
                // A close/revoke emitted by an older controller is explicitly acknowledged as a
                // no-op and, most importantly, never reaches the currently bound runtime.
                PostMessageIfAlive(DesktopBridgeProtocol.CreateOpenCodeResultMessage(
                    resultType,
                    command.RequestId,
                    "stale"));
                return;
            }

            captured = InvalidateActiveInstanceLocked();
            version = _stateVersion;
        }

        CancelRequests(captured);
        if (revoke)
        {
            await _host.RevokeAsync(_disposeCancellation.Token).ConfigureAwait(false);
        }
        else
        {
            await _host.CloseAsync(_disposeCancellation.Token).ConfigureAwait(false);
        }

        if (IsStateCurrent(version))
        {
            PostMessageIfAlive(DesktopBridgeProtocol.CreateOpenCodeResultMessage(
                resultType,
                command.RequestId,
                revoke ? "revoked" : "closed"));
        }
    }

    private async Task ExecuteOcrInstallAsync(OpenCodeGrantCommand command)
    {
        OpenCodeUserBinding? binding;
        long version;
        lock (_sync)
        {
            if (_disposed || _activeInstanceId != command.InstanceId) return;
            binding = _activeAssistantRuntime is null ? null : _activeBinding;
            version = _stateVersion;
        }

        // Recheck the current login without rotating the running agent's grant or clearing pending prompts.
        if (_trustedBaseUri is null || binding is null || _host.Binding != binding
            || PackageHost is not { } broker || broker.OcrPackage is not { } package
            || !await OpenCodeGrantBindingVerifier.VerifyAsync(
                _trustedBaseUri, binding, command.Grant, _disposeCancellation.Token).ConfigureAwait(false))
        {
            PostOpenCodeError(command.RequestId, "agent-package-failed", "Cannot install OCR in this session.");
            return;
        }

        _ = InstallAgentAsync(package.InstallAsync, "ocr", command.InstanceId, command.RequestId, version, inChat: true);
    }

    private async Task ExecuteGrantUpdateAsync(OpenCodeGrantCommand command)
    {
        OpenCodeUserBinding? binding;
        OpenCodeAssistantRuntime? runtime;
        lock (_sync)
        {
            if (_disposed || _activeInstanceId != command.InstanceId)
            {
                return;
            }

            runtime = _activeAssistantRuntime;
            binding = _activeBinding;
        }

        if (_trustedBaseUri is null || binding is null || runtime is null
            || !await OpenCodeGrantBindingVerifier.VerifyAsync(
                _trustedBaseUri, binding, command.Grant, _disposeCancellation.Token).ConfigureAwait(false))
        {
            return;
        }

        lock (_sync)
        {
            if (!_disposed && _activeInstanceId == command.InstanceId && ReferenceEquals(_activeAssistantRuntime, runtime))
            {
                if (_host is SharedOpenCodeBroker.Window lease)
                {
                    lease.UpdateVerifiedGrant(runtime, command.Grant);
                }
                else
                {
                    runtime.HeaderSource.UpdateGrant(command.Grant);
                    runtime.MailIntents?.Clear();
                }
            }
        }
    }

    private void ExecuteCancel(OpenCodeCancelCommand command)
    {
        ActiveOpenCodeRequest? target = null;
        var cancelledInstallation = false;
        bool currentInstance;
        lock (_sync)
        {
            currentInstance = !_disposed
                && (_activeInstanceId == command.InstanceId || _installingRequest?.InstanceId == command.InstanceId);
            var key = new OpenCodeRequestKey(command.InstanceId, command.TargetRequestId);
            if (currentInstance && _installingRequest == key && _cancelInstallation is not null)
            {
                if (_activeInstanceId is null)
                {
                    InvalidateActiveInstanceLocked();
                }
                else
                {
                    // Stopping optional OCR leaves the live chat and its API streams untouched.
                    _cancelInstallation.Invoke();
                    _cancelInstallation = null;
                    _installingRequest = null;
                }
                cancelledInstallation = true;
            }
            else if (currentInstance && _requests.TryGetValue(key, out target))
            {
                target.Cancelled = true;
            }
        }

        if (!currentInstance)
        {
            PostOpenCodeError(command.RequestId, "stale-instance", "The OpenCode cancel belongs to a stale frame instance.");
            return;
        }

        if (target is not null)
        {
            CancelRequests(new[] { target });
        }
        else if (!cancelledInstallation)
        {
            PostOpenCodeError(command.RequestId, "request-not-found", "The target OpenCode relay request is not active.");
            return;
        }

        PostMessageIfAlive(DesktopBridgeProtocol.CreateOpenCodeResultMessage(
            "opencode.cancelResult",
            command.RequestId,
            "accepted"));
    }

    private async Task ExecuteApiRequestAsync(OpenCodeApiRequestCommand api, OpenCodeWebPermission? displayed = null)
    {
        long version = 0;
        string? workingDirectory = null;
        string? rejectionCode = null;
        string? rejectionMessage = null;
        IReadOnlyList<ActiveOpenCodeRequest> invalidated = Array.Empty<ActiveOpenCodeRequest>();
        lock (_sync)
        {
            if (_disposed)
            {
                return;
            }

            if (_activeInstanceId != api.InstanceId || _activeBinding is null)
            {
                rejectionCode = "stale-instance";
                rejectionMessage = "The OpenCode API request belongs to a stale frame instance.";
            }
            else if (_host.Binding != _activeBinding)
            {
                // The broker identity/generation evidence no longer matches this instance. Invalidate
                // it instead of letting old frames continue against a replacement user runtime.
                invalidated = InvalidateActiveInstanceLocked();
                rejectionCode = "stale-instance";
                rejectionMessage = "The OpenCode API request belongs to an invalidated user generation.";
            }
            else if (_host.State != OpenCodeBrokerHostState.Running || string.IsNullOrWhiteSpace(_host.WorkingDirectory))
            {
                invalidated = InvalidateActiveInstanceLocked();
                rejectionCode = "relay-not-ready";
                rejectionMessage = "The OpenCode relay is not bound and running.";
            }
            else
            {
                version = _stateVersion;
                workingDirectory = _host.WorkingDirectory;
            }
        }

        CancelRequests(invalidated);
        if (rejectionCode is not null)
        {
            PostOpenCodeError(api.RequestId, rejectionCode, rejectionMessage ?? "The OpenCode API request was rejected.");
            return;
        }

        OpenCodeAssistantRuntime? assistantRuntime;
        lock (_sync)
        {
            assistantRuntime = _activeAssistantRuntime;
        }

        var validation = assistantRuntime is null
            ? _validation
            : _validation with { ApprovedModels = assistantRuntime.ApprovedModels };
        OpenCodeValidatedApiRequest? validated;
        OpenCodeApiPolicyRejection? rejection;
        var valid = displayed is not null
            ? OpenCodeApiPolicy.TryValidateTrustedWebReply(
                new(api.Method, api.Path, api.Headers, api.Body), workingDirectory!, out validated, out rejection)
            : OpenCodeApiPolicy.TryValidate(
            api.Method,
            api.Path,
            api.Headers,
            api.Body,
            workingDirectory!,
            validation,
            out validated,
            out rejection);
        if (!valid)
        {
            PostOpenCodeError(api.RequestId, rejection!.Code, rejection.Message);
            return;
        }
        if (displayed is not null)
            validated = validated! with { DisplayedWebPermission = displayed };

        var mailIntents = assistantRuntime?.MailIntents;
        var approvedMailPrompt = false;
        if (api.MailDraftOnce && (mailIntents is null || validated!.Kind != OpenCodeValidatedEndpointKind.Prompt))
        {
            PostOpenCodeError(api.RequestId, "mail-intent-unavailable", "The approved mail prompt is unavailable.");
            return;
        }

        // A direct interrupt clears the session's approved prompts synchronously: the SSE
        // terminal event may be delayed or never arrive, while the user's escape is final.
        string? interruptSession = null;
        if (mailIntents is not null
            && string.Equals(validated!.Request.Method, "POST", StringComparison.Ordinal)
            && validated.SessionId is { } interruptCandidate
            && string.Equals(
                validated.Request.Path.Split('?', 2)[0],
                "/api/session/" + interruptCandidate + "/interrupt",
                StringComparison.Ordinal))
        {
            interruptSession = interruptCandidate;
        }

        if (mailIntents is not null
            && (validated!.Kind == OpenCodeValidatedEndpointKind.Prompt || interruptSession is not null))
        {
            bool observed;
            // Pure in-memory registration under the state lock: no HTTP or other blocking work.
            lock (_sync)
            {
                var currentInstance = !_disposed
                    && version == _stateVersion
                    && _activeInstanceId == api.InstanceId
                    && ReferenceEquals(_activeAssistantRuntime, assistantRuntime)
                    && _activeBinding is not null
                    && _host.Binding == _activeBinding;
                if (currentInstance && interruptSession is not null)
                {
                    mailIntents.CancelSession(interruptSession);
                }

                observed = currentInstance
                    && (validated.Kind != OpenCodeValidatedEndpointKind.Prompt
                        || mailIntents.ObservePrompt(validated, api.MailDraftOnce, _intentOwner));
            }

            if (!observed)
            {
                PostOpenCodeError(api.RequestId, "mail-intent-unavailable", "The approved mail prompt is unavailable.");
                return;
            }

            approvedMailPrompt = api.MailDraftOnce && validated.Kind == OpenCodeValidatedEndpointKind.Prompt;
        }

        OpenCodeApiStream? stream;
        string? errorCode;
        string? errorMessage;
        bool accepted;
        var startAccepted = false;
        try
        {
            try
            {
                using var timeout = new CancellationTokenSource(ApiStartTimeout);
                using var linkedCancellation = CancellationTokenSource.CreateLinkedTokenSource(
                    timeout.Token,
                    _disposeCancellation.Token);
                accepted = _host.TryStartApiRequest(
                    api.InstanceId,
                    validated!,
                    linkedCancellation.Token,
                    out stream,
                    out errorCode,
                    out errorMessage);
                startAccepted = accepted;
            }
            catch (ObjectDisposedException)
            {
                return;
            }
        }
        finally
        {
            // A failed or faulted synchronous start never keeps the approved registration;
            // the later duplicate-request path deliberately does not clear it.
            if (!startAccepted && approvedMailPrompt)
            {
                mailIntents!.Forget(validated!);
            }
        }

        if (!accepted || stream is null)
        {
            if (IsStateCurrent(version))
            {
                PostOpenCodeError(api.RequestId, errorCode ?? "relay-request-failed", errorMessage ?? "The OpenCode relay rejected the request.");
            }
            return;
        }

        var key = new OpenCodeRequestKey(api.InstanceId, api.RequestId);
        var activeRequest = new ActiveOpenCodeRequest(stream);
        var duplicate = false;
        var currentAfterStart = false;
        lock (_sync)
        {
            currentAfterStart = !_disposed
                && version == _stateVersion
                && _activeInstanceId == api.InstanceId
                && _activeBinding is not null
                && _host.Binding == _activeBinding;
            if (currentAfterStart)
            {
                if (_requests.ContainsKey(key))
                {
                    duplicate = true;
                }
                else
                {
                    _requests.Add(key, activeRequest);
                }
            }
        }

        if (!currentAfterStart)
        {
            // Dispose may have won the narrow race while the broker was accepting the request. The
            // stream is still owned by this operation and therefore is cancelled before returning.
            await CancelAndDisposeStreamAsync(stream).ConfigureAwait(false);
            return;
        }

        if (duplicate)
        {
            await CancelAndDisposeStreamAsync(stream).ConfigureAwait(false);
            PostOpenCodeError(api.RequestId, "duplicate-request-id", "The OpenCode relay request id is already active.");
            return;
        }

        _ = PumpOpenCodeResponseAsync(key, validated!, stream, approvedMailPrompt ? mailIntents : null);
    }

    private async Task PumpOpenCodeResponseAsync(
        OpenCodeRequestKey key,
        OpenCodeValidatedApiRequest validated,
        OpenCodeApiStream stream,
        OpenCodeMailIntents? approvedMailIntents = null)
    {
        var mailToClear = approvedMailIntents;
        void ClearApprovedMail()
        {
            if (mailToClear is not null)
            {
                // Clearing is keyed by the exact prompt session/input pair inside the class.
                mailToClear.Forget(validated);
                mailToClear = null;
            }
        }

        string? permissionSession = null;
        string? documentSaveSession = null;
        string? documentSaveMessageId = null;
        string? documentSaveToolId = null;
        try
        {
            if (validated.Request.Method == "GET" && OpenCodeApiPolicy.IsPermissionListPath(validated.Request.Path, out permissionSession))
            {
                lock (_sync)
                {
                    if (IsRequestCurrent(key))
                        _webPermissionSnapshots[permissionSession!] = key;
                }
            }
            // Trusted save receipt: only the exact session-bound hub-document save action is
            // mirrored; the frame still receives the plain response, while the host separately
            // validates the receipt metadata before emitting the portal event.
            if (validated.Kind == OpenCodeValidatedEndpointKind.SessionBound
                && validated.Request.Method == "POST"
                && validated.SessionId is { Length: > 0 } documentSessionId
                && string.Equals(validated.Request.Path.Split('?', 2)[0], $"/api/session/{documentSessionId}/hub-document", StringComparison.Ordinal)
                && OpenCodeDocumentAction.TryParse(validated.Request.Body, out var documentSaveAction)
                && documentSaveAction.Action == "save")
            {
                documentSaveSession = documentSessionId;
                documentSaveMessageId = documentSaveAction.MessageId;
                documentSaveToolId = documentSaveAction.ToolId;
            }
            var responseStart = await stream.ResponseStart.ConfigureAwait(false);
            if (responseStart.Status is < 200 or >= 300)
            {
                ClearApprovedMail();
            }

            if (!IsRequestCurrent(key))
            {
                return;
            }

            if (validated.Kind == OpenCodeValidatedEndpointKind.CreateSession)
            {
                await PumpCreateSessionResponseAsync(key, responseStart, stream).ConfigureAwait(false);
            }
            else
            {
                const int maxPermissionSnapshotBytes = 128 * 1024;
                var isEventStream = validated.Request is { Method: "GET", Path: "/api/event" };
                using var permissions = responseStart.Status == 200 && permissionSession is not null ? new MemoryStream() : null;
                using var savedDocument = responseStart.Status == 200 && documentSaveSession is not null && responseStart.Headers.Any(pair => pair.Key.Equals("content-type", StringComparison.OrdinalIgnoreCase) && pair.Value.StartsWith("application/json", StringComparison.OrdinalIgnoreCase)) ? new MemoryStream() : null;
                PostMessageForRequest(key, DesktopBridgeProtocol.CreateOpenCodeResponseStartMessage(
                    key.RequestId,
                    responseStart.Status,
                    responseStart.StatusText,
                    responseStart.Headers));
                // Opportunistic coalescing: token-delta SSE often delivers many small chunks per
                // network burst, and forwarding each one as its own WebView2 post multiplies
                // structured clones, UTF-16 envelopes and UI-loop iterations by the chunk count.
                // Only chunks already queued in the channel are merged; the buffered remainder is
                // always flushed before the next asynchronous wait, so streaming latency is
                // unchanged — a slow network never holds a partial frame hostage.
                var coalescer = new OpenCodeResponseChunkCoalescer(DesktopBridgeProtocol.MaximumOpenCodeResponseChunkBytes);
                void FlushCoalesced()
                    => coalescer.Flush((array, offset, length) => PostMessageForRequest(
                        key,
                        DesktopBridgeProtocol.CreateOpenCodeResponseDataMessage(key.RequestId, array.AsSpan(offset, length))));
                while (await stream.Body.WaitToReadAsync().ConfigureAwait(false))
                {
                    while (stream.Body.TryRead(out var chunk))
                    {
                        if (!IsRequestCurrent(key))
                        {
                            stream.Cancel();
                            return;
                        }

                        if (isEventStream)
                            PostWebPermissionEvent(key, chunk);
                        if (permissions is not null && permissions.Length <= maxPermissionSnapshotBytes)
                        {
                            if (permissions.Length + chunk.Length <= maxPermissionSnapshotBytes)
                                permissions.Write(chunk);
                            else
                                permissions.SetLength(maxPermissionSnapshotBytes + 1);
                        }
                        if (savedDocument is not null && savedDocument.Length <= OpenCodeDocumentSavedEvent.MaxBodyBytes)
                        {
                            if (savedDocument.Length + chunk.Length <= OpenCodeDocumentSavedEvent.MaxBodyBytes)
                                savedDocument.Write(chunk);
                            else
                                savedDocument.SetLength(OpenCodeDocumentSavedEvent.MaxBodyBytes + 1);
                        }
                        coalescer.Append(
                            chunk,
                            (array, offset, length) => PostMessageForRequest(
                                key,
                                DesktopBridgeProtocol.CreateOpenCodeResponseDataMessage(key.RequestId, array.AsSpan(offset, length))));
                    }

                    FlushCoalesced();
                }

                FlushCoalesced();

                if (permissions is not null && permissions.Length is > 0 and <= maxPermissionSnapshotBytes)
                {
                    await stream.Completion.ConfigureAwait(false);
                    PostWebPermissionSnapshot(key, permissionSession!, permissions.ToArray());
                }

                if (savedDocument is not null && savedDocument.Length is > 0 and <= OpenCodeDocumentSavedEvent.MaxBodyBytes)
                {
                    await stream.Completion.ConfigureAwait(false);
                    if (IsRequestCurrent(key)
                        && OpenCodeDocumentSavedEvent.TryCreate(
                            savedDocument.ToArray(), key.InstanceId, documentSaveSession!, documentSaveMessageId!, documentSaveToolId!,
                            out var documentSavedJson, _postSavedCopy is null ? null : copy => RegisterSavedCopy(key, copy)))
                    {
                        PostMessageForRequest(key, documentSavedJson!);
                    }
                }
            }

            await stream.Completion.ConfigureAwait(false);
            if (IsRequestCurrent(key))
            {
                PostMessageForRequest(key, DesktopBridgeProtocol.CreateOpenCodeResponseEndMessage(key.RequestId));
            }
        }
        catch (OperationCanceledException)
        {
            ClearApprovedMail();
            if (IsRequestCurrent(key))
            {
                PostOpenCodeError(key.RequestId, "request-cancelled", "The OpenCode relay request was cancelled.");
            }
        }
        catch (Exception exception)
        {
            ClearApprovedMail();
            DesktopLog.Error("OpenCode relay response failed", exception);
            if (IsRequestCurrent(key))
            {
                PostOpenCodeError(key.RequestId, "relay-response-failed", "The OpenCode relay response failed.");
            }
        }
        finally
        {
            lock (_sync)
            {
                if (permissionSession is not null && _webPermissionSnapshots.TryGetValue(permissionSession, out var snapshot)
                    && snapshot == key)
                    _webPermissionSnapshots.Remove(permissionSession);
                if (_requests.TryGetValue(key, out var current) && ReferenceEquals(current.Stream, stream))
                {
                    _requests.Remove(key);
                }
            }

            try
            {
                await stream.DisposeAsync().ConfigureAwait(false);
            }
            catch (Exception exception)
            {
                DesktopLog.Warning($"OpenCode relay stream disposal failed; error={exception.GetType().Name}");
            }
        }
    }

    private void PostWebPermissionEvent(OpenCodeRequestKey key, byte[] block)
    {
        if (block.Length is < 8 or > 16 * 1024 || !block.AsSpan().StartsWith("data:"u8))
            return;

        // The SSE projector emits one allowlisted, owned-session block at a time.
        try
        {
            using var json = JsonDocument.Parse(block.AsMemory(5), new JsonDocumentOptions { MaxDepth = 16 });
            var root = json.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("data", out var data))
                return;
            var sessionId = OpenCodeWebPermission.Text(data, "sessionID");
            if (!OpenCodeApiPolicy.IsValidSessionId(sessionId))
                return;

            var eventType = OpenCodeWebPermission.Text(root, "type");
            var pending = eventType == "permission.asked" ? OpenCodeWebPermission.Read(data) : null;
            var resolved = eventType == "permission.replied" ? OpenCodeWebPermission.Text(data, "requestID") : null;
            var terminal = eventType is "session.execution.interrupted" or "session.execution.failed"
                or "session.execution.succeeded" or "session.deleted";
            if (pending is null && !OpenCodeApiPolicy.IsPermissionRequestId(resolved) && !terminal)
                return;

            lock (_sync)
            {
                if (!IsRequestCurrent(key))
                    return;
                if (eventType is "session.execution.interrupted" or "session.execution.failed" or "session.deleted")
                {
                    _activeAssistantRuntime?.MailIntents?.CancelSession(sessionId!);
                }

                _webPermissionSnapshots.Remove(sessionId!);
                PostWebPermission(key, sessionId!, pending?.RequestId ?? resolved, pending);
            }
        }
        catch (JsonException)
        {
            // An invalid event cannot be presented for approval.
        }
    }

    private void PostWebPermissionSnapshot(OpenCodeRequestKey key, string sessionId, byte[] snapshot)
    {
        try
        {
            using var json = JsonDocument.Parse(snapshot, new JsonDocumentOptions { MaxDepth = 16 });
            if (json.RootElement.ValueKind != JsonValueKind.Object
                || !json.RootElement.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Array)
                return;
            var pending = data.EnumerateArray().Select(OpenCodeWebPermission.Read)
                .Where(item => item is not null && item.SessionId == sessionId)
                .Take(33).Select(item => new { permissionRequestId = item!.RequestId, action = item.Action, target = item.Target })
                .ToArray();
            lock (_sync)
            {
                // The list may have been read before a newer SSE event or before a concurrent list.
                if (!_webPermissionSnapshots.TryGetValue(sessionId, out var current) || current != key || !IsRequestCurrent(key))
                    return;
                _webPermissionSnapshots.Remove(sessionId);
                PostMessageForRequest(key, JsonSerializer.Serialize(new
                {
                    version = 1,
                    type = "opencode.webPermissionSnapshot",
                    instanceId = key.InstanceId,
                    sessionId,
                    pending = pending.Take(32),
                    overflow = pending.Length > 32,
                }));
            }
        }
        catch (JsonException)
        {
            // The stock client receives the original response.
        }
    }

    private void PostWebPermission(OpenCodeRequestKey key, string sessionId, string? permissionRequestId, OpenCodeWebPermission? pending) =>
        PostMessageForRequest(key, JsonSerializer.Serialize(new
        {
            version = 1,
            type = "opencode.webPermission",
            instanceId = key.InstanceId,
            sessionId,
            permissionRequestId,
            action = pending?.Action,
            target = pending?.Target,
        }));

    private async Task PumpCreateSessionResponseAsync(
        OpenCodeRequestKey key,
        OpenCodeApiResponseMetadata responseStart,
        OpenCodeApiStream stream)
    {
        using var buffered = new MemoryStream();
        await foreach (var chunk in stream.Body.ReadAllAsync().ConfigureAwait(false))
        {
            if (!IsRequestCurrent(key))
            {
                stream.Cancel();
                return;
            }

            if (buffered.Length + chunk.Length > 256 * 1024)
            {
                throw new InvalidOperationException("Create-session response exceeded the ownership validation limit.");
            }

            buffered.Write(chunk, 0, chunk.Length);
        }

        await stream.Completion.ConfigureAwait(false);
        if (!IsRequestCurrent(key))
        {
            return;
        }

        if (responseStart.Status is >= 200 and < 300)
        {
            using var document = JsonDocument.Parse(buffered.ToArray(), new JsonDocumentOptions { MaxDepth = 16 });
            if (!document.RootElement.TryGetProperty("data", out var data)
                || data.ValueKind != JsonValueKind.Object
                || !data.TryGetProperty("id", out var idElement)
                || idElement.ValueKind != JsonValueKind.String
                || !OpenCodeApiPolicy.IsValidSessionId(idElement.GetString()))
            {
                throw new InvalidOperationException("Create-session response did not contain a valid owned session id.");
            }

            if (!IsRequestCurrent(key))
            {
                return;
            }

            _host.RegisterCreatedSession(key.InstanceId, idElement.GetString()!);
        }

        PostMessageForRequest(key, DesktopBridgeProtocol.CreateOpenCodeResponseStartMessage(
            key.RequestId,
            responseStart.Status,
            responseStart.StatusText,
            responseStart.Headers));
        PostOpenCodeDataChunks(key, buffered.ToArray());
    }

    private void PostOpenCodeDataChunks(OpenCodeRequestKey key, byte[] bytes)
    {
        for (var offset = 0; offset < bytes.Length; offset += DesktopBridgeProtocol.MaximumOpenCodeResponseChunkBytes)
        {
            var length = Math.Min(DesktopBridgeProtocol.MaximumOpenCodeResponseChunkBytes, bytes.Length - offset);
            PostMessageForRequest(key, DesktopBridgeProtocol.CreateOpenCodeResponseDataMessage(
                key.RequestId,
                bytes.AsSpan(offset, length)));
        }
    }

    private bool IsDisposed()
    {
        lock (_sync)
        {
            return _disposed;
        }
    }

    private bool IsStateCurrent(long version)
    {
        lock (_sync)
        {
            return !_disposed && version == _stateVersion;
        }
    }

    private bool IsRequestCurrent(OpenCodeRequestKey key)
    {
        lock (_sync)
        {
            return !_disposed
                && _activeInstanceId == key.InstanceId
                && _requests.ContainsKey(key);
        }
    }

    private List<ActiveOpenCodeRequest> InvalidateActiveInstanceLocked()
    {
        if (_host is SharedOpenCodeBroker.Window)
        {
            _activeAssistantRuntime?.MailIntents?.CancelOwner(_intentOwner);
        }
        else
        {
            _activeAssistantRuntime?.MailIntents?.Invalidate();
        }

        _savedCopies.Clear();
        _activeInstanceId = null;
        _installingRequest = null;
        _cancelInstallation?.Invoke();
        _cancelInstallation = null;
        _activeBinding = null;
        _activeAssistantRuntime = null;
        _stateVersion++;
        var captured = _requests.Values.ToList();
        foreach (var request in captured)
        {
            request.Cancelled = true;
        }

        _requests.Clear();
        return captured;
    }

    private static void CancelRequests(IEnumerable<ActiveOpenCodeRequest> requests)
    {
        foreach (var request in requests)
        {
            try
            {
                request.Stream.Cancel();
            }
            catch (Exception exception)
            {
                DesktopLog.Warning($"OpenCode relay stream cancellation failed; error={exception.GetType().Name}");
            }
        }
    }

    private static async Task CancelAndDisposeStreamAsync(OpenCodeApiStream stream)
    {
        try
        {
            stream.Cancel();
        }
        catch (Exception exception)
        {
            DesktopLog.Warning($"OpenCode relay stream cancellation failed; error={exception.GetType().Name}");
        }

        try
        {
            await stream.DisposeAsync().ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            DesktopLog.Warning($"OpenCode relay stream disposal failed; error={exception.GetType().Name}");
        }
    }

    private void PostMessageForRequest(OpenCodeRequestKey key, string json)
    {
        ActiveOpenCodeRequest? entry;
        lock (_sync)
        {
            entry = !_disposed
                && _activeInstanceId == key.InstanceId
                && _requests.TryGetValue(key, out var found)
                ? found
                : null;
        }

        if (entry is null)
        {
            return;
        }

        // The pre-post currency check above cannot cover the gate window: a producer
        // blocked inside the backpressure gate is not woken by request cancellation,
        // so the probe travels with the post and is re-evaluated on the UI thread at
        // the moment the callback actually executes. The probe tracks explicit cancellation
        // of the captured entry rather than _requests membership: a completed request leaves
        // the map in the pump's finally, and membership-based probing discarded the terminal
        // responseEnd (and trailing data) of every successful response as false-stale.
        PostMessageIfAlive(json, () => IsRequestEntryCurrent(key, entry));
    }

    private bool IsRequestEntryCurrent(OpenCodeRequestKey key, ActiveOpenCodeRequest entry)
    {
        lock (_sync)
        {
            return !_disposed
                && _activeInstanceId == key.InstanceId
                && !entry.Cancelled;
        }
    }

    private void PostOpenCodeError(string requestId, string code, string message)
    {
        if (string.IsNullOrWhiteSpace(requestId) || requestId == "invalid")
        {
            return;
        }

        PostMessageIfAlive(DesktopBridgeProtocol.CreateOpenCodeErrorMessage(requestId, code, message));
    }

    private void PostMessageIfAlive(string json, Func<bool>? currencyProbe = null)
    {
        if (IsDisposed())
        {
            return;
        }

        try
        {
            _postMessage(json, currencyProbe);
        }
        catch (Exception exception)
        {
            DesktopLog.Error("OpenCode instance response post failed", exception);
        }
    }

    private sealed record OpenCodeRequestKey(string InstanceId, string RequestId);

    private sealed class ActiveOpenCodeRequest(OpenCodeApiStream stream)
    {
        public OpenCodeApiStream Stream { get; } = stream;

        // Set under _sync before the stream is cancelled. Completion removes the request from
        // _requests for hygiene only — it must not look like cancellation to the deferred
        // currency probe, or the terminal responseEnd of every successful request is dropped.
        public bool Cancelled { get; set; }
    }
}
public sealed class DesktopThemeChangedEventArgs(DesktopThemeMode mode) : EventArgs
{
    public DesktopThemeMode Mode { get; } = mode;
}

public sealed class DesktopOpenDownloadedFileRequestedEventArgs : EventArgs
{
    public bool Accepted { get; set; }
}

public sealed class DesktopPrepareDownloadedFileRequestedEventArgs(
    DesktopDownloadedFileAction action,
    string? fileName,
    string? downloadRef) : EventArgs
{
    public DesktopDownloadedFileAction Action { get; } = action;

    public string? FileName { get; } = fileName;

    public string? DownloadRef { get; } = downloadRef;

    public bool Accepted { get; set; }
}

public sealed class DesktopDocumentPrintRequestedEventArgs(
    DesktopDocumentPrintCommand command) : EventArgs
{
    public DesktopDocumentPrintCommand Command { get; } = command;

    /// <summary>Статус для document.printResult: dialog-opened|external-opened|failed|too-large|unavailable.</summary>
    public Task<string>? Completion { get; set; }
}

public sealed class DesktopEquipmentQrPrintRequestedEventArgs(
    DesktopEquipmentQrPrintMode mode) : EventArgs
{
    public DesktopEquipmentQrPrintMode Mode { get; } = mode;

    public Task<DesktopEquipmentQrPrintStatus>? Completion { get; set; }
}

public sealed class DesktopShellStatusChangedEventArgs(DesktopShellStatus status) : EventArgs
{
    public DesktopShellStatus Status { get; } = status;
}

public sealed class DesktopQuickRoutesChangedEventArgs(
    IReadOnlyList<DesktopQuickRoute> routes) : EventArgs
{
    public IReadOnlyList<DesktopQuickRoute> Routes { get; } = routes;
}

public sealed class DesktopWorkspaceWindowRequestedEventArgs(string route) : EventArgs
{
    public string Route { get; } = route;

    public string Status { get; set; } = "failed";
}

public sealed class DesktopWorkspaceChromeChangedEventArgs(DesktopWorkspaceChromeState state) : EventArgs
{
    public DesktopWorkspaceChromeState State { get; } = state;
}

public sealed class DesktopMailComposeWindowRequestedEventArgs(string route) : EventArgs
{
    public string Route { get; } = route;

    public string Status { get; set; } = "failed";
}

public sealed class DesktopMailComposeWindowCloseResultEventArgs(string requestId, bool saved) : EventArgs
{
    public string RequestId { get; } = requestId;

    public bool Saved { get; } = saved;
}

public sealed class DesktopOpenFileDialogRequestedEventArgs(
    string requestId,
    bool multiple,
    IReadOnlyList<string> accept,
    string? title) : EventArgs
{
    public string RequestId { get; } = requestId;

    public bool Multiple { get; } = multiple;

    public IReadOnlyList<string> Accept { get; } = accept;

    public string? Title { get; } = title;

    public IReadOnlyList<string> Paths { get; set; } = Array.Empty<string>();
}

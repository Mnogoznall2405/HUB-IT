using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Text.Json;
using Hub.Desktop.Downloads;
using Hub.Desktop.Lifecycle;
using Hub.Desktop.Audio;
using Hub.Desktop.Printing;
using Hub.Desktop.Shell;
using Hub.Desktop.Transfers;
using Hub.Desktop.OpenCode;
using Hub.AgentIsolation;

namespace Hub.Desktop.Interop;

public enum DesktopInboundMessageType
{
    Ready,
    ShowNotification,
    SetTheme,
    OpenDownloadedFile,
    PrepareDownloadedFile,
    OpenFileDialog,
    UpdateShellStatus,
    UpdateQuickRoutes,
    PrintCurrentDocument,
    PrintDocument,
    PrintEquipmentQrBatch,
    OpenDownloads,
    OpenDiagnostics,
    CheckForUpdates,
    OpenCurrentInBrowser,
    VncPreflight,
    OpenMailComposeWindow,
    MailComposeWindowCloseResult,
    MailComposeWindowSent,
    OpenWorkspaceWindow,
    ClearNotificationGroup,
    DiagnoseMicrophone,
    OpenMediaSettings,
    UpdateWorkspaceChrome,
    OpenCodeOpen,
    OpenCodeBind,
    OpenCodeClose,
    OpenCodeRevoke,
    OpenCodeApiRequest,
    OpenCodeCancel,
    OpenCodeGrant,
    OpenCodePermissionReply,
    OpenCodeReadSaved,
    OpenCodeInstallOcr,
}

public enum DesktopThemeMode
{
    Light,
    Dark,
    HighContrast,
}

/// <summary>Команды нативной вкладочной полосы второго окна → странице workspace.</summary>
public enum DesktopWorkspaceChromeCommand
{
    Activate,
    Close,
    History,
}

/// <summary>Одна вкладка документа, присланная страницей workspace.</summary>
public sealed record DesktopWorkspaceChromeDocument(string Id, string Title, bool Dirty);

/// <summary>Состояние активного редактора для компактных индикаторов нативной шапки.</summary>
public sealed record DesktopWorkspaceChromeStatus(
    string Save,
    string Phase,
    bool Offline,
    bool Busy,
    long SavedAt,
    int OthersCount,
    IReadOnlyList<string> Others,
    string DocType,
    string Message,
    string Warning);

/// <summary>
/// Снимок вкладочной полосы редактора документов: список вкладок, активная и
/// доступность кнопки «История» (frameReady/online/не заблокировано на стороне веба).
/// Пустой <see cref="DesktopWorkspaceChromeState.Documents"/> — страница ушла с workspace,
/// нативная полоса скрывается.
/// </summary>
public sealed record DesktopWorkspaceChromeState(
    IReadOnlyList<DesktopWorkspaceChromeDocument> Documents,
    string ActiveId,
    bool HistoryEnabled,
    DesktopWorkspaceChromeStatus? Status = null);

public sealed record DesktopNotificationRequest(string Id, string Title, string Body, string Route);
public sealed record DesktopMailComposeWindowCommand(string RequestId, string Route = "", string Status = "");
public sealed record DesktopWorkspaceWindowCommand(string RequestId, string Route);
public sealed record DesktopEquipmentQrPrintCommand(
    string RequestId,
    DesktopEquipmentQrPrintMode Mode);

/// <summary>
/// «Напечатай документ из предпросмотра»: kind=pdf — исходный PDF по blob: URL
/// (нативная печать в отдельном WebView2 либо внешний PDF-просмотрщик);
/// kind=html — готовый print-документ читается из window.__hubPendingPrintHtml.
/// </summary>
public sealed record DesktopDocumentPrintCommand(
    string RequestId,
    string Kind,
    string Url,
    string Title);
public sealed record DesktopOpenFileDialogCommand(
    string RequestId,
    bool Multiple,
    IReadOnlyList<string> Accept,
    string? Title);
public sealed record OpenCodeLifecycleCommand(string RequestId, string InstanceId);
public sealed record OpenCodeAssistantEmployeeContext(
    string Username,
    string DisplayName,
    string Position,
    string Department);
public sealed record OpenCodeAssistantGrantEvidence(
    string Grant,
    string ExpiresAt,
    string DefaultModel,
    IReadOnlyList<string> ModelIds)
{
    /// <summary>Server-approved native attachment capability by bare model alias.</summary>
    public IReadOnlyDictionary<string, bool> ModelAttachments { get; init; } =
        new Dictionary<string, bool>(StringComparer.Ordinal);

    /// <summary>Optional additive employee context supplied by the assistant-grant endpoint.</summary>
    public OpenCodeAssistantEmployeeContext? Employee { get; init; }
}
public sealed record OpenCodeBindCommand(
    string RequestId,
    string InstanceId,
    long HubUserId,
    string HubUsername,
    long? SessionGeneration,
    OpenCodeAssistantGrantEvidence? AssistantGrant = null,
    string? InstallPackage = null);
public sealed record OpenCodeGrantCommand(string RequestId, string InstanceId, string Grant, string ExpiresAt);
public sealed record OpenCodeApiRequestCommand(
    string RequestId,
    string InstanceId,
    string Method,
    string Path,
    IReadOnlyList<KeyValuePair<string, string>> Headers,
    byte[]? Body)
{
    /// <summary>Trusted top-level approve marker for the one-input mail intent; never accepted from frames.</summary>
    public bool MailDraftOnce { get; init; }
}
public sealed record OpenCodeCancelCommand(string RequestId, string InstanceId, string TargetRequestId);
public sealed record OpenCodeReadSavedCommand(string RequestId, string InstanceId, string ReceiptId);
public sealed record OpenCodePermissionReplyCommand(
    string RequestId, string InstanceId, string SessionId, string PermissionRequestId, string Action, string Target, string Decision);

public sealed record DesktopInboundMessage(
    DesktopInboundMessageType Type,
    DesktopNotificationRequest? Notification = null,
    DesktopThemeMode? ThemeMode = null,
    DesktopShellStatus? ShellStatus = null,
    IReadOnlyList<DesktopQuickRoute>? QuickRoutes = null,
    DesktopDownloadedFileAction DownloadedFileAction = DesktopDownloadedFileAction.None,
    string? DownloadedFileName = null,
    string? DownloadedFileDownloadRef = null,
    DesktopMailComposeWindowCommand? MailComposeWindow = null,
    DesktopWorkspaceWindowCommand? WorkspaceWindow = null,
    DesktopEquipmentQrPrintCommand? EquipmentQrPrint = null,
    DesktopDocumentPrintCommand? DocumentPrint = null,
    DesktopOpenFileDialogCommand? OpenFileDialog = null,
    string? NotificationGroup = null,
    string? RequestId = null,
    DesktopMediaSettingsKind? MediaSettings = null,
    DesktopWorkspaceChromeState? WorkspaceChrome = null,
    OpenCodeLifecycleCommand? OpenCodeLifecycle = null,
    OpenCodeBindCommand? OpenCodeBind = null,
    OpenCodeApiRequestCommand? OpenCodeApi = null,
    OpenCodeCancelCommand? OpenCodeCancel = null,
    OpenCodeGrantCommand? OpenCodeGrant = null,
    OpenCodePermissionReplyCommand? OpenCodePermissionReply = null,
    OpenCodeReadSavedCommand? OpenCodeReadSaved = null);

public static class DesktopBridgeProtocol
{
    public const int CurrentVersion = 1;
    public const int MaximumInboundMessageLength = 4096;
    public const int MaximumOpenCodeInboundMessageLength = 96 * 1024;
    public const int MaximumOpenCodePromptMessageLength = 3 * 1024 * 1024;
    /// <summary>Upper bound for the best-effort identity scan of a rejected message.</summary>
    public const int MaximumLenientIdentityScanLength = 256 * 1024;
    public const int MaximumOpenCodeApiBodyBytes = 64 * 1024;
    public const int MaximumOpenCodeResponseChunkBytes = 16 * 1024;
    public const int MaximumSystemLifecycleMessageLength = 512;
    public const int MaximumNotificationIdLength = 128;
    public const int MaximumNotificationTitleLength = 128;
    public const int MaximumNotificationBodyLength = 512;
    public const int MaximumRouteLength = 1024;
    public const int MaximumWindowsUsernameLength = 50;
    public const int MaximumShellCounter = DesktopShellStatus.MaximumCounter;
    public const int MaximumQuickRoutes = 12;
    public const int MaximumQuickRouteIdLength = 32;
    public const int MaximumQuickRouteLabelLength = 48;
    public const int MaximumNotificationGroupLength = 64;
    public const string NotificationClearGroupCapability = "notification-clear-group";
    public const string MicrophoneDiagnosticsCapability = "microphone-diagnostics";
    /// <summary>Окно рисует вкладки документов само — веб-полоса workspace скрывается.</summary>
    public const string WorkspaceChromeCapability = "workspace-chrome";
    public const string WorkspaceChromeStatusCapability = "workspace-chrome-status";
    /// <summary>Хост умеет печатать сам документ (PDF/HTML), а не DOM страницы.</summary>
    public const string DocumentPrintCapability = "print-document";
    public const int MaximumDocumentPrintUrlLength = 2048;
    public const int MaximumDocumentPrintTitleLength = 256;
    public const int MaximumWorkspaceDocuments = 16;
    public const int MaximumWorkspaceDocumentTitleLength = 128;
    private const string ReadyMessageType = "desktop.ready";
    private const string ShowNotificationMessageType = "notification.show";
    private const string ClearNotificationGroupMessageType = "notification.clearGroup";
    private const string SetThemeMessageType = "appearance.theme";
    private const string OpenDownloadedFileMessageType = "file.openDownloaded";
    private const string PrepareDownloadedFileMessageType = "file.prepareDownload";
    private const string OpenFileDialogMessageType = "file.openDialog";
    private const string OpenFileDialogResultMessageType = "file.openDialogResult";
    private const string FileDroppedMessageType = "file.dropped";
    private const string FileSharedMessageType = "file.shared";
    private const string ShellStatusMessageType = "shell.status";
    private const string QuickRoutesMessageType = "shell.quickRoutes";
    private const string PrintCurrentDocumentMessageType = "document.printCurrent";
    private const string DocumentPrintMessageType = "document.print";
    private const string DocumentPrintResultMessageType = "document.printResult";
    private const string EquipmentQrPrintMessageType = "equipmentQr.print";
    private const string EquipmentQrPrintResultMessageType = "equipmentQr.printResult";
    private const string OpenDownloadsMessageType = "desktop.openDownloads";
    private const string OpenDiagnosticsMessageType = "desktop.openDiagnostics";
    private const string CheckForUpdatesMessageType = "desktop.checkForUpdates";
    private const string OpenCurrentInBrowserMessageType = "desktop.openCurrentInBrowser";
    private const string VncPreflightMessageType = "remote.vncPreflight";
    private const string VncPreflightResultMessageType = "remote.vncPreflightResult";
    private const string OpenDownloadedFileResultMessageType = "file.openDownloadedResult";
    private const string PrepareDownloadedFileResultMessageType = "file.prepareDownloadResult";
    private const string HostReadyMessageType = "desktop.hostReady";
    private const string OpenNavigationMessageType = "navigation.open";
    private const string WindowStateMessageType = "desktop.windowState";
    private const string SystemResumeMessageType = "desktop.system.resume";
    private const string SystemNetworkChangedMessageType = "desktop.network.changed";
    private const string CapabilitiesMessageType = "desktop.capabilities";
    private const string OpenCommandPaletteMessageType = "command.openPalette";
    private const string AccessibilityMessageType = "desktop.accessibility";
    private const string MailComposeWindowOpenMessageType = "mail.composeWindow.open";
    private const string MailComposeWindowResultMessageType = "mail.composeWindow.result";
    private const string MailComposeWindowCloseRequestedMessageType = "mail.composeWindow.closeRequested";
    private const string MailComposeWindowCloseResultMessageType = "mail.composeWindow.closeResult";
    private const string MailComposeWindowSentMessageType = "mail.composeWindow.sent";
    private const string MailComposeWindowCompletedMessageType = "mail.composeWindow.completed";
    private const string WorkspaceWindowOpenMessageType = "workspace.window.open";
    private const string WorkspaceWindowResultMessageType = "workspace.window.result";
    private const string WorkspaceChromeMessageType = "workspace.chrome";
    private const string WorkspaceChromeCommandMessageType = "workspace.chrome.command";
    private const string MicrophoneDiagnoseMessageType = "media.microphoneDiagnose";
    private const string MicrophoneDiagnosisMessageType = "media.microphoneDiagnosis";
    private const string OpenMediaSettingsMessageType = "media.openSettings";
    private const string OpenCodeOpenMessageType = "opencode.open";
    private const string OpenCodeBindMessageType = "opencode.bind";
    private const string OpenCodeCloseMessageType = "opencode.close";
    private const string OpenCodeRevokeMessageType = "opencode.revoke";
    private const string OpenCodeApiRequestMessageType = "opencode.apiRequest";
    private const string OpenCodeCancelMessageType = "opencode.cancel";
    private const string OpenCodeGrantMessageType = "opencode.grant";

    public static bool TryParseInbound(string? json, out DesktopInboundMessage message) =>
        TryParseInbound(json, out message, out _);

    /// <summary>
    /// Parses an inbound bridge message. Unknown keys are tolerated everywhere (additive
    /// protocol evolution must not break cross-version desktop/frontend pairs); required keys
    /// must still be present and typed exactly as before. On failure
    /// <paramref name="rejectionReason"/> names the concrete key/type check that failed wherever
    /// the parser can know it — the value is always a static diagnostic string, never
    /// client-controlled content, so it is safe for logs and for the error response contract.
    /// </summary>
    public static bool TryParseInbound(string? json, out DesktopInboundMessage message, out string? rejectionReason)
    {
        message = default!;
        rejectionReason = null;

        if (string.IsNullOrWhiteSpace(json))
        {
            rejectionReason = "message is empty";
            return false;
        }

        if (json.Length > MaximumOpenCodePromptMessageLength)
        {
            rejectionReason = "message exceeds the inbound size limit";
            return false;
        }

        try
        {
            using var document = JsonDocument.Parse(json);
            var root = document.RootElement;

            if (root.ValueKind != JsonValueKind.Object)
            {
                rejectionReason = "root is not a JSON object";
                return false;
            }

            if (!root.TryGetProperty("type", out var typeElement)
                || typeElement.ValueKind != JsonValueKind.String
                || !root.TryGetProperty("version", out var versionElement)
                || versionElement.ValueKind != JsonValueKind.Number
                || !versionElement.TryGetInt32(out var version)
                || version != CurrentVersion)
            {
                rejectionReason = "type/version missing or protocol version unsupported";
                return false;
            }

            if (json.Length > MaximumOpenCodeInboundMessageLength
                && (typeElement.GetString() != OpenCodeApiRequestMessageType
                    || !TryGetBoundedString(root, "method", 8, out var requestMethod)
                    || !TryGetBoundedString(root, "path", 2048, out var requestPath)
                    || !OpenCodeApiPolicy.IsPromptPost(requestMethod, requestPath)))
            {
                rejectionReason = "message exceeds the inbound size limit";
                return false;
            }

            var parsed = typeElement.GetString() switch
            {
                ReadyMessageType => TryParseReady(root, out message),
                ShowNotificationMessageType => TryParseNotification(root, out message),
                ClearNotificationGroupMessageType => TryParseClearNotificationGroup(root, out message),
                SetThemeMessageType => TryParseTheme(root, out message),
                OpenDownloadedFileMessageType => TryParseOpenDownloadedFile(root, out message),
                PrepareDownloadedFileMessageType => TryParsePrepareDownloadedFile(root, out message),
                OpenFileDialogMessageType => TryParseOpenFileDialog(root, out message),
                ShellStatusMessageType => TryParseShellStatus(root, out message),
                QuickRoutesMessageType => TryParseQuickRoutes(root, out message),
                PrintCurrentDocumentMessageType => TryParsePrintCurrentDocument(root, out message),
                DocumentPrintMessageType => TryParseDocumentPrint(root, out message),
                EquipmentQrPrintMessageType => TryParseEquipmentQrPrint(root, out message),
                OpenDownloadsMessageType => TryParseExactCommand(
                    root,
                    DesktopInboundMessageType.OpenDownloads,
                    out message),
                OpenDiagnosticsMessageType => TryParseExactCommand(
                    root,
                    DesktopInboundMessageType.OpenDiagnostics,
                    out message),
                CheckForUpdatesMessageType => TryParseExactCommand(
                    root,
                    DesktopInboundMessageType.CheckForUpdates,
                    out message),
                OpenCurrentInBrowserMessageType => TryParseExactCommand(
                    root,
                    DesktopInboundMessageType.OpenCurrentInBrowser,
                    out message),
                VncPreflightMessageType => TryParseExactCommand(
                    root,
                    DesktopInboundMessageType.VncPreflight,
                    out message),
                MailComposeWindowOpenMessageType => TryParseMailComposeWindowOpen(root, out message),
                WorkspaceWindowOpenMessageType => TryParseWorkspaceWindowOpen(root, out message),
                WorkspaceChromeMessageType => TryParseWorkspaceChrome(root, out message),
                MailComposeWindowCloseResultMessageType => TryParseMailComposeWindowCloseResult(root, out message),
                MailComposeWindowSentMessageType => TryParseExactCommand(
                    root,
                    DesktopInboundMessageType.MailComposeWindowSent,
                    out message),
                MicrophoneDiagnoseMessageType => TryParseMicrophoneDiagnose(root, out message),
                OpenMediaSettingsMessageType => TryParseOpenMediaSettings(root, out message),
                OpenCodeOpenMessageType => TryParseOpenCodeBind(root, DesktopInboundMessageType.OpenCodeOpen, out message, out rejectionReason),
                OpenCodeBindMessageType => TryParseOpenCodeBind(root, DesktopInboundMessageType.OpenCodeBind, out message, out rejectionReason),
                OpenCodeCloseMessageType => TryParseOpenCodeLifecycle(root, DesktopInboundMessageType.OpenCodeClose, out message, out rejectionReason),
                OpenCodeRevokeMessageType => TryParseOpenCodeLifecycle(root, DesktopInboundMessageType.OpenCodeRevoke, out message, out rejectionReason),
                OpenCodeApiRequestMessageType => TryParseOpenCodeApiRequest(root, out message, out rejectionReason),
                OpenCodeCancelMessageType => TryParseOpenCodeCancel(root, out message, out rejectionReason),
                "opencode.permissionReply" => TryParseOpenCodePermissionReply(root, out message, out rejectionReason),
                "opencode.readSaved" => TryParseOpenCodeReadSaved(root, out message),
                OpenCodeGrantMessageType => TryParseOpenCodeGrant(root, DesktopInboundMessageType.OpenCodeGrant, out message, out rejectionReason),
                "opencode.installOcr" => TryParseOpenCodeGrant(root, DesktopInboundMessageType.OpenCodeInstallOcr, out message, out rejectionReason),
                _ => RejectUnknownMessageType(out rejectionReason),
            };
            if (!parsed)
            {
                return false;
            }

            if (json.Length > MaximumInboundMessageLength
                && !typeElement.GetString()!.StartsWith("opencode.", StringComparison.Ordinal))
            {
                rejectionReason = "non-opencode message exceeds the inbound size limit";
                return false;
            }

            return true;
        }
        catch (JsonException)
        {
            rejectionReason = "malformed JSON";
            message = default!;
            return false;
        }
    }

    private static bool RejectUnknownMessageType(out string? rejectionReason)
    {
        rejectionReason = "unknown message type";
        return false;
    }

    /// <summary>
    /// Best-effort recovery of the message identity from a rejected payload. Used only to
    /// terminate a waiting frontend request with a truthful error instead of a handshake
    /// timeout: <paramref name="requestId"/> is reported solely when it passes the strict
    /// request-id charset/length validation, so it is safe to echo into an error response;
    /// <paramref name="messageType"/> is bounded and control-free, so it is safe for logs.
    /// </summary>
    public static bool TryExtractMessageIdentity(string? json, out string? messageType, out string? requestId)
    {
        messageType = null;
        requestId = null;

        if (string.IsNullOrWhiteSpace(json) || json.Length > MaximumLenientIdentityScanLength)
        {
            return false;
        }

        try
        {
            using var document = JsonDocument.Parse(json);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return false;
            }

            var extracted = false;
            if (root.TryGetProperty("type", out var typeElement)
                && typeElement.ValueKind == JsonValueKind.String)
            {
                var candidate = typeElement.GetString() ?? string.Empty;
                if (candidate.Length is > 0 and <= 128 && !candidate.Any(char.IsControl))
                {
                    messageType = candidate;
                    extracted = true;
                }
            }

            if (root.TryGetProperty("requestId", out var requestIdElement)
                && requestIdElement.ValueKind == JsonValueKind.String)
            {
                var candidate = requestIdElement.GetString() ?? string.Empty;
                if (IsValidRequestId(candidate))
                {
                    requestId = candidate;
                    extracted = true;
                }
            }

            return extracted;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    public static string CreateHostReadyMessage(bool notificationsAvailable, string? windowsUsername)
    {
        var normalizedWindowsUsername = NormalizeWindowsUsername(windowsUsername);

        return JsonSerializer.Serialize(new
        {
            type = HostReadyMessageType,
            version = CurrentVersion,
            capabilities = new
            {
                notifications = notificationsAvailable,
            },
            windowsUsername = normalizedWindowsUsername,
        });
    }

    public static string CreateOpenNavigationMessage(string route)
    {
        if (!IsValidInternalRoute(route))
        {
            throw new ArgumentException("Route must be a safe internal path.", nameof(route));
        }

        return JsonSerializer.Serialize(new
        {
            type = OpenNavigationMessageType,
            version = CurrentVersion,
            route,
        });
    }

    public static string CreateNotificationResultMessage(string id, bool accepted) =>
        JsonSerializer.Serialize(new
        {
            type = "notification.result",
            version = CurrentVersion,
            id,
            accepted,
        });

    /// <summary>
    /// Builds the <c>desktop.capabilities</c> message. <c>notification-clear-group</c> is advertised
    /// only when notifications are available (same value as <c>notifications</c> in host-ready).
    /// </summary>
    public static string CreateCapabilitiesMessage(bool notificationsAvailable, bool workspaceChrome = false, bool sharedAssistant = false)
    {
        var capabilities = new List<string>
        {
            "command-palette",
            "desktop-actions",
            "equipment-qr-print",
            "file-actions-v2",
            "file-actions-v3",
            "file-actions-v4",
            "mail-compose-window",
            MicrophoneDiagnosticsCapability,
            DocumentPrintCapability,
        };
        if (notificationsAvailable)
        {
            capabilities.Add(NotificationClearGroupCapability);
        }

        capabilities.AddRange(new[]
        {
            "print",
            "quick-routes",
            "shell-status",
            "vnc-preflight",
            "workspace-window",
        });
        if (workspaceChrome)
        {
            capabilities.Add(WorkspaceChromeCapability);
            capabilities.Add(WorkspaceChromeStatusCapability);
        }

        if (sharedAssistant)
        {
            capabilities.Add("shared-local-assistant");
        }

        return JsonSerializer.Serialize(new
        {
            type = CapabilitiesMessageType,
            version = CurrentVersion,
            capabilities,
        });
    }

    public static string CreateOpenCodeResultMessage(string type, string requestId, string status, string? workingDirectory = null)
    {
        if (!IsValidRequestId(requestId) || status.Length is 0 or > 32)
        {
            throw new ArgumentException("Invalid OpenCode result.", nameof(requestId));
        }

        return JsonSerializer.Serialize(new
        {
            type,
            version = CurrentVersion,
            requestId,
            status,
            workingDirectory,
        });
    }

    public static string CreateOpenCodeResponseStartMessage(
        string requestId,
        int status,
        string? statusText,
        IReadOnlyList<KeyValuePair<string, string>> headers) =>
        JsonSerializer.Serialize(new
        {
            type = "opencode.responseStart",
            version = CurrentVersion,
            requestId,
            status,
            statusText,
            headers = headers.ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.OrdinalIgnoreCase),
        });

    public static string CreateOpenCodeResponseDataMessage(string requestId, ReadOnlySpan<byte> data)
    {
        if (data.Length > MaximumOpenCodeResponseChunkBytes)
        {
            throw new ArgumentOutOfRangeException(nameof(data), "OpenCode response chunks are bounded to 16 KiB.");
        }

        return JsonSerializer.Serialize(new
        {
            type = "opencode.responseData",
            version = CurrentVersion,
            requestId,
            dataBase64 = Convert.ToBase64String(data),
        });
    }

    public static string CreateOpenCodeResponseEndMessage(string requestId) =>
        JsonSerializer.Serialize(new
        {
            type = "opencode.responseEnd",
            version = CurrentVersion,
            requestId,
        });

    public static string CreateOpenCodeErrorMessage(string requestId, string code, string message) =>
        JsonSerializer.Serialize(new
        {
            type = "opencode.error",
            version = CurrentVersion,
            requestId,
            code = string.IsNullOrWhiteSpace(code) ? "relay-error" : code,
            message = string.IsNullOrWhiteSpace(message) ? "The OpenCode relay request failed." : message,
        });

    public static string CreateOpenCommandPaletteMessage() =>
        JsonSerializer.Serialize(new
        {
            type = OpenCommandPaletteMessageType,
            version = CurrentVersion,
        });

    public static string CreateAccessibilityMessage(bool highContrast, bool reducedMotion, string? scheme)
    {
        return JsonSerializer.Serialize(new
        {
            type = AccessibilityMessageType,
            version = CurrentVersion,
            highContrast,
            reducedMotion,
            scheme = string.IsNullOrWhiteSpace(scheme) ? null : scheme,
        });
    }

    public static string CreateWindowStateMessage(bool foreground)
    {
        return JsonSerializer.Serialize(new
        {
            type = WindowStateMessageType,
            version = CurrentVersion,
            foreground,
        });
    }

    public static string CreateSystemLifecycleMessage(DesktopSystemLifecycleMessage message)
    {
        ArgumentNullException.ThrowIfNull(message);
        if (message.Generation < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(message), "Generation must be a positive integer.");
        }

        var occurredUtc = message.OccurredUtc.ToUniversalTime()
            .ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);
        var json = message.Kind switch
        {
            DesktopSystemLifecycleKind.Resume => JsonSerializer.Serialize(new
            {
                type = SystemResumeMessageType,
                version = CurrentVersion,
                generation = message.Generation,
                occurredUtc,
            }),
            DesktopSystemLifecycleKind.NetworkChanged when message.NetworkAvailable is bool available =>
                JsonSerializer.Serialize(new
                {
                    type = SystemNetworkChangedMessageType,
                    version = CurrentVersion,
                    generation = message.Generation,
                    available,
                    occurredUtc,
                }),
            _ => throw new ArgumentOutOfRangeException(nameof(message), "Unsupported system lifecycle message."),
        };

        if (json.Length > MaximumSystemLifecycleMessageLength)
        {
            throw new InvalidOperationException("System lifecycle message exceeds the size limit.");
        }

        return json;
    }

    public static string CreateOpenDownloadedFileResultMessage(bool accepted)
    {
        return JsonSerializer.Serialize(new
        {
            type = OpenDownloadedFileResultMessageType,
            version = CurrentVersion,
            status = accepted ? "accepted" : "busy",
        });
    }

    public static string CreatePrepareDownloadedFileResultMessage(
        DesktopDownloadedFileAction action,
        bool accepted)
    {
        if (action == DesktopDownloadedFileAction.None)
        {
            throw new ArgumentOutOfRangeException(nameof(action));
        }

        return JsonSerializer.Serialize(new
        {
            type = PrepareDownloadedFileResultMessageType,
            version = CurrentVersion,
            action = FormatDownloadedFileAction(action),
            status = accepted ? "accepted" : "busy",
        });
    }

    public static string CreateOpenFileDialogResultMessage(
        string requestId,
        IReadOnlyList<string> paths)
    {
        if (!IsValidRequestId(requestId))
        {
            throw new ArgumentException("Invalid request id.", nameof(requestId));
        }

        return JsonSerializer.Serialize(new
        {
            type = OpenFileDialogResultMessageType,
            version = CurrentVersion,
            requestId,
            paths,
            cancelled = paths.Count == 0,
        });
    }

    public static string CreateFileDroppedMessage(IReadOnlyList<DesktopSharedFileDescriptor> files)
    {
        return JsonSerializer.Serialize(new
        {
            type = FileDroppedMessageType,
            version = CurrentVersion,
            files = files.Take(100).Select(SerializeSharedFile),
        });
    }

    public static string CreateFileSharedMessage(IReadOnlyList<DesktopSharedFileDescriptor> files)
    {
        return JsonSerializer.Serialize(new
        {
            type = FileSharedMessageType,
            version = CurrentVersion,
            files = files.Take(100).Select(SerializeSharedFile),
        });
    }

    private static object SerializeSharedFile(DesktopSharedFileDescriptor file)
    {
        return new
        {
            name = file.Name,
            size = file.Size,
            url = file.Url,
            relativePath = file.RelativePath,
        };
    }

    public static string CreateVncPreflightResultMessage(bool available)
    {
        return JsonSerializer.Serialize(new
        {
            type = VncPreflightResultMessageType,
            version = CurrentVersion,
            status = available ? "available" : "missing",
        });
    }

    public static string CreateEquipmentQrPrintResultMessage(
        string requestId,
        DesktopEquipmentQrPrintStatus status)
    {
        if (!IsValidRequestId(requestId))
        {
            throw new ArgumentException("Request id is invalid.", nameof(requestId));
        }

        return JsonSerializer.Serialize(new
        {
            type = EquipmentQrPrintResultMessageType,
            version = CurrentVersion,
            requestId,
            status = status switch
            {
                DesktopEquipmentQrPrintStatus.Succeeded => "succeeded",
                DesktopEquipmentQrPrintStatus.DialogOpened => "dialog-opened",
                _ => "failed",
            },
        });
    }

    public static string CreateWorkspaceWindowResultMessage(string requestId, string status)
    {
        if (!IsValidRequestId(requestId) || status is not ("opened" or "activated" or "failed"))
        {
            throw new ArgumentException("Invalid workspace window result.");
        }
        return JsonSerializer.Serialize(new
        {
            type = WorkspaceWindowResultMessageType,
            version = CurrentVersion,
            requestId,
            status,
        });
    }

    /// <summary>
    /// Сообщение нативной полосы → странице workspace: activate/close несут id вкладки,
    /// history идёт без id (действует на активный документ).
    /// </summary>
    public static string CreateWorkspaceChromeCommandMessage(
        DesktopWorkspaceChromeCommand command,
        string? id)
    {
        if (command is DesktopWorkspaceChromeCommand.History)
        {
            return JsonSerializer.Serialize(new
            {
                type = WorkspaceChromeCommandMessageType,
                version = CurrentVersion,
                command = "history",
            });
        }

        if (string.IsNullOrEmpty(id) || !IsValidWorkspaceDocumentId(id))
        {
            throw new ArgumentException("Invalid workspace document id.", nameof(id));
        }

        return JsonSerializer.Serialize(new
        {
            type = WorkspaceChromeCommandMessageType,
            version = CurrentVersion,
            command = command == DesktopWorkspaceChromeCommand.Activate ? "activate" : "close",
            id,
        });
    }

    public static string CreateMailComposeWindowResultMessage(string requestId, string status)
    {
        if (!IsValidRequestId(requestId)
            || status is not ("opened" or "activated" or "busy" or "failed"))
        {
            throw new ArgumentException("Invalid compose window result.");
        }
        return JsonSerializer.Serialize(new
        {
            type = MailComposeWindowResultMessageType,
            version = CurrentVersion,
            requestId,
            status,
        });
    }

    public static string CreateMailComposeWindowCloseRequestedMessage(string requestId)
    {
        if (!IsValidRequestId(requestId))
        {
            throw new ArgumentException("Invalid compose close request id.", nameof(requestId));
        }
        return JsonSerializer.Serialize(new
        {
            type = MailComposeWindowCloseRequestedMessageType,
            version = CurrentVersion,
            requestId,
        });
    }

    public static string CreateMailComposeWindowCompletedMessage() =>
        JsonSerializer.Serialize(new
        {
            type = MailComposeWindowCompletedMessageType,
            version = CurrentVersion,
        });

    /// <summary>
    /// Builds <c>media.microphoneDiagnosis</c>. A null diagnosis (timeout or COM
    /// failure) is reported as <c>status: "failed"</c> without details.
    /// </summary>
    public static string CreateMicrophoneDiagnosisMessage(
        string requestId,
        DesktopMicrophoneDiagnosis? diagnosis)
    {
        if (!IsValidRequestId(requestId))
        {
            throw new ArgumentException("Invalid request id.", nameof(requestId));
        }

        return JsonSerializer.Serialize(new
        {
            type = MicrophoneDiagnosisMessageType,
            version = CurrentVersion,
            requestId,
            status = diagnosis is null ? "failed" : "completed",
            diagnosis = diagnosis is null ? null : SerializeMicrophoneDiagnosis(diagnosis),
        });
    }

    private static object SerializeMicrophoneDiagnosis(DesktopMicrophoneDiagnosis diagnosis)
    {
        return new
        {
            reason = ToCamelCase(diagnosis.Reason.ToString()),
            probe = ToCamelCase(diagnosis.Probe.ToString()),
            probeHresult = diagnosis.ProbeHresult is int hresult
                ? "0x" + hresult.ToString("X8", CultureInfo.InvariantCulture)
                : null,
            devices = diagnosis.Devices
                .Take(WindowsMicrophoneDiagnostics.MaximumDevices)
                .Select(SerializeMicrophoneDevice),
            defaultConsole = diagnosis.DefaultConsole is null
                ? null
                : SerializeMicrophoneDevice(diagnosis.DefaultConsole),
            defaultCommunications = diagnosis.DefaultCommunications is null
                ? null
                : SerializeMicrophoneDevice(diagnosis.DefaultCommunications),
            consent = new
            {
                user = diagnosis.Consent.User,
                userNonPackaged = diagnosis.Consent.UserNonPackaged,
                machine = diagnosis.Consent.Machine,
                policy = diagnosis.Consent.Policy,
            },
            apps = diagnosis.Apps.Take(4).Select(app => new
            {
                name = app.Name,
                user = app.User,
                machine = app.Machine,
            }),
            site = diagnosis.Site is null
                ? null
                : new
                {
                    microphone = diagnosis.Site.Microphone,
                    camera = diagnosis.Site.Camera,
                    repaired = diagnosis.Site.Repaired,
                },
        };
    }

    private static object SerializeMicrophoneDevice(DesktopMicrophoneDevice device) => new
    {
        id = device.Id,
        name = device.Name,
        state = device.State,
    };

    private static string ToCamelCase(string value) =>
        string.IsNullOrEmpty(value) ? value : char.ToLowerInvariant(value[0]) + value[1..];

    private static bool TryParseMicrophoneDiagnose(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "requestId")
            || !TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !IsValidRequestId(requestId))
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.DiagnoseMicrophone,
            RequestId: requestId);
        return true;
    }

    private static bool TryParseOpenMediaSettings(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "kind")
            || !TryGetBoundedString(root, "kind", 32, out var rawKind)
            || !DesktopMediaSettings.TryParseKind(rawKind, out var kind))
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenMediaSettings,
            MediaSettings: kind);
        return true;
    }

    private static bool TryParseReady(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version"))
        {
            return false;
        }

        message = new DesktopInboundMessage(DesktopInboundMessageType.Ready);
        return true;
    }

    private static bool TryParseWorkspaceWindowOpen(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "requestId", "route")
            || !TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !TryGetBoundedString(root, "route", MaximumRouteLength, out var route)
            || !IsValidRequestId(requestId)
            || !IsValidWorkspaceEditorRoute(route))
        {
            return false;
        }
        message = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenWorkspaceWindow,
            WorkspaceWindow: new DesktopWorkspaceWindowCommand(requestId, route));
        return true;
    }

    private static bool TryParseWorkspaceChrome(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        // Необязательный блок status разбирается строго, когда присутствует; неизвестные
        // ключи верхнего уровня игнорируются, как и везде во входящих сообщениях.
        var hasStatusShape = root.TryGetProperty("status", out _);
        if (!HasRequiredProperties(root, "type", "version", "documents", "activeId", "history")
            || !root.TryGetProperty("documents", out var documentsElement)
            || documentsElement.ValueKind != JsonValueKind.Array
            || documentsElement.GetArrayLength() > MaximumWorkspaceDocuments
            || !root.TryGetProperty("activeId", out var activeIdElement)
            || activeIdElement.ValueKind != JsonValueKind.String
            || !TryGetBoolean(root, "history", out var historyEnabled))
        {
            return false;
        }

        var activeId = activeIdElement.GetString() ?? string.Empty;
        if (activeId.Length > 64 || activeId.Any(char.IsControl)
            || (activeId.Length > 0 && !IsValidWorkspaceDocumentId(activeId)))
        {
            return false;
        }

        var documents = new List<DesktopWorkspaceChromeDocument>(documentsElement.GetArrayLength());
        var documentIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var documentElement in documentsElement.EnumerateArray())
        {
            if (documentElement.ValueKind != JsonValueKind.Object
                || !HasRequiredProperties(documentElement, "id", "title", "dirty")
                || !TryGetBoundedString(documentElement, "id", 64, out var id)
                || !IsValidWorkspaceDocumentId(id)
                || !TryGetWorkspaceDocumentTitle(documentElement, out var title)
                || !TryGetBoolean(documentElement, "dirty", out var dirty)
                || !documentIds.Add(id))
            {
                return false;
            }

            documents.Add(new DesktopWorkspaceChromeDocument(id, title, dirty));
        }

        // Активная вкладка обязана ссылаться на существующий документ (или быть пустой).
        if (activeId.Length > 0 && !documentIds.Contains(activeId))
        {
            return false;
        }

        DesktopWorkspaceChromeStatus? status = null;
        if (hasStatusShape && !TryParseWorkspaceChromeStatus(root, out status))
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.UpdateWorkspaceChrome,
            WorkspaceChrome: new DesktopWorkspaceChromeState(documents, activeId, historyEnabled, status));
        return true;
    }

    private static bool TryParseWorkspaceChromeStatus(JsonElement root, out DesktopWorkspaceChromeStatus? status)
    {
        status = null;
        if (!root.TryGetProperty("status", out var element)
            || element.ValueKind != JsonValueKind.Object
            || !HasRequiredProperties(element, "save", "phase", "offline", "busy", "savedAt", "othersCount", "others", "docType", "message", "warning")
            || !TryGetOptionalString(element, "save", 16, out var save)
            || save is not ("clean" or "dirty" or "submitted")
            || !TryGetOptionalString(element, "phase", 32, out var phase)
            || phase is null
            || !TryGetBoolean(element, "offline", out var offline)
            || !TryGetBoolean(element, "busy", out var busy)
            || !element.TryGetProperty("savedAt", out var savedAtElement)
            || savedAtElement.ValueKind != JsonValueKind.Number
            || !savedAtElement.TryGetInt64(out var savedAt)
            || savedAt < 0
            || !element.TryGetProperty("othersCount", out var othersCountElement)
            || othersCountElement.ValueKind != JsonValueKind.Number
            || !othersCountElement.TryGetInt32(out var othersCount)
            || othersCount < 0
            || othersCount > 200
            || !TryGetOptionalStringArray(element, "others", 8, 120, out var others)
            || !TryGetOptionalString(element, "docType", 16, out var docType)
            || docType is null
            || !TryGetOptionalString(element, "message", 240, out var messageText)
            || messageText is null
            || !TryGetOptionalString(element, "warning", 240, out var warning)
            || warning is null)
        {
            return false;
        }

        status = new DesktopWorkspaceChromeStatus(
            save,
            phase,
            offline,
            busy,
            savedAt,
            othersCount,
            others,
            docType,
            messageText,
            warning);
        return true;
    }

    /// <summary>Заголовок вкладки — строка (может быть пустой до первого rename), без control-символов.</summary>
    private static bool TryGetWorkspaceDocumentTitle(JsonElement root, out string title)
    {
        title = string.Empty;
        if (!root.TryGetProperty("title", out var element) || element.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        var text = element.GetString() ?? string.Empty;
        if (text.Length > MaximumWorkspaceDocumentTitleLength || text.Any(char.IsControl))
        {
            return false;
        }

        title = text;
        return true;
    }

    private static bool IsValidWorkspaceDocumentId(string value) =>
        value.Length is > 0 and <= 64
        && value.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_');

    private static bool TryParseMailComposeWindowOpen(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "requestId", "route")
            || !TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !TryGetBoundedString(root, "route", MaximumRouteLength, out var route)
            || !IsValidRequestId(requestId)
            || !IsValidMailComposeRoute(route))
        {
            return false;
        }
        message = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenMailComposeWindow,
            MailComposeWindow: new DesktopMailComposeWindowCommand(requestId, route));
        return true;
    }

    private static bool TryParseMailComposeWindowCloseResult(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "requestId", "status")
            || !TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !TryGetBoundedString(root, "status", 8, out var status)
            || !IsValidRequestId(requestId)
            || status is not ("saved" or "failed"))
        {
            return false;
        }
        message = new DesktopInboundMessage(
            DesktopInboundMessageType.MailComposeWindowCloseResult,
            MailComposeWindow: new DesktopMailComposeWindowCommand(requestId, Status: status));
        return true;
    }

    private static bool TryParseNotification(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "id", "title", "body", "route")
            || !TryGetBoundedString(root, "id", MaximumNotificationIdLength, out var id)
            || !TryGetBoundedString(root, "title", MaximumNotificationTitleLength, out var title)
            || !TryGetBoundedString(root, "body", MaximumNotificationBodyLength, out var body)
            || !TryGetBoundedString(root, "route", MaximumRouteLength, out var route)
            || !IsValidNotificationId(id)
            || !IsValidInternalRoute(route))
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.ShowNotification,
            new DesktopNotificationRequest(id, title, body, route));
        return true;
    }

    private static bool TryParseClearNotificationGroup(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "group")
            || !TryGetBoundedString(root, "group", MaximumNotificationGroupLength, out var group)
            || !IsValidNotificationGroup(group))
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.ClearNotificationGroup,
            NotificationGroup: group);
        return true;
    }

    /// <summary>
    /// Accepts <c>chat:&lt;id&gt;</c> / <c>task:&lt;id&gt;</c> with id of 1..59 chars
    /// <c>[A-Za-z0-9._:-]</c>, so the whole group never exceeds 64 characters.
    /// </summary>
    public static bool IsValidNotificationGroup([NotNullWhen(true)] string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > MaximumNotificationGroupLength)
        {
            return false;
        }

        string id;
        if (value.StartsWith("chat:", StringComparison.Ordinal))
        {
            id = value["chat:".Length..];
        }
        else if (value.StartsWith("task:", StringComparison.Ordinal))
        {
            id = value["task:".Length..];
        }
        else
        {
            return false;
        }

        return id.Length is >= 1 and <= 59
            && id.All(character =>
                char.IsAsciiLetterOrDigit(character)
                || character is '.' or '_' or ':' or '-');
    }

    private static bool TryParseTheme(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "mode")
            || !TryGetBoundedString(root, "mode", 15, out var mode))
        {
            return false;
        }

        var themeMode = mode switch
        {
            "light" => DesktopThemeMode.Light,
            "dark" => DesktopThemeMode.Dark,
            "high-contrast" => DesktopThemeMode.HighContrast,
            _ => (DesktopThemeMode?)null,
        };
        if (themeMode is null)
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.SetTheme,
            ThemeMode: themeMode);
        return true;
    }

    private static bool TryParseOpenDownloadedFile(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version"))
        {
            return false;
        }

        message = new DesktopInboundMessage(DesktopInboundMessageType.OpenDownloadedFile);
        return true;
    }

    private static bool TryParsePrepareDownloadedFile(
        JsonElement root,
        out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "action")
            || !TryGetBoundedString(root, "action", 8, out var actionText))
        {
            return false;
        }

        string? fileName = null;
        if (root.TryGetProperty("fileName", out var fileNameElement)
            && fileNameElement.ValueKind == JsonValueKind.String)
        {
            var candidate = fileNameElement.GetString();
            if (!string.IsNullOrWhiteSpace(candidate) && candidate.Trim().Length <= 260)
            {
                fileName = candidate.Trim();
            }
        }

        string? downloadRef = null;
        if (root.TryGetProperty("downloadRef", out var downloadRefElement)
            && downloadRefElement.ValueKind == JsonValueKind.String)
        {
            var candidate = downloadRefElement.GetString();
            if (!string.IsNullOrWhiteSpace(candidate) && candidate.Trim().Length <= 128)
            {
                downloadRef = candidate.Trim();
            }
        }

        var action = actionText switch
        {
            "open" => DesktopDownloadedFileAction.Open,
            "print" => DesktopDownloadedFileAction.Print,
            "copy" => DesktopDownloadedFileAction.Copy,
            "saveAs" => DesktopDownloadedFileAction.SaveAs,
            _ => DesktopDownloadedFileAction.None,
        };
        if (action == DesktopDownloadedFileAction.None)
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.PrepareDownloadedFile,
            DownloadedFileAction: action,
            DownloadedFileName: fileName,
            DownloadedFileDownloadRef: downloadRef);
        return true;
    }

    private static bool TryParseOpenFileDialog(
        JsonElement root,
        out DesktopInboundMessage message)
    {
        message = default!;
        if (!TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !IsValidRequestId(requestId)
            || !TryGetOptionalStringArray(root, "accept", 32, 256, out var accept)
            || !TryGetOptionalString(root, "title", 128, out var title))
        {
            return false;
        }

        var multiple = TryGetBoolean(root, "multiple", out var multipleValue) && multipleValue;
        message = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenFileDialog,
            OpenFileDialog: new DesktopOpenFileDialogCommand(requestId, multiple, accept, title));
        return true;
    }

    private static bool TryParseShellStatus(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(
                root,
                "type",
                "version",
                "authenticated",
                "online",
                "unread_total",
                "chat_unread",
                "mail_unread",
                "tasks_attention")
            || !TryGetBoolean(root, "authenticated", out var authenticated)
            || !TryGetBoolean(root, "online", out var online)
            || !TryGetShellCounter(root, "unread_total", out var unreadTotal)
            || !TryGetShellCounter(root, "chat_unread", out var chatUnread)
            || !TryGetShellCounter(root, "mail_unread", out var mailUnread)
            || !TryGetShellCounter(root, "tasks_attention", out var tasksAttention))
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.UpdateShellStatus,
            ShellStatus: new DesktopShellStatus(
                authenticated,
                online,
                unreadTotal,
                chatUnread,
                mailUnread,
                tasksAttention));
        return true;
    }

    private static bool TryParseQuickRoutes(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "routes")
            || !root.TryGetProperty("routes", out var routesElement)
            || routesElement.ValueKind != JsonValueKind.Array
            || routesElement.GetArrayLength() > MaximumQuickRoutes)
        {
            return false;
        }

        var routes = new List<DesktopQuickRoute>(routesElement.GetArrayLength());
        var routeIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var routeElement in routesElement.EnumerateArray())
        {
            if (routeElement.ValueKind != JsonValueKind.Object
                || !HasRequiredProperties(routeElement, "id", "label", "route", "badge")
                || !TryGetBoundedString(routeElement, "id", MaximumQuickRouteIdLength, out var id)
                || !TryGetBoundedString(routeElement, "label", MaximumQuickRouteLabelLength, out var label)
                || !TryGetBoundedString(routeElement, "route", MaximumRouteLength, out var route)
                || !TryGetShellCounter(routeElement, "badge", out var badge)
                || !IsValidQuickRouteId(id)
                || !IsValidInternalRoute(route)
                || !routeIds.Add(id))
            {
                return false;
            }

            routes.Add(new DesktopQuickRoute(id, label, route, badge));
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.UpdateQuickRoutes,
            QuickRoutes: routes);
        return true;
    }

    private static bool TryParsePrintCurrentDocument(
        JsonElement root,
        out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version"))
        {
            return false;
        }

        message = new DesktopInboundMessage(DesktopInboundMessageType.PrintCurrentDocument);
        return true;
    }

    private static bool TryParseEquipmentQrPrint(
        JsonElement root,
        out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "requestId", "mode")
            || !TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !IsValidRequestId(requestId)
            || !TryGetBoundedString(root, "mode", 16, out var rawMode))
        {
            return false;
        }

        var mode = rawMode switch
        {
            "quick" => DesktopEquipmentQrPrintMode.Quick,
            "dialog" => DesktopEquipmentQrPrintMode.Dialog,
            _ => (DesktopEquipmentQrPrintMode?)null,
        };
        if (mode is null)
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.PrintEquipmentQrBatch,
            EquipmentQrPrint: new DesktopEquipmentQrPrintCommand(requestId, mode.Value));
        return true;
    }

    private static bool TryParseDocumentPrint(
        JsonElement root,
        out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version", "requestId", "kind", "url", "title")
            || !TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !IsValidRequestId(requestId)
            || !TryGetBoundedString(root, "kind", 8, out var kind)
            || kind is not ("pdf" or "html")
            || !TryGetBoundedString(root, "title", MaximumDocumentPrintTitleLength, out var title))
        {
            return false;
        }

        // url обязателен для kind=pdf и пуст для kind=html — читаем отдельно.
        var url = string.Empty;
        if (!root.TryGetProperty("url", out var urlElement)
            || urlElement.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        url = urlElement.GetString() ?? string.Empty;
        if (url.Length > MaximumDocumentPrintUrlLength)
        {
            return false;
        }

        // kind=pdf печатает только blob: object URL того же документа
        // (выданный предпросмотром); kind=html источник не несёт.
        if (kind == "pdf" ? !url.StartsWith("blob:", StringComparison.Ordinal) : url.Length != 0)
        {
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.PrintDocument,
            DocumentPrint: new DesktopDocumentPrintCommand(requestId, kind, url, title));
        return true;
    }

    /// <summary>document.printResult — финальный статус: диалог печати или внешний просмотрщик.</summary>
    public static string CreateDocumentPrintResultMessage(string requestId, string status)
    {
        if (!IsValidRequestId(requestId)
            || status is not ("dialog-opened" or "external-opened" or "failed" or "too-large" or "unavailable"))
        {
            throw new ArgumentException("Invalid document print result.", nameof(status));
        }

        return JsonSerializer.Serialize(new
        {
            type = DocumentPrintResultMessageType,
            version = CurrentVersion,
            requestId,
            status,
        });
    }

    private static bool TryParseOpenCodeLifecycle(
        JsonElement root,
        DesktopInboundMessageType type,
        out DesktopInboundMessage message,
        out string? rejectionReason)
    {
        message = default!;
        rejectionReason = null;
        if (!HasRequiredProperties(root, "type", "version", "requestId", "instanceId"))
        {
            rejectionReason = "missing required key (type/version/requestId/instanceId)";
            return false;
        }

        if (!TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !IsValidRequestId(requestId))
        {
            rejectionReason = "requestId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "instanceId", 64, out var instanceId)
            || !IsValidOpenCodeInstanceId(instanceId))
        {
            rejectionReason = "instanceId is missing, oversized or has invalid characters";
            return false;
        }

        message = new DesktopInboundMessage(type, OpenCodeLifecycle: new OpenCodeLifecycleCommand(requestId, instanceId), RequestId: requestId);
        return true;
    }

    private static bool TryParseOpenCodeBind(
        JsonElement root,
        DesktopInboundMessageType type,
        out DesktopInboundMessage message,
        out string? rejectionReason)
    {
        message = default!;
        rejectionReason = null;
        // Неизвестные ключи верхнего уровня и внутри user игнорируются: именно аддитивные
        // расширения этого сообщения (блок employee в assistantGrant) ломали кросс-версионные
        // пары фронтенд/desktop при прежней точной проверке ключей.
        if (!HasRequiredProperties(root, "type", "version", "requestId", "instanceId", "user"))
        {
            rejectionReason = "missing required key (type/version/requestId/instanceId/user)";
            return false;
        }

        if (!TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !IsValidRequestId(requestId))
        {
            rejectionReason = "requestId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "instanceId", 64, out var instanceId)
            || !IsValidOpenCodeInstanceId(instanceId))
        {
            rejectionReason = "instanceId is missing, oversized or has invalid characters";
            return false;
        }

        if (!root.TryGetProperty("user", out var user)
            || user.ValueKind != JsonValueKind.Object)
        {
            rejectionReason = "user is missing or is not an object";
            return false;
        }

        if (!HasRequiredProperties(user, "hubUserId", "hubUsername"))
        {
            rejectionReason = "user is missing hubUserId or hubUsername";
            return false;
        }

        if (!user.TryGetProperty("hubUserId", out var userIdElement)
            || userIdElement.ValueKind != JsonValueKind.Number
            || !userIdElement.TryGetInt64(out var hubUserId)
            || hubUserId <= 0)
        {
            rejectionReason = "user.hubUserId is not a positive integer";
            return false;
        }

        if (!user.TryGetProperty("hubUsername", out var usernameElement)
            || usernameElement.ValueKind != JsonValueKind.String)
        {
            rejectionReason = "user.hubUsername is not a string";
            return false;
        }

        var username = usernameElement.GetString() ?? string.Empty;
        long? generation = null;
        if (user.TryGetProperty("sessionGeneration", out var generationElement))
        {
            if (generationElement.ValueKind == JsonValueKind.Null)
            {
                generation = null;
            }
            else if (generationElement.ValueKind == JsonValueKind.Number
                && generationElement.TryGetInt64(out var parsedGeneration)
                && parsedGeneration >= 0)
            {
                generation = parsedGeneration;
            }
            else
            {
                rejectionReason = "user.sessionGeneration is not null or a non-negative integer";
                return false;
            }
        }

        if (username.Length is 0 or > 128 || username.Any(char.IsControl))
        {
            rejectionReason = "user.hubUsername is empty, oversized or has control characters";
            return false;
        }

        OpenCodeAssistantGrantEvidence? assistantGrant = null;
        if (root.TryGetProperty("assistantGrant", out var assistantGrantElement)
            && !TryParseAssistantGrantEvidence(assistantGrantElement, out assistantGrant, out rejectionReason))
        {
            return false;
        }

        string? installPackage = null;
        if (root.TryGetProperty("installPackage", out var component))
        {
            if (type != DesktopInboundMessageType.OpenCodeOpen || assistantGrant is null ||
                component.ValueKind != JsonValueKind.String || component.GetString() is not ("agent" or "ocr"))
            {
                rejectionReason = "Invalid assistant component request";
                return false;
            }
            installPackage = component.GetString();
        }

        message = new DesktopInboundMessage(
            type,
            OpenCodeBind: new OpenCodeBindCommand(requestId, instanceId, hubUserId, username, generation, assistantGrant, installPackage),
            RequestId: requestId);
        return true;
    }

    private static bool TryParseAssistantGrantEvidence(
        JsonElement element,
        out OpenCodeAssistantGrantEvidence? evidence,
        out string? rejectionReason)
    {
        evidence = null;
        rejectionReason = null;
        if (element.ValueKind != JsonValueKind.Object)
        {
            rejectionReason = "assistantGrant is not an object";
            return false;
        }

        if (!HasRequiredProperties(element, "grant", "expiresAt", "profile"))
        {
            rejectionReason = "assistantGrant is missing grant/expiresAt/profile";
            return false;
        }

        if (!TryGetBoundedString(element, "grant", 2048, out var grant)
            || !IsValidAssistantGrant(grant))
        {
            rejectionReason = "assistantGrant.grant is missing or has an invalid format";
            return false;
        }

        if (!TryGetBoundedString(element, "expiresAt", 64, out var expiresAt)
            || !DateTimeOffset.TryParse(expiresAt, CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind, out _))
        {
            rejectionReason = "assistantGrant.expiresAt is missing or unparseable";
            return false;
        }

        if (!element.TryGetProperty("profile", out var profile)
            || profile.ValueKind != JsonValueKind.Object)
        {
            rejectionReason = "assistantGrant.profile is missing or is not an object";
            return false;
        }

        if (!HasRequiredProperties(profile, "version", "provider_id", "default_model", "models", "limits"))
        {
            rejectionReason = "assistantGrant.profile is missing version/provider_id/default_model/models/limits";
            return false;
        }

        if (!profile.TryGetProperty("version", out var versionElement)
            || versionElement.ValueKind != JsonValueKind.Number
            || !versionElement.TryGetInt32(out var profileVersion)
            || profileVersion != 1)
        {
            rejectionReason = "assistantGrant.profile.version is missing or unsupported";
            return false;
        }

        if (!profile.TryGetProperty("provider_id", out var providerElement)
            || providerElement.ValueKind != JsonValueKind.String
            || providerElement.GetString() != "hub")
        {
            rejectionReason = "assistantGrant.profile.provider_id is not \"hub\"";
            return false;
        }

        if (!TryGetBoundedString(profile, "default_model", 32, out var defaultModel)
            || !IsValidAssistantModelId(defaultModel))
        {
            rejectionReason = "assistantGrant.profile.default_model is missing or not an approved model alias";
            return false;
        }

        if (!profile.TryGetProperty("models", out var modelsElement)
            || modelsElement.ValueKind != JsonValueKind.Array)
        {
            rejectionReason = "assistantGrant.profile.models is missing or is not an array";
            return false;
        }

        if (!profile.TryGetProperty("limits", out var limitsElement)
            || limitsElement.ValueKind != JsonValueKind.Object)
        {
            rejectionReason = "assistantGrant.profile.limits is missing or is not an object";
            return false;
        }

        if (!HasRequiredProperties(limitsElement, "max_request_bytes", "grant_ttl_seconds"))
        {
            rejectionReason = "assistantGrant.profile.limits is missing max_request_bytes or grant_ttl_seconds";
            return false;
        }

        if (!TryGetPositiveBoundedInt(limitsElement, "max_request_bytes", 32 * 1024 * 1024))
        {
            rejectionReason = "assistantGrant.profile.limits.max_request_bytes is out of range";
            return false;
        }

        if (!TryGetPositiveBoundedInt(limitsElement, "grant_ttl_seconds", 24 * 60 * 60))
        {
            rejectionReason = "assistantGrant.profile.limits.grant_ttl_seconds is out of range";
            return false;
        }

        var modelIds = new List<string>();
        var modelAttachments = new Dictionary<string, bool>(StringComparer.Ordinal);
        var modelCount = 0;
        foreach (var modelElement in modelsElement.EnumerateArray())
        {
            modelCount++;
            if (modelCount > 4
                || modelElement.ValueKind != JsonValueKind.Object
                || !HasRequiredProperties(modelElement, "id", "name", "tool_call", "attachment", "context_window", "max_output_tokens"))
            {
                rejectionReason = "assistantGrant.profile.models entry is not a complete model object";
                return false;
            }

            if (!TryGetBoundedString(modelElement, "id", 32, out var modelId)
                || !IsValidAssistantModelId(modelId)
                || modelIds.Contains(modelId, StringComparer.Ordinal))
            {
                rejectionReason = "assistantGrant.profile.models entry id is missing, unknown or duplicated";
                return false;
            }

            if (!TryGetBoundedString(modelElement, "name", 128, out _)
                || !TryGetBoolean(modelElement, "tool_call", out _)
                || !TryGetBoolean(modelElement, "attachment", out var attachment)
                || !TryGetPositiveBoundedInt(modelElement, "max_output_tokens", 64_000))
            {
                rejectionReason = "assistantGrant.profile.models entry has invalid name/tool_call/attachment/max_output_tokens";
                return false;
            }

            if (!modelElement.TryGetProperty("context_window", out var contextWindow)
                || (contextWindow.ValueKind != JsonValueKind.Null
                    && (contextWindow.ValueKind != JsonValueKind.Number
                        || !contextWindow.TryGetInt32(out var contextSize)
                        || contextSize <= 0
                        || contextSize > 4_000_000)))
            {
                rejectionReason = "assistantGrant.profile.models entry context_window is out of range";
                return false;
            }

            modelIds.Add(modelId);
            modelAttachments[modelId] = attachment;
        }

        if (modelIds.Count == 0 || !modelIds.Contains(defaultModel, StringComparer.Ordinal))
        {
            rejectionReason = "assistantGrant.profile.models is empty or does not contain default_model";
            return false;
        }

        OpenCodeAssistantEmployeeContext? employee = null;
        if (element.TryGetProperty("employee", out var employeeElement))
        {
            if (employeeElement.ValueKind != JsonValueKind.Object
                || !HasRequiredProperties(employeeElement, "username", "display_name", "position", "department"))
            {
                rejectionReason = "assistantGrant.employee is not a complete employee object";
                return false;
            }

            if (!TryGetBoundedString(employeeElement, "username", 128, out var employeeUsername)
                || !TryGetBoundedString(employeeElement, "display_name", 256, out var employeeDisplayName)
                || !TryGetOptionalString(employeeElement, "position", 256, out var employeePosition)
                || !TryGetOptionalString(employeeElement, "department", 256, out var employeeDepartment))
            {
                rejectionReason = "assistantGrant.employee has invalid username/display_name/position/department";
                return false;
            }

            employee = new OpenCodeAssistantEmployeeContext(
                employeeUsername,
                employeeDisplayName,
                employeePosition ?? string.Empty,
                employeeDepartment ?? string.Empty);
        }

        evidence = new OpenCodeAssistantGrantEvidence(grant, expiresAt, defaultModel, modelIds)
        {
            ModelAttachments = modelAttachments,
            Employee = employee,
        };
        return true;
    }

    private static bool TryGetPositiveBoundedInt(JsonElement element, string propertyName, int maximum)
    {
        return element.TryGetProperty(propertyName, out var value)
            && value.ValueKind == JsonValueKind.Number
            && value.TryGetInt32(out var number)
            && number > 0
            && number <= maximum;
    }

    private static bool IsValidAssistantModelId(string value) =>
        value is "auto" or "fast" or "reasoning" or "vision";

    private static bool IsValidAssistantGrant(string value)
    {
        if (!value.StartsWith("hubag1.", StringComparison.Ordinal) || value.Length > 2048)
        {
            return false;
        }

        var parts = value.Split('.');
        return parts.Length == 3
            && parts[1].Length > 0
            && parts[2].Length > 0
            && parts.Skip(1).All(part => part.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_'));
    }

    private static bool TryParseOpenCodeReadSaved(JsonElement root, out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasExactProperties(root, "type", "version", "requestId", "instanceId", "receiptId")
            || !TryGetBoundedString(root, "requestId", 64, out var requestId) || !IsValidRequestId(requestId)
            || !TryGetBoundedString(root, "instanceId", 64, out var instanceId) || !IsValidOpenCodeInstanceId(instanceId)
            || !TryGetBoundedString(root, "receiptId", 32, out var receiptId) || !Guid.TryParseExact(receiptId, "N", out _))
            return false;

        message = new(DesktopInboundMessageType.OpenCodeReadSaved, RequestId: requestId,
            OpenCodeReadSaved: new(requestId, instanceId, receiptId));
        return true;
    }

    private static bool TryParseOpenCodePermissionReply(
        JsonElement root,
        out DesktopInboundMessage message,
        out string? rejectionReason)
    {
        message = default!;
        rejectionReason = null;
        // Точная форма ключей сохранена намеренно:
        // решение о согласии пользователя не должно игнорировать неизвестные ключи — в
        // кросс-версионной паре проигнорированное ограничение могло бы незаметно расширить
        // выданное разрешение, а отказ fail-closed (решение не засчитано) безопаснее.
        // Заодно точный подсчёт отклоняет дублирующиеся ключи ("decision" дважды).
        if (root.GetRawText().Length > 14 * 1024)
        {
            rejectionReason = "permissionReply exceeds the size limit";
            return false;
        }

        if (!HasExactProperties(root, "type", "version", "requestId", "instanceId", "sessionId", "permissionRequestId", "action", "target", "decision"))
        {
            rejectionReason = "permissionReply shape is not the closed consent shape";
            return false;
        }

        if (!TryGetBoundedString(root, "requestId", 64, out var requestId) || !IsValidRequestId(requestId))
        {
            rejectionReason = "permissionReply.requestId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "instanceId", 64, out var instanceId) || !IsValidOpenCodeInstanceId(instanceId))
        {
            rejectionReason = "permissionReply.instanceId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "sessionId", 30, out var sessionId) || !OpenCodeApiPolicy.IsValidSessionId(sessionId))
        {
            rejectionReason = "permissionReply.sessionId is missing or invalid";
            return false;
        }

        if (!TryGetBoundedString(root, "permissionRequestId", 30, out var permissionId) || !OpenCodeApiPolicy.IsPermissionRequestId(permissionId))
        {
            rejectionReason = "permissionReply.permissionRequestId is missing or invalid";
            return false;
        }

        if (!TryGetBoundedString(root, "action", 9, out var action))
        {
            rejectionReason = "permissionReply.action is missing or oversized";
            return false;
        }

        if (!TryGetBoundedString(root, "target", 2048, out var target) || !OpenCodeWebPermission.IsTarget(action, target))
        {
            rejectionReason = "permissionReply.target is missing or not a valid target for the action";
            return false;
        }

        if (!TryGetBoundedString(root, "decision", 6, out var decision) || decision is not ("once" or "reject"))
        {
            rejectionReason = "permissionReply.decision is missing or not once/reject";
            return false;
        }

        message = new(DesktopInboundMessageType.OpenCodePermissionReply, RequestId: requestId,
            OpenCodePermissionReply: new(requestId, instanceId, sessionId, permissionId, action, target, decision));
        return true;
    }

    private static bool TryParseOpenCodeApiRequest(
        JsonElement root,
        out DesktopInboundMessage message,
        out string? rejectionReason)
    {
        message = default!;
        rejectionReason = null;
        if (!HasRequiredProperties(root, "type", "version", "requestId", "instanceId", "method", "path"))
        {
            rejectionReason = "missing required key (type/version/requestId/instanceId/method/path)";
            return false;
        }

        if (!TryGetBoundedString(root, "requestId", 64, out var requestId) || !IsValidRequestId(requestId))
        {
            rejectionReason = "requestId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "instanceId", 64, out var instanceId) || !IsValidOpenCodeInstanceId(instanceId))
        {
            rejectionReason = "instanceId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "method", 8, out var method))
        {
            rejectionReason = "method is missing or oversized";
            return false;
        }

        if (!TryGetBoundedString(root, "path", 2048, out var path))
        {
            rejectionReason = "path is missing or oversized";
            return false;
        }

        var headers = new List<KeyValuePair<string, string>>();
        if (root.TryGetProperty("headers", out var headersElement))
        {
            if (headersElement.ValueKind != JsonValueKind.Object)
            {
                rejectionReason = "headers is not an object";
                return false;
            }

            foreach (var header in headersElement.EnumerateObject())
            {
                if (header.Value.ValueKind != JsonValueKind.String)
                {
                    rejectionReason = "headers entry value is not a string";
                    return false;
                }

                headers.Add(new KeyValuePair<string, string>(header.Name, header.Value.GetString() ?? string.Empty));
            }
        }

        byte[]? body = null;
        if (root.TryGetProperty("bodyBase64", out var bodyElement))
        {
            if (bodyElement.ValueKind != JsonValueKind.String)
            {
                rejectionReason = "bodyBase64 is not a string";
                return false;
            }

            try
            {
                body = bodyElement.GetBytesFromBase64();
            }
            catch (FormatException)
            {
                rejectionReason = "bodyBase64 is not valid base64";
                return false;
            }

            var bodyLimit = OpenCodeApiPolicy.IsPromptPost(method, path)
                ? OpenCodeApiPolicy.MaxPromptBodyBytes : MaximumOpenCodeApiBodyBytes;
            if (body.Length > bodyLimit)
            {
                rejectionReason = "bodyBase64 exceeds the body size limit";
                return false;
            }
        }

        var mailDraftOnce = false;
        var mailDraftSeen = false;
        foreach (var property in root.EnumerateObject())
        {
            if (!string.Equals(property.Name, "mailDraftOnce", StringComparison.Ordinal))
            {
                continue;
            }

            if (mailDraftSeen || property.Value.ValueKind != JsonValueKind.True)
            {
                rejectionReason = "mailDraftOnce must be a single JSON true";
                return false;
            }

            mailDraftSeen = true;
            mailDraftOnce = true;
        }

        if (mailDraftOnce)
        {
            // The approve marker is meaningful only on the exact stock composer prompt route.
            var pathOnly = path.Split('?', 2)[0];
            const string promptPrefix = "/api/session/";
            const string promptSuffix = "/prompt";
            var sessionPart = pathOnly.StartsWith(promptPrefix, StringComparison.Ordinal)
                && pathOnly.EndsWith(promptSuffix, StringComparison.Ordinal)
                && pathOnly.Length >= promptPrefix.Length + promptSuffix.Length
                ? pathOnly[promptPrefix.Length..^promptSuffix.Length]
                : string.Empty;
            if (!string.Equals(method, "POST", StringComparison.Ordinal)
                || !OpenCodeApiPolicy.IsValidSessionId(sessionPart))
            {
                rejectionReason = "mailDraftOnce is only valid on POST /api/session/{id}/prompt";
                return false;
            }
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenCodeApiRequest,
            OpenCodeApi: new OpenCodeApiRequestCommand(requestId, instanceId, method, path, headers, body) { MailDraftOnce = mailDraftOnce },
            RequestId: requestId);
        return true;
    }

    private static bool TryParseOpenCodeGrant(
        JsonElement root,
        DesktopInboundMessageType type,
        out DesktopInboundMessage message,
        out string? rejectionReason)
    {
        message = default!;
        rejectionReason = null;
        if (!HasRequiredProperties(root, "type", "version", "requestId", "instanceId", "grant", "expiresAt"))
        {
            rejectionReason = "missing required key (type/version/requestId/instanceId/grant/expiresAt)";
            return false;
        }

        if (!TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !IsValidRequestId(requestId)
            || (type == DesktopInboundMessageType.OpenCodeInstallOcr
                && (!requestId.StartsWith("ocr_", StringComparison.Ordinal) || requestId.Length != 36
                    || !IsValidOpenCodeInstanceId(requestId[4..]))))
        {
            rejectionReason = "requestId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "instanceId", 64, out var instanceId)
            || !IsValidOpenCodeInstanceId(instanceId))
        {
            rejectionReason = "instanceId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "grant", 2048, out var grant)
            || !IsValidAssistantGrant(grant))
        {
            rejectionReason = "grant is missing or has an invalid format";
            return false;
        }

        if (!TryGetBoundedString(root, "expiresAt", 64, out var expiresAt)
            || !DateTimeOffset.TryParse(expiresAt, CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind, out _))
        {
            rejectionReason = "expiresAt is missing or unparseable";
            return false;
        }

        message = new DesktopInboundMessage(
            type,
            OpenCodeGrant: new OpenCodeGrantCommand(requestId, instanceId, grant, expiresAt),
            RequestId: requestId);
        return true;
    }

    private static bool TryParseOpenCodeCancel(
        JsonElement root,
        out DesktopInboundMessage message,
        out string? rejectionReason)
    {
        message = default!;
        rejectionReason = null;
        if (!HasRequiredProperties(root, "type", "version", "requestId", "instanceId", "targetRequestId"))
        {
            rejectionReason = "missing required key (type/version/requestId/instanceId/targetRequestId)";
            return false;
        }

        if (!TryGetBoundedString(root, "requestId", 64, out var requestId)
            || !IsValidRequestId(requestId))
        {
            rejectionReason = "requestId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "instanceId", 64, out var instanceId)
            || !IsValidOpenCodeInstanceId(instanceId))
        {
            rejectionReason = "instanceId is missing, oversized or has invalid characters";
            return false;
        }

        if (!TryGetBoundedString(root, "targetRequestId", 64, out var targetRequestId)
            || !IsValidRequestId(targetRequestId))
        {
            rejectionReason = "targetRequestId is missing, oversized or has invalid characters";
            return false;
        }

        message = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenCodeCancel,
            OpenCodeCancel: new OpenCodeCancelCommand(requestId, instanceId, targetRequestId),
            RequestId: requestId);
        return true;
    }

    private static bool TryParseExactCommand(
        JsonElement root,
        DesktopInboundMessageType type,
        out DesktopInboundMessage message)
    {
        message = default!;
        if (!HasRequiredProperties(root, "type", "version"))
        {
            return false;
        }

        message = new DesktopInboundMessage(type);
        return true;
    }

    /// <summary>
    /// Strict closed-shape check: the object must carry exactly the expected keys, nothing
    /// more and nothing less. Kept only for shapes whose closedness is a deliberate security
    /// decision (currently <c>opencode.permissionReply</c>, where ignoring unknown keys could
    /// silently weaken a user-consent decision and duplicate keys are treated as injection).
    /// </summary>
    private static bool HasExactProperties(JsonElement root, params string[] expectedNames)
    {
        var expected = new HashSet<string>(expectedNames, StringComparer.Ordinal);
        var propertyCount = 0;

        foreach (var property in root.EnumerateObject())
        {
            propertyCount++;
            if (!expected.Contains(property.Name))
            {
                return false;
            }
        }

        return propertyCount == expected.Count;
    }

    /// <summary>
    /// Tolerant inbound shape check: every required key must be present, while unknown
    /// additional keys are ignored. This is what makes the wire protocol additive-evolvable —
    /// a newer frontend/backend may attach new context keys without breaking older runtimes.
    /// Type and value validation of the required keys is unchanged and stays strict.
    /// </summary>
    private static bool HasRequiredProperties(JsonElement root, params string[] requiredNames)
    {
        foreach (var name in requiredNames)
        {
            if (!root.TryGetProperty(name, out _))
            {
                return false;
            }
        }

        return true;
    }

    private static bool TryGetBoundedString(
        JsonElement root,
        string propertyName,
        int maximumLength,
        out string value)
    {
        value = string.Empty;
        if (!root.TryGetProperty(propertyName, out var element)
            || element.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        value = element.GetString() ?? string.Empty;
        return !string.IsNullOrWhiteSpace(value)
            && value.Length <= maximumLength
            && !value.Any(char.IsControl);
    }

    private static bool TryGetBoolean(JsonElement root, string propertyName, out bool value)
    {
        value = false;
        if (!root.TryGetProperty(propertyName, out var element)
            || element.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            return false;
        }

        value = element.GetBoolean();
        return true;
    }

    private static bool TryGetShellCounter(JsonElement root, string propertyName, out int value)
    {
        value = 0;
        return root.TryGetProperty(propertyName, out var element)
            && element.ValueKind == JsonValueKind.Number
            && element.TryGetInt32(out value)
            && value >= 0
            && value <= MaximumShellCounter;
    }

    private static bool TryGetOptionalString(
        JsonElement root,
        string propertyName,
        int maximumLength,
        out string? value)
    {
        value = null;
        if (!root.TryGetProperty(propertyName, out var element)
            || element.ValueKind == JsonValueKind.Null)
        {
            return true;
        }

        if (element.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        var text = element.GetString()!;
        if (text.Length > maximumLength || text.Any(char.IsControl))
        {
            return false;
        }

        value = text;
        return true;
    }

    private static bool TryGetOptionalStringArray(
        JsonElement root,
        string propertyName,
        int maximumCount,
        int maximumItemLength,
        out IReadOnlyList<string> value)
    {
        value = Array.Empty<string>();
        if (!root.TryGetProperty(propertyName, out var element)
            || element.ValueKind == JsonValueKind.Null)
        {
            return true;
        }

        if (element.ValueKind != JsonValueKind.Array)
        {
            return false;
        }

        var items = new List<string>();
        foreach (var item in element.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String)
            {
                return false;
            }

            var text = item.GetString()!;
            if (string.IsNullOrWhiteSpace(text)
                || text.Length > maximumItemLength
                || text.Any(char.IsControl))
            {
                return false;
            }

            items.Add(text);
        }

        if (items.Count > maximumCount)
        {
            return false;
        }

        value = items;
        return true;
    }

    private static bool IsValidNotificationId(string value)
    {
        return value.All(character =>
            char.IsAsciiLetterOrDigit(character)
            || character is '-' or '_' or ':' or '.');
    }

    private static bool IsValidQuickRouteId(string value)
    {
        return char.IsAsciiLetter(value[0])
            && value.All(character =>
                char.IsAsciiLetterOrDigit(character)
                || character == '-');
    }

    private static bool IsValidRequestId(string value) =>
        value.Length is > 0 and <= 64
        && value.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_');

    private static bool IsValidOpenCodeInstanceId(string value) =>
        value.Length is >= 32 and <= 64
        && value.All(character => character is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static string FormatDownloadedFileAction(DesktopDownloadedFileAction action) =>
        action switch
        {
            DesktopDownloadedFileAction.Open => "open",
            DesktopDownloadedFileAction.Print => "print",
            DesktopDownloadedFileAction.Copy => "copy",
            DesktopDownloadedFileAction.SaveAs => "saveAs",
            _ => throw new ArgumentOutOfRangeException(nameof(action)),
        };

    private static string? NormalizeWindowsUsername(string? value)
    {
        var normalized = value?.Trim();
        return !string.IsNullOrWhiteSpace(normalized)
            && normalized.Length <= MaximumWindowsUsernameLength
            && !normalized.Any(char.IsControl)
                ? normalized
                : null;
    }

    public static bool IsValidInternalRoute([NotNullWhen(true)] string? value)
    {
        return !string.IsNullOrWhiteSpace(value)
            && value.Length <= MaximumRouteLength
            && !value.Any(char.IsControl)
            && value[0] == '/'
            && !value.StartsWith("//", StringComparison.Ordinal)
            && !value.Contains('\\')
            && Uri.TryCreate(value, UriKind.Relative, out _);
    }

    /// <summary>The only route the page may ask to open in the second window: the online editor of one file.</summary>
    public static bool IsValidWorkspaceEditorRoute([NotNullWhen(true)] string? value)
    {
        const string prefix = "/my-files/edit/";
        if (!IsValidInternalRoute(value)
            || !value.StartsWith(prefix, StringComparison.Ordinal))
        {
            return false;
        }
        var fileId = value[prefix.Length..];
        return fileId.Length is > 0 and <= 64
            && fileId.All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_');
    }

    public static bool IsValidMailComposeRoute([NotNullWhen(true)] string? value)
    {
        if (!IsValidInternalRoute(value) || value.Contains('#'))
        {
            return false;
        }
        var queryIndex = value.IndexOf('?');
        var path = queryIndex >= 0 ? value[..queryIndex] : value;
        if (!string.Equals(path, "/mail/compose", StringComparison.Ordinal))
        {
            return false;
        }
        var query = queryIndex >= 0 ? value[(queryIndex + 1)..] : string.Empty;
        var parameters = new Dictionary<string, string>(StringComparer.Ordinal);
        try
        {
            foreach (var pair in query.Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                var separator = pair.IndexOf('=');
                if (separator <= 0)
                {
                    return false;
                }
                var key = Uri.UnescapeDataString(pair[..separator]);
                var parameterValue = Uri.UnescapeDataString(pair[(separator + 1)..]);
                if (key is not ("draft_id" or "mailbox_id")
                    || parameterValue.Any(char.IsControl)
                    || !parameters.TryAdd(key, parameterValue))
                {
                    return false;
                }
            }
        }
        catch (UriFormatException)
        {
            return false;
        }
        return parameters.TryGetValue("draft_id", out var draftId)
            && !string.IsNullOrWhiteSpace(draftId)
            && draftId.Length <= MaximumRouteLength
            && (!parameters.TryGetValue("mailbox_id", out var mailboxId) || mailboxId.Length <= 256);
    }
}
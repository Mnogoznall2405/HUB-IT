using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shell;
using System.Windows.Threading;
using Hub.Desktop.Configuration;
using Hub.Desktop.Diagnostics;
using Hub.Desktop.Downloads;
using Hub.Desktop.Interop;
using Hub.Desktop.Lifecycle;
using Hub.Desktop.Notifications;
using Hub.Desktop.OpenCode;
using Hub.Desktop.Printing;
using Hub.Desktop.Remote;
using Hub.Desktop.Security;
using Hub.Desktop.Transfers;
using Hub.Desktop.WebView;
using Hub.Desktop.Workspace;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using MessageBox = System.Windows.MessageBox;

namespace Hub.Desktop.Views;

public partial class SecondaryHubWindow : Window, IDesktopHubWindow
{
    private const string DefaultWindowTitle = "HUB Desktop — окно 2";

    private readonly SharedOpenCodeBroker _assistant;
    private readonly DesktopOptions _options;
    private readonly IDesktopNotificationService _notifications;
    private readonly DesktopWindowManager _windowManager;
    private readonly IDesktopGlobalActions _globalActions;
    private readonly DesktopDownloadCoordinator _downloads;
    private readonly NavigationPolicy _navigationPolicy;
    private readonly ExternalUriLauncher _externalUriLauncher;
    private readonly DesktopWebViewHost _webViewHost;
    private readonly DesktopWebViewFullScreen _fullScreen;
    private readonly DesktopWindowController _windowController;
    private readonly DesktopWindowPlacementService _windowPlacement = new();
    private readonly DesktopWindowPlacement _initialPlacement;
    private readonly DesktopPolicy _policy;
    private readonly DesktopPrintService _printing = new();
    private readonly DesktopTaskbarProgress _downloadTaskbarProgress = new();
    private readonly WebViewRecoveryPolicy _webViewRecovery = new();
    private readonly CancellationTokenSource _shutdown = new();
    private readonly DispatcherTimer _downloadFailureTimer;
    private WebView2? _webView;
    private DesktopBridgeHost? _desktopBridge;
    private CoreWebView2MemoryUsageTargetLevel? _memoryUsageTargetLevel;
    private HwndSource? _windowSource;
    private CancellationTokenSource? _navigationTimeout;
    private string? _lastSafeRoute;
    private string? _pendingInternalRoute;
    private bool _initializing;
    private bool _requiresReset;
    private bool _recoveryInProgress;
    private bool _hardReloadInProgress;
    private bool _screenCaptureProtectionApplied;
    private bool _screenCaptureDeferredLogged;
    private bool _editorCloseApproved;
    private bool _editorCloseCheckInProgress;
    private readonly ObservableCollection<WorkspaceTabItem> _workspaceTabs = [];
    private DesktopWorkspaceChromeStatus? _workspaceStatus;
    private bool _syncAnimationActive;

    public SecondaryHubWindow(
        DesktopOptions options,
        IDesktopNotificationService notifications,
        DesktopWindowManager windowManager,
        IDesktopGlobalActions globalActions,
        DesktopDownloadCoordinator downloads,
        DesktopPolicy policy,
        DesktopWebViewEnvironmentProvider environmentProvider,
        DesktopWindowPlacement initialPlacement,
        string? initialRoute,
        SharedOpenCodeBroker assistant)
    {
        _assistant = assistant ?? throw new ArgumentNullException(nameof(assistant));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _notifications = notifications ?? throw new ArgumentNullException(nameof(notifications));
        _windowManager = windowManager ?? throw new ArgumentNullException(nameof(windowManager));
        _globalActions = globalActions ?? throw new ArgumentNullException(nameof(globalActions));
        _downloads = downloads ?? throw new ArgumentNullException(nameof(downloads));
        _policy = policy ?? throw new ArgumentNullException(nameof(policy));
        _initialPlacement = initialPlacement
            ?? throw new ArgumentNullException(nameof(initialPlacement));
        _lastSafeRoute = DesktopBridgeProtocol.IsValidInternalRoute(initialRoute)
            ? initialRoute
            : null;
        _navigationPolicy = new NavigationPolicy(options.BaseUri);
        _externalUriLauncher = new ExternalUriLauncher(_navigationPolicy);

        InitializeComponent();
        WorkspaceTabs.ItemsSource = _workspaceTabs;
        _webViewHost = new DesktopWebViewHost(
            BrowserHost,
            environmentProvider ?? throw new ArgumentNullException(nameof(environmentProvider)));
        _fullScreen = new DesktopWebViewFullScreen(this, BrowserHost);
        _windowController = new DesktopWindowController(this);
        TaskbarItemInfo = new TaskbarItemInfo();
        _downloadFailureTimer = new DispatcherTimer(
            DispatcherPriority.Background,
            Dispatcher)
        {
            Interval = TimeSpan.FromSeconds(3),
        };
        _downloadFailureTimer.Tick += DownloadFailureTimer_Tick;
        _downloads.Changed += Downloads_Changed;
        _windowManager.WindowAvailabilityChanged += WindowManager_WindowAvailabilityChanged;
        UpdateNewWindowButtonState();
        UpdateMaximizeRestoreButton();
    }

    public string? CurrentSource => _webView?.CoreWebView2?.Source;

    protected override void OnClosing(CancelEventArgs e)
    {
        base.OnClosing(e);
        if (e.Cancel || _editorCloseApproved)
        {
            return;
        }

        var core = _webView?.CoreWebView2;
        if (core is null
            || !DesktopWorkspaceRoutePolicy.TryGetSafeRoute(_options.BaseUri, core.Source, out var route)
            || !DesktopBridgeProtocol.IsValidWorkspaceEditorRoute(route))
        {
            return;
        }

        // Disposing WebView2 bypasses the browser's normal beforeunload confirmation.
        // Ask the trusted page without triggering unrelated beforeunload effects (e.g. leaving a call).
        e.Cancel = true;
        if (!_editorCloseCheckInProgress)
        {
            _ = CloseEditorWorkspaceAsync(core);
        }
    }

    private async Task CloseEditorWorkspaceAsync(CoreWebView2 core)
    {
        _editorCloseCheckInProgress = true;
        try
        {
            var source = core.Source;
            var result = await core.ExecuteScriptAsync(
                "window.dispatchEvent(new Event('hub:before-close', { cancelable: true }))")
                .WaitAsync(TimeSpan.FromSeconds(3));
            if (_shutdown.IsCancellationRequested
                || !ReferenceEquals(core, _webView?.CoreWebView2)
                || !string.Equals(source, core.Source, StringComparison.Ordinal))
            {
                return;
            }

            if (result is not ("true" or "false"))
            {
                throw new InvalidOperationException("The page did not confirm its close state.");
            }

            if (result == "false" && MessageBox.Show(this,
                    "В открытых документах есть неотправленные изменения. Закрыть окно и потерять эти правки?",
                    "Закрытие документов", MessageBoxButton.YesNo, MessageBoxImage.Warning,
                    MessageBoxResult.No) != MessageBoxResult.Yes)
            {
                return;
            }

            _editorCloseApproved = true;
            Close();
        }
        catch (Exception)
        {
            if (_shutdown.IsCancellationRequested)
            {
                return;
            }
            DesktopLog.Warning("Secondary editor close state could not be checked");
            MessageBox.Show(this,
                "Не удалось проверить сохранение документов. Окно оставлено открытым. Закройте документы по вкладкам и повторите.",
                "Закрытие документов", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            _editorCloseCheckInProgress = false;
        }
    }

    public void ShowAndActivate()
    {
        _windowController.ShowAndActivate();
        SendDesktopWindowForegroundState();
        DesktopLog.Info("Secondary HUB window activated");
    }

    public void ShowAndNavigate(string? route)
    {
        ShowAndActivate();
        if (!DesktopBridgeProtocol.IsValidInternalRoute(route))
        {
            return;
        }

        _lastSafeRoute = route;
        if (_desktopBridge?.TryOpenInternalRoute(route) == true)
        {
            _pendingInternalRoute = null;
            return;
        }

        _pendingInternalRoute = route;
    }

    public void ReloadWithoutCache()
    {
        if (!Dispatcher.CheckAccess())
        {
            Dispatcher.BeginInvoke(ReloadWithoutCache);
            return;
        }

        _ = ReloadWithoutCacheAsync();
    }

    public bool TryDeliverSystemLifecycle(DesktopSystemLifecycleMessage message)
    {
        ArgumentNullException.ThrowIfNull(message);
        if (!Dispatcher.CheckAccess())
        {
            return Dispatcher.Invoke(() => TryDeliverSystemLifecycle(message));
        }

        return _desktopBridge?.TryPostSystemLifecycle(message) == true;
    }

    protected override void OnSourceInitialized(EventArgs e)
    {
        base.OnSourceInitialized(e);
        _windowSource = (HwndSource?)PresentationSource.FromVisual(this);
        _windowSource?.AddHook(WindowMessageHook);
        if (!_windowPlacement.TryApply(
                new WindowInteropHelper(this).Handle,
                _initialPlacement,
                restoreMaximized: false))
        {
            DesktopLog.Warning("Secondary HUB window placement could not be applied");
        }
    }

    private nint WindowMessageHook(
        nint windowHandle,
        int message,
        nint wordParameter,
        nint longParameter,
        ref bool handled)
    {
        handled = !_fullScreen.IsActive
            && DesktopWindowController.TryHandleWindowMessage(
            windowHandle,
            message,
            longParameter);
        return nint.Zero;
    }

    private async void Window_Loaded(object sender, RoutedEventArgs e) =>
        await CreateWebViewAsync();

    private async Task CreateWebViewAsync()
    {
        var failure = await TryCreateWebViewAsync();
        if (failure is not null)
        {
            await RecoverWebViewAsync(failure.Value);
        }
    }

    private async Task<WebViewFailureKind?> TryCreateWebViewAsync()
    {
        if (_initializing)
        {
            return null;
        }

        _initializing = true;
        ShowLoading();
        try
        {
            DisposeDesktopBridge();
            var core = await _webViewHost.RecreateAsync(_shutdown.Token);
            _webView = _webViewHost.View;
            _memoryUsageTargetLevel = null;
            ConfigureWebView(core);
            _requiresReset = false;
            var target = DesktopBridgeProtocol.IsValidInternalRoute(_lastSafeRoute)
                ? new Uri(_options.BaseUri, _lastSafeRoute)
                : _options.BaseUri;
            DesktopLog.Info("WebView2 initialized for the secondary HUB window");
            _webViewHost.SetZoomFactor(
                new DesktopSettingsStore(DesktopPaths.SettingsFile).Load().WebViewZoom);
            core.Navigate(target.AbsoluteUri);
            return null;
        }
        catch (WebView2RuntimeNotFoundException exception)
        {
            DesktopLog.Error("WebView2 Runtime is unavailable for the secondary window", exception);
            ShowRecoveryError(WebViewFailureKind.RuntimeUnavailable);
            return WebViewFailureKind.RuntimeUnavailable;
        }
        catch (OperationCanceledException) when (_shutdown.IsCancellationRequested)
        {
            return null;
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Secondary WebView2 initialization failed", exception);
            return WebViewFailureKind.Initialization;
        }
        finally
        {
            _initializing = false;
        }
    }

    private void ConfigureWebView(CoreWebView2 core)
    {
        core.Settings.IsPasswordAutosaveEnabled = true;
        core.Settings.IsGeneralAutofillEnabled = true;
        core.Settings.IsBuiltInErrorPageEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsWebMessageEnabled = true;
        OpenCodeGuiVirtualHost.Attach(core);

#if DEBUG
        core.Settings.AreDevToolsEnabled = true;
        core.Settings.AreBrowserAcceleratorKeysEnabled = true;
#else
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
#endif

        core.NavigationStarting += Core_NavigationStarting;
        core.NavigationCompleted += Core_NavigationCompleted;
        core.HistoryChanged += Core_HistoryChanged;
        core.NewWindowRequested += Core_NewWindowRequested;
        core.LaunchingExternalUriScheme += Core_LaunchingExternalUriScheme;
        core.ServerCertificateErrorDetected += Core_ServerCertificateErrorDetected;
        core.ProcessFailed += Core_ProcessFailed;
        core.DownloadStarting += Core_DownloadStarting;
        core.PermissionRequested += Core_PermissionRequested;
        _fullScreen.Attach(core);

        _desktopBridge = new DesktopBridgeHost(
            core,
            _navigationPolicy,
            _notifications,
            Environment.UserName,
            new DesktopVncHandlerProbe(),
            _options.BaseUri,
            workspaceChrome: true,
            openCodeBrokerHost: _assistant.CreateWindow(),
            openCodeValidation: MainWindow.CreateOpenCodeApiPolicyOptions());
        _desktopBridge.Ready += DesktopBridge_Ready;
        _desktopBridge.ThemeChanged += DesktopBridge_ThemeChanged;
        _desktopBridge.OpenDownloadedFileRequested += DesktopBridge_OpenDownloadedFileRequested;
        _desktopBridge.PrepareDownloadedFileRequested += DesktopBridge_PrepareDownloadedFileRequested;
        _desktopBridge.ShellStatusChanged += DesktopBridge_ShellStatusChanged;
        _desktopBridge.QuickRoutesChanged += DesktopBridge_QuickRoutesChanged;
        _desktopBridge.PrintCurrentDocumentRequested += DesktopBridge_PrintCurrentDocumentRequested;
        _desktopBridge.DocumentPrintRequested += DesktopBridge_DocumentPrintRequested;
        _desktopBridge.EquipmentQrPrintRequested += DesktopBridge_EquipmentQrPrintRequested;
        _desktopBridge.OpenDownloadsRequested += DesktopBridge_OpenDownloadsRequested;
        _desktopBridge.OpenDiagnosticsRequested += DesktopBridge_OpenDiagnosticsRequested;
        _desktopBridge.CheckForUpdatesRequested += DesktopBridge_CheckForUpdatesRequested;
        _desktopBridge.OpenCurrentInBrowserRequested += DesktopBridge_OpenCurrentInBrowserRequested;
        _desktopBridge.MailComposeWindowRequested += DesktopBridge_MailComposeWindowRequested;
        _desktopBridge.WorkspaceWindowRequested += DesktopBridge_WorkspaceWindowRequested;
        _desktopBridge.WorkspaceChromeChanged += DesktopBridge_WorkspaceChromeChanged;
        ApplyWebViewMemoryUsageTarget(core);
    }

    private void Core_PermissionRequested(object? sender, CoreWebView2PermissionRequestedEventArgs e)
    {
        DesktopPermissionPolicy.Apply(_navigationPolicy, e);
    }

    private void Core_NavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        var decision = _navigationPolicy.Evaluate(e.Uri);
        if (decision == NavigationDisposition.TrustedOrigin)
        {
            _desktopBridge?.ResetDocumentReady();
            ClearWorkspaceChrome();
            HideError();
            ShowLoading();
            StartNavigationTimeout();
            return;
        }

        e.Cancel = true;
        if (decision == NavigationDisposition.ExternalBrowser)
        {
            OpenExternalUri(e.Uri);
            return;
        }

        DesktopLog.Warning(
            $"Blocked secondary-window navigation with scheme '{NavigationPolicy.GetSchemeForLog(e.Uri)}'");
    }

    private async void Core_NavigationCompleted(
        object? sender,
        CoreWebView2NavigationCompletedEventArgs e)
    {
        try
        {
            CancelNavigationTimeout();
            LoadingIndicator.Visibility = Visibility.Collapsed;
            if (e.IsSuccess)
            {
                HideError();
                SaveLastSafeRoute(_webView?.CoreWebView2?.Source);
                UpdateScreenCaptureProtection(_webView?.CoreWebView2?.Source);
                return;
            }

            var status = e.WebErrorStatus.ToString();
            DesktopLog.Warning($"Secondary navigation failed with status '{status}'");
            var failure = status.Contains("Certificate", StringComparison.OrdinalIgnoreCase)
                ? WebViewFailureKind.Certificate
                : status.Equals("Timeout", StringComparison.OrdinalIgnoreCase)
                    ? WebViewFailureKind.NavigationTimeout
                    : WebViewFailureKind.Network;
            await RecoverWebViewAsync(failure);
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Secondary navigation completed handler failed", exception);
        }
    }

    private void Core_HistoryChanged(object? sender, object e)
    {
        var source = (sender as CoreWebView2)?.Source;
        SaveLastSafeRoute(source);
        UpdateScreenCaptureProtection(source);
    }

    private void UpdateScreenCaptureProtection(string? source)
    {
        if (!_policy.ResolveScreenCaptureProtectionEnabled(defaultEnabled: true))
        {
            return;
        }

        var protect = DesktopScreenCaptureProtection.IsVaultSource(_options.BaseUri, source);
        if (protect == _screenCaptureProtectionApplied)
        {
            return;
        }

        var applied = DesktopScreenCaptureProtection.TryApply(this, protect);
        if (applied == true)
        {
            _screenCaptureProtectionApplied = protect;
            _screenCaptureDeferredLogged = false;
        }
        else if (applied == false)
        {
            DesktopLog.Warning("Screen capture protection affinity could not be updated");
        }
        else if (!_screenCaptureDeferredLogged)
        {
            _screenCaptureDeferredLogged = true;
            DesktopLog.Info("Screen capture protection deferred until the window handle is ready");
        }
    }

    private void Core_NewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        var decision = _navigationPolicy.Evaluate(e.Uri);
        if (decision == NavigationDisposition.TrustedOrigin)
        {
            _webView?.CoreWebView2.Navigate(e.Uri);
            return;
        }

        if (decision == NavigationDisposition.ExternalBrowser)
        {
            OpenExternalUri(e.Uri);
            return;
        }

        DesktopLog.Warning(
            $"Blocked secondary new-window request with scheme '{NavigationPolicy.GetSchemeForLog(e.Uri)}'");
    }

    private void Core_LaunchingExternalUriScheme(
        object? sender,
        CoreWebView2LaunchingExternalUriSchemeEventArgs e)
    {
        e.Cancel = !_navigationPolicy.IsAllowedExternalScheme(e.Uri);
        if (e.Cancel)
        {
            DesktopLog.Warning(
                $"Blocked secondary external URI scheme '{NavigationPolicy.GetSchemeForLog(e.Uri)}'");
        }
    }

    private void Core_ServerCertificateErrorDetected(
        object? sender,
        CoreWebView2ServerCertificateErrorDetectedEventArgs e)
    {
        e.Action = CoreWebView2ServerCertificateErrorAction.Cancel;
        CancelNavigationTimeout();
        _requiresReset = false;
        DesktopLog.Warning("TLS certificate validation failed in the secondary window");
        ShowRecoveryError(WebViewFailureKind.Certificate);
    }

    private async void Core_ProcessFailed(object? sender, CoreWebView2ProcessFailedEventArgs e)
    {
        try
        {
            CancelNavigationTimeout();
            DesktopLog.Warning($"Secondary WebView2 process failed: {e.ProcessFailedKind}");
            var failure = e.ProcessFailedKind switch
            {
                CoreWebView2ProcessFailedKind.RenderProcessExited
                    or CoreWebView2ProcessFailedKind.RenderProcessUnresponsive =>
                    WebViewFailureKind.RendererProcessExited,
                CoreWebView2ProcessFailedKind.FrameRenderProcessExited =>
                    WebViewFailureKind.FrameProcessExited,
                _ => WebViewFailureKind.BrowserProcessExited,
            };
            await RecoverWebViewAsync(failure);
        }
        catch (Exception exception)
        {
            DesktopLog.Error("Secondary process failed handler failed", exception);
        }
    }

    private void DesktopBridge_Ready(object? sender, EventArgs e)
    {
        SendDesktopWindowForegroundState();
        _windowManager.NotifyBridgeReady(this);
        if (!DesktopBridgeProtocol.IsValidInternalRoute(_pendingInternalRoute)
            || _desktopBridge?.TryOpenInternalRoute(_pendingInternalRoute) != true)
        {
            return;
        }

        _pendingInternalRoute = null;
    }

    private void DesktopBridge_ThemeChanged(object? sender, DesktopThemeChangedEventArgs e) =>
        ApplyChromeTheme(e.Mode);

    private void DesktopBridge_OpenDownloadedFileRequested(
        object? sender,
        DesktopOpenDownloadedFileRequestedEventArgs e)
    {
        e.Accepted = _downloads.RequestOpenNextDownload()
            == DesktopOpenIntentRequestResult.Accepted;
    }

    private void DesktopBridge_PrepareDownloadedFileRequested(
        object? sender,
        DesktopPrepareDownloadedFileRequestedEventArgs e)
    {
        e.Accepted = _downloads.RequestNextDownloadAction(e.Action, e.FileName, e.DownloadRef)
            == DesktopOpenIntentRequestResult.Accepted;
    }

    private void DesktopBridge_ShellStatusChanged(
        object? sender,
        DesktopShellStatusChangedEventArgs e) =>
        _windowManager.UpdateShellStatus(this, e.Status);

    private void DesktopBridge_QuickRoutesChanged(
        object? sender,
        DesktopQuickRoutesChangedEventArgs e) =>
        _windowManager.UpdateQuickRoutes(this, e.Routes);

    private void DesktopBridge_PrintCurrentDocumentRequested(object? sender, EventArgs e) =>
        PrintCurrentPage();

    private void DesktopBridge_DocumentPrintRequested(
        object? sender,
        DesktopDocumentPrintRequestedEventArgs e) =>
        e.Completion = _printing.PrintDocumentAsync(
            _webView?.CoreWebView2,
            _options.BaseUri,
            e.Command);

    private void DesktopBridge_EquipmentQrPrintRequested(
        object? sender,
        DesktopEquipmentQrPrintRequestedEventArgs e) =>
        e.Completion = _printing.PrintEquipmentQrBatchAsync(
            _webView?.CoreWebView2,
            _options.BaseUri,
            e.Mode);

    private void DesktopBridge_OpenDownloadsRequested(object? sender, EventArgs e) =>
        _globalActions.ShowDownloads();

    private async void DesktopBridge_OpenDiagnosticsRequested(object? sender, EventArgs e) =>
        await _globalActions.ShowDiagnosticsAsync();

    private async void DesktopBridge_CheckForUpdatesRequested(object? sender, EventArgs e) =>
        await _globalActions.CheckForUpdatesAsync();

    private void DesktopBridge_OpenCurrentInBrowserRequested(object? sender, EventArgs e) =>
        OpenCurrentPageInBrowser();

    private void DesktopBridge_WorkspaceWindowRequested(
        object? sender,
        DesktopWorkspaceWindowRequestedEventArgs e)
    {
        e.Status = _windowManager.OpenSecondaryRoute(e.Route) switch
        {
            DesktopSecondaryWindowOpenResult.Opened => "opened",
            DesktopSecondaryWindowOpenResult.ActivatedExisting => "activated",
            _ => "failed",
        };
    }

    private void DesktopBridge_WorkspaceChromeChanged(
        object? sender,
        DesktopWorkspaceChromeChangedEventArgs e) =>
        ApplyWorkspaceChrome(e.State);

    /// <summary>Рендерит вкладки документов в заголовке по снимку, присланному страницей workspace.</summary>
    private void ApplyWorkspaceChrome(DesktopWorkspaceChromeState state)
    {
        _workspaceTabs.Clear();
        foreach (var document in state.Documents)
        {
            _workspaceTabs.Add(new WorkspaceTabItem(
                document.Id,
                document.Title,
                document.Dirty,
                string.Equals(document.Id, state.ActiveId, StringComparison.Ordinal)));
        }

        var hasDocuments = state.Documents.Count > 0;
        WorkspaceTabsScroller.Visibility = hasDocuments ? Visibility.Visible : Visibility.Collapsed;
        WorkspaceHistoryButton.Visibility = hasDocuments ? Visibility.Visible : Visibility.Collapsed;
        WorkspaceHistoryButton.IsEnabled = state.HistoryEnabled;
        ApplyWorkspaceStatus(state.Status, hasDocuments);

        var activeTitle = state.Documents
            .FirstOrDefault(document => string.Equals(document.Id, state.ActiveId, StringComparison.Ordinal))
            ?.Title;
        Title = string.IsNullOrWhiteSpace(activeTitle)
            ? DefaultWindowTitle
            : $"{activeTitle} — HUB Desktop";
    }

    private void ApplyWorkspaceStatus(DesktopWorkspaceChromeStatus? status, bool hasDocuments)
    {
        _workspaceStatus = status;
        WorkspaceStatusPopup.IsOpen = false;
        WorkspaceStatusPanel.Visibility = hasDocuments && status is not null ? Visibility.Visible : Visibility.Collapsed;
        if (status is null)
        {
            StopSyncAnimation();
            return;
        }

        var othersCount = Math.Max(status.OthersCount, status.Others.Count);
        WorkspaceParticipantsButton.Visibility = othersCount > 0 ? Visibility.Visible : Visibility.Collapsed;
        WorkspaceParticipantsCount.Text = othersCount > 9 ? "9+" : othersCount.ToString();
        var participantsState = othersCount == 1
            ? "В документе работает ещё 1 участник."
            : $"В документе работают ещё {othersCount} участника.";
        WorkspaceParticipantsButton.ToolTip = participantsState + " Нажмите для списка.";
        AutomationProperties.SetName(WorkspaceParticipantsButton, participantsState);
        WorkspaceFilterButton.Visibility = status.DocType == "cell" && othersCount > 0 ? Visibility.Visible : Visibility.Collapsed;
        WorkspaceFilterButton.ToolTip = "Фильтры и сортировка общие: изменения могут быть видны другим участникам. Для личной фильтрации используйте «Вид → Представление листа» в OnlyOffice.";

        var syncing = !status.Offline && (status.Busy || status.Phase is "loading" or "opening" or "refreshing");
        var error = !status.Offline && status.Phase is "blocked" or "error";
        var unsaved = !status.Offline && !error && status.Save == "dirty";
        var synced = !status.Offline && !error && !unsaved && status.Save == "submitted";
        WorkspaceSyncGlyph.Text = syncing ? "\uE72C" : "\uE753";
        var foregroundKey = error ? "StatusErrorBrush"
            : status.Offline || unsaved ? "StatusWarningBrush"
            : synced ? "StatusSuccessBrush"
            : "SecondaryTextBrush";
        WorkspaceSyncGlyph.SetResourceReference(TextBlock.ForegroundProperty, foregroundKey);
        WorkspaceSyncBadge.Text = status.Offline ? "×" : error ? "!" : unsaved ? "●" : synced ? "✓" : "";
        WorkspaceSyncBadge.SetResourceReference(TextBlock.ForegroundProperty, foregroundKey);
        if (syncing) StartSyncAnimation(); else StopSyncAnimation();

        var saved = status.SavedAt > 0
            ? DateTimeOffset.FromUnixTimeMilliseconds(status.SavedAt).ToLocalTime().ToString("HH:mm")
            : "ещё не было";
        var stateText = status.Offline ? "Нет подключения. Локальные правки редактора могут быть ещё не переданы в HUB."
            : error ? "Ошибка синхронизации или доступа. Откройте подробности."
            : unsaved ? "Есть несохранённые изменения. Они ещё не подтверждены серверной синхронизацией HUB."
            : syncing ? "Синхронизация выполняется."
            : synced ? $"Изменения переданы серверу редактора в {saved}."
            : "Ожидание синхронизации.";
        WorkspaceSyncButton.ToolTip = stateText + " Нажмите для подробностей.";
        AutomationProperties.SetName(WorkspaceSyncButton, stateText);
    }

    private System.Windows.Media.Brush ResourceBrush(string key) => (System.Windows.Media.Brush)Resources[key];

    private void StartSyncAnimation()
    {
        if (!SystemParameters.ClientAreaAnimation)
        {
            StopSyncAnimation();
            return;
        }
        if (WorkspaceSyncGlyph.RenderTransform is not RotateTransform transform)
        {
            transform = new RotateTransform();
            WorkspaceSyncGlyph.RenderTransformOrigin = new System.Windows.Point(0.5, 0.5);
            WorkspaceSyncGlyph.RenderTransform = transform;
        }
        if (!_syncAnimationActive)
        {
            transform.BeginAnimation(RotateTransform.AngleProperty, new DoubleAnimation(0, 360, TimeSpan.FromSeconds(1.2)) { RepeatBehavior = RepeatBehavior.Forever });
            _syncAnimationActive = true;
        }
    }

    private void StopSyncAnimation()
    {
        if (WorkspaceSyncGlyph.RenderTransform is RotateTransform transform)
        {
            transform.BeginAnimation(RotateTransform.AngleProperty, null);
            transform.Angle = 0;
            _syncAnimationActive = false;
        }
    }

    private void WorkspaceSyncButton_Click(object sender, RoutedEventArgs e)
    {
        if (_workspaceStatus is not { } status) return;
        var detail = status.Offline ? "Нет подключения. Не закрывайте документ: после восстановления связи редактор попробует подключиться автоматически. Локальное сохранение OnlyOffice не означает серверную синхронизацию HUB."
            : status.Phase is "blocked" or "error" ? string.Join("\n", new[] { status.Message, status.Warning }.Where(text => !string.IsNullOrWhiteSpace(text)).Distinct())
            : status.Save == "dirty" ? "Правки есть в редакторе, но передача и подтверждение в HUB ещё не завершены. HUB получает файл после сохранения совместной сессии или контрольной точки."
            : status.Save == "submitted" ? "Изменения переданы серверу редактора. HUB сохраняет файл версией на контрольной точке или при закрытии совместной сессии; это не просто локальное состояние OnlyOffice, но ещё не подтверждённая версия HUB."
            : "Документ открыт; новая синхронизация ещё не требуется.";
        if (string.IsNullOrWhiteSpace(detail)) detail = "Не удалось получить подробности состояния синхронизации.";
        ShowWorkspacePopup(WorkspaceSyncButton, detail);
    }

    private void WorkspaceParticipantsButton_Click(object sender, RoutedEventArgs e)
    {
        if (_workspaceStatus is not { } status) return;
        var panel = new StackPanel();
        panel.Children.Add(PopupText("Активные участники", true));
        foreach (var name in status.Others)
        {
            var row = new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal, Margin = new Thickness(0, 7, 0, 0) };
            row.Children.Add(new Border
            {
                Width = 22,
                Height = 22,
                CornerRadius = new CornerRadius(11),
                Background = ResourceBrush("TitleButtonPressedBrush"),
                Child = new TextBlock { Text = new string(name.Take(1).ToArray()).ToUpperInvariant(), HorizontalAlignment = System.Windows.HorizontalAlignment.Center, VerticalAlignment = System.Windows.VerticalAlignment.Center, Foreground = ResourceBrush("TitleBarForegroundBrush") },
            });
            row.Children.Add(new TextBlock { Text = name, Margin = new Thickness(8, 0, 0, 0), VerticalAlignment = System.Windows.VerticalAlignment.Center, Foreground = ResourceBrush("TitleBarForegroundBrush"), TextWrapping = TextWrapping.Wrap });
            panel.Children.Add(row);
        }
        if (status.OthersCount > status.Others.Count)
        {
            panel.Children.Add(PopupText($"И ещё {status.OthersCount - status.Others.Count} участника.", false, 7));
        }
        panel.Children.Add(PopupText(status.DocType == "cell" ? "Режим совместной работы: фильтры и сортировка общие." : "Режим совместной работы: документ редактируется совместно.", false, 8));
        ShowWorkspacePopup(WorkspaceParticipantsButton, panel);
    }

    private void WorkspaceFilterButton_Click(object sender, RoutedEventArgs e) =>
        ShowWorkspacePopup(WorkspaceFilterButton, "В этом документе Excel фильтры и сортировка являются общими и могут изменить вид других участников. Отдельного переключения режима в HUB сейчас нет; для личной фильтрации используйте «Вид → Представление листа» в OnlyOffice.");

    private TextBlock PopupText(string text, bool heading = false, double topMargin = 0) => new()
    {
        Text = text,
        Margin = new Thickness(0, topMargin, 0, 0),
        FontWeight = heading ? FontWeights.SemiBold : FontWeights.Normal,
        Foreground = ResourceBrush(heading ? "TitleBarForegroundBrush" : "SecondaryTextBrush"),
        TextWrapping = TextWrapping.Wrap,
    };

    private void ShowWorkspacePopup(System.Windows.Controls.Button owner, string text) => ShowWorkspacePopup(owner, PopupText(text));

    private void ShowWorkspacePopup(System.Windows.Controls.Button owner, UIElement content)
    {
        WorkspaceStatusPopupContent.Content = content;
        WorkspaceStatusPopup.PlacementTarget = owner;
        WorkspaceStatusPopup.IsOpen = false;
        WorkspaceStatusPopup.IsOpen = true;
    }

    /// <summary>Полная навигация сбрасывает страницу — вкладки дожидаться нового снимка нельзя.</summary>
    private void ClearWorkspaceChrome()
    {
        _workspaceTabs.Clear();
        WorkspaceTabsScroller.Visibility = Visibility.Collapsed;
        WorkspaceHistoryButton.Visibility = Visibility.Collapsed;
        ApplyWorkspaceStatus(null, false);
        Title = DefaultWindowTitle;
    }

    private void WorkspaceTab_Click(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string id })
        {
            _desktopBridge?.TryPostWorkspaceChromeCommand(DesktopWorkspaceChromeCommand.Activate, id);
        }
    }

    private void WorkspaceTabClose_Click(object sender, RoutedEventArgs e)
    {
        e.Handled = true;
        if (sender is FrameworkElement { Tag: string id })
        {
            _desktopBridge?.TryPostWorkspaceChromeCommand(DesktopWorkspaceChromeCommand.Close, id);
        }
    }

    private void WorkspaceHistoryButton_Click(object sender, RoutedEventArgs e) =>
        _desktopBridge?.TryPostWorkspaceChromeCommand(DesktopWorkspaceChromeCommand.History, null);

    private void WorkspaceTabsScroller_PreviewMouseWheel(object sender, MouseWheelEventArgs e)
    {
        WorkspaceTabsScroller.ScrollToHorizontalOffset(
            WorkspaceTabsScroller.HorizontalOffset - e.Delta);
        e.Handled = true;
    }

    private void DesktopBridge_MailComposeWindowRequested(
        object? sender,
        DesktopMailComposeWindowRequestedEventArgs e)
    {
        e.Status = _windowManager.OpenMailComposeWindow(e.Route) switch
        {
            DesktopMailComposeWindowOpenResult.Opened => "opened",
            DesktopMailComposeWindowOpenResult.ActivatedExisting => "activated",
            DesktopMailComposeWindowOpenResult.Busy => "busy",
            _ => "failed",
        };
    }

    private void Core_DownloadStarting(object? sender, CoreWebView2DownloadStartingEventArgs e)
    {
        var operation = e.DownloadOperation;
        var item = _downloads.BeginDownload(
            operation.ResultFilePath,
            operation.Cancel,
            downloadUri: operation.Uri,
            sourceWindowLabel: "Окно 2");
        if (item.CompletionAction == DesktopDownloadedFileAction.SaveAs)
        {
            var dialog = new Microsoft.Win32.SaveFileDialog
            {
                FileName = item.FileName,
                AddExtension = true,
                OverwritePrompt = true,
                Title = "Сохранить файл из HUB",
            };
            if (dialog.ShowDialog(this) != true)
            {
                operation.Cancel();
                _downloads.CancelDownload(item.Id);
                return;
            }

            e.ResultFilePath = dialog.FileName;
        }

        if (item.CompletionAction != DesktopDownloadedFileAction.None)
        {
            e.Handled = true;
        }

        EventHandler<object>? stateChanged = null;
        EventHandler<object>? bytesReceivedChanged = null;
        bytesReceivedChanged = (_, _) => Dispatcher.BeginInvoke(() =>
            _downloads.ReportProgress(
                item.Id,
                operation.BytesReceived,
                operation.TotalBytesToReceive is ulong totalBytes
                    ? (long)Math.Min(totalBytes, (ulong)long.MaxValue)
                    : 0));
        stateChanged = (_, _) =>
        {
            if (operation.State == CoreWebView2DownloadState.InProgress)
            {
                Dispatcher.BeginInvoke(() => _downloads.ResumeDownload(item.Id));
                return;
            }

            if (operation.State == CoreWebView2DownloadState.Interrupted
                && DesktopDownloadInterruption.ShouldWaitForResume(operation.InterruptReason))
            {
                Dispatcher.BeginInvoke(() => _downloads.PauseDownload(item.Id));
                return;
            }

            operation.StateChanged -= stateChanged;
            operation.BytesReceivedChanged -= bytesReceivedChanged;
            if (operation.State == CoreWebView2DownloadState.Completed)
            {
                Dispatcher.BeginInvoke(() =>
                    _downloads.CompleteDownload(item.Id, operation.ResultFilePath));
                return;
            }

            if (operation.State == CoreWebView2DownloadState.Interrupted
                && DesktopDownloadInterruption.IsCanceled(operation.InterruptReason))
            {
                Dispatcher.BeginInvoke(() => _downloads.CancelDownload(item.Id));
            }
            else
            {
                Dispatcher.BeginInvoke(() =>
                {
                    _downloads.FailDownload(item.Id);
                    ShowDownloadFailureTaskbarState();
                });
            }
        };
        operation.BytesReceivedChanged += bytesReceivedChanged;
        operation.StateChanged += stateChanged;
    }

    private void MinimizeButton_Click(object sender, RoutedEventArgs e) =>
        WindowState = WindowState.Minimized;

    private void NewWindowButton_Click(object sender, RoutedEventArgs e) =>
        _windowManager.OpenSecondaryFrom(this);

    private void MaximizeRestoreButton_Click(object sender, RoutedEventArgs e)
    {
        WindowState = WindowState == WindowState.Maximized
            ? WindowState.Normal
            : WindowState.Maximized;
    }

    private void CloseButton_Click(object sender, RoutedEventArgs e) => Close();

    private void Window_StateChanged(object? sender, EventArgs e)
    {
        UpdateMaximizeRestoreButton();
        SendDesktopWindowForegroundState();
    }

    private void Window_Activated(object? sender, EventArgs e) =>
        SendDesktopWindowForegroundState();

    private void Window_Deactivated(object? sender, EventArgs e) =>
        SendDesktopWindowForegroundState();

    private void Window_PreviewKeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key == Key.N
            && Keyboard.Modifiers == (ModifierKeys.Control | ModifierKeys.Shift))
        {
            e.Handled = _windowManager.OpenSecondaryFrom(this)
                is not DesktopSecondaryWindowOpenResult.Unavailable;
            return;
        }

        if (e.Key == Key.F5 && Keyboard.Modifiers == ModifierKeys.Control)
        {
            e.Handled = true;
            ReloadWithoutCache();
            return;
        }

        if (e.Key == Key.P && Keyboard.Modifiers == ModifierKeys.Control)
        {
            e.Handled = PrintCurrentPage();
        }
    }

    private void WindowManager_WindowAvailabilityChanged(object? sender, EventArgs e)
    {
        if (!Dispatcher.CheckAccess())
        {
            Dispatcher.BeginInvoke(UpdateNewWindowButtonState);
            return;
        }

        UpdateNewWindowButtonState();
    }

    private void UpdateNewWindowButtonState()
    {
        NewWindowButton.IsEnabled = true;
        NewWindowButton.ToolTip = _windowManager.CanOpenSecondary
            ? "Открыть второе окно (Ctrl+Shift+N)"
            : "Перейти во второе окно (Ctrl+Shift+N)";
    }

    private void UpdateMaximizeRestoreButton()
    {
        var maximized = WindowState == WindowState.Maximized;
        MaximizeGlyph.Visibility = maximized ? Visibility.Collapsed : Visibility.Visible;
        RestoreGlyph.Visibility = maximized ? Visibility.Visible : Visibility.Collapsed;
        MaximizeRestoreButton.ToolTip = maximized ? "Восстановить" : "Развернуть";
        AutomationProperties.SetName(
            MaximizeRestoreButton,
            maximized ? "Восстановить второе окно HUB" : "Развернуть второе окно HUB");
    }

    private void SendDesktopWindowForegroundState()
    {
        var foreground = IsVisible && WindowState != WindowState.Minimized && IsActive;
        ApplyWebViewMemoryUsageTarget();
        _desktopBridge?.TrySetWindowForeground(foreground);
    }

    private void ApplyWebViewMemoryUsageTarget(CoreWebView2? core = null)
    {
        core ??= _webView?.CoreWebView2;
        if (core is null)
        {
            return;
        }

        var target = DesktopWebViewMemoryPolicy.ResolveTargetLevel(
            IsVisible,
            WindowState == WindowState.Minimized,
            IsActive);
        if (_memoryUsageTargetLevel == target)
        {
            return;
        }

        try
        {
            core.MemoryUsageTargetLevel = target;
            _memoryUsageTargetLevel = target;
        }
        catch (Exception exception) when (
            exception is NotImplementedException
            or System.Runtime.InteropServices.COMException)
        {
            DesktopLog.Warning(
                $"Secondary WebView2 memory target is unavailable; exception={exception.GetType().Name}");
        }
    }

    private void ApplyChromeTheme(DesktopThemeMode mode)
    {
        if (mode == DesktopThemeMode.HighContrast)
        {
            SetColorResource("AppBackgroundBrush", System.Windows.SystemColors.WindowColor.ToString());
            SetColorResource("TitleBarBackgroundBrush", System.Windows.SystemColors.WindowColor.ToString());
            SetColorResource("TitleBarForegroundBrush", System.Windows.SystemColors.WindowTextColor.ToString());
            SetColorResource("TitleBarBorderBrush", System.Windows.SystemColors.ActiveBorderColor.ToString());
            SetColorResource("SecondaryTextBrush", System.Windows.SystemColors.GrayTextColor.ToString());
            SetColorResource("TitleButtonHoverBrush", System.Windows.SystemColors.HighlightColor.ToString());
            SetColorResource("TitleButtonPressedBrush", System.Windows.SystemColors.HighlightColor.ToString());
            SetColorResource("StatusSuccessBrush", System.Windows.SystemColors.WindowTextColor.ToString());
            SetColorResource("StatusWarningBrush", System.Windows.SystemColors.WindowTextColor.ToString());
            SetColorResource("StatusErrorBrush", System.Windows.SystemColors.WindowTextColor.ToString());
            return;
        }

        var dark = mode == DesktopThemeMode.Dark;
        SetColorResource("AppBackgroundBrush", dark ? "#0F1115" : "#F3F2F1");
        SetColorResource("TitleBarBackgroundBrush", dark ? "#11151B" : "#FAF9F8");
        SetColorResource("TitleBarForegroundBrush", dark ? "#F3F2F1" : "#201F1E");
        SetColorResource("TitleBarBorderBrush", dark ? "#292D34" : "#E1DFDD");
        SetColorResource("SecondaryTextBrush", dark ? "#A19F9D" : "#605E5C");
        SetColorResource("TitleButtonHoverBrush", dark ? "#252A31" : "#EDEBE9");
        SetColorResource("TitleButtonPressedBrush", dark ? "#303640" : "#E1DFDD");
        SetColorResource("StatusSuccessBrush", dark ? "#6CCB5F" : "#107C10");
        SetColorResource("StatusWarningBrush", dark ? "#FAA06B" : "#CA5010");
        SetColorResource("StatusErrorBrush", dark ? "#F1707B" : "#C42B1C");
    }

    private void SetColorResource(string key, string color)
    {
        Resources[key] = new SolidColorBrush(
            (System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(color));
    }

    private bool PrintCurrentPage() =>
        _printing.TryPrintCurrent(_webView?.CoreWebView2, _options.BaseUri);

    private void OpenExternalUri(string rawUri)
    {
        var result = _externalUriLauncher.Open(rawUri);
        if (result.Status == ExternalUriLaunchStatus.Opened)
        {
            return;
        }

        if (result.Status == ExternalUriLaunchStatus.Blocked)
        {
            DesktopLog.Warning(
                $"Rejected secondary external URI scheme '{result.Scheme}' after policy evaluation");
        }
        else
        {
            DesktopLog.Error(
                "System handler failed to open an external URI",
                result.Error ?? new InvalidOperationException("System handler rejected the URI."));
        }

        System.Windows.MessageBox.Show(
            this,
            result.Status == ExternalUriLaunchStatus.Blocked
                ? "Эта ссылка заблокирована политикой безопасности HUB Desktop."
                : "Не удалось открыть ссылку. Проверьте системный браузер или приложение для этого типа ссылок.",
            "HUB Desktop",
            MessageBoxButton.OK,
            MessageBoxImage.Warning);
    }

    private void OpenCurrentPageInBrowser()
    {
        if (!DesktopWorkspaceRoutePolicy.TryGetSafeRoute(
                _options.BaseUri,
                _webView?.CoreWebView2?.Source,
                out var route))
        {
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo(new Uri(_options.BaseUri, route).AbsoluteUri)
            {
                UseShellExecute = true,
            });
        }
        catch (Exception exception)
        {
            DesktopLog.Error("System browser failed to open the secondary HUB page", exception);
        }
    }

    private void SaveLastSafeRoute(string? candidateUrl)
    {
        if (DesktopWorkspaceRoutePolicy.TryGetSafeRoute(
                _options.BaseUri,
                candidateUrl,
                out var route))
        {
            _lastSafeRoute = route;
        }
    }

    private async Task RecoverWebViewAsync(WebViewFailureKind failure)
    {
        if (_recoveryInProgress || _shutdown.IsCancellationRequested)
        {
            return;
        }

        _recoveryInProgress = true;
        try
        {
            var currentFailure = failure;
            while (!_shutdown.IsCancellationRequested)
            {
                var decision = _webViewRecovery.Next(currentFailure);
                _requiresReset = currentFailure is not
                    WebViewFailureKind.Network
                    and not WebViewFailureKind.NavigationTimeout
                    and not WebViewFailureKind.Certificate;
                if (decision.Action == WebViewRecoveryAction.ShowManualRetry)
                {
                    ShowRecoveryError(currentFailure);
                    return;
                }

                RetryButton.IsEnabled = false;
                ShowError(
                    "Восстанавливаем HUB",
                    "Выполняется автоматическая попытка восстановления.");
                if (decision.Delay > TimeSpan.Zero)
                {
                    await Task.Delay(decision.Delay, _shutdown.Token);
                }

                if (decision.Action == WebViewRecoveryAction.Reload)
                {
                    RetryCurrentNavigation();
                    return;
                }

                var nextFailure = await TryCreateWebViewAsync();
                if (nextFailure is null)
                {
                    return;
                }

                currentFailure = nextFailure.Value;
            }
        }
        catch (OperationCanceledException) when (_shutdown.IsCancellationRequested)
        {
            // Normal secondary-window shutdown.
        }
        finally
        {
            _recoveryInProgress = false;
            RetryButton.IsEnabled = true;
        }
    }

    private void ShowRecoveryError(WebViewFailureKind failure)
    {
        if (failure == WebViewFailureKind.RuntimeUnavailable)
        {
            ShowError(
                "Не установлен WebView2 Runtime",
                "Установите Microsoft Edge WebView2 Runtime и повторите попытку.");
            return;
        }

        if (failure == WebViewFailureKind.Certificate)
        {
            ShowError(
                "Не удалось проверить сертификат HUB",
                "Подключение остановлено. Обратитесь в IT-службу, если ошибка повторяется.");
            return;
        }

        ShowError(
            failure is WebViewFailureKind.Network or WebViewFailureKind.NavigationTimeout
                ? "HUB временно недоступен"
                : "Веб-компонент HUB остановлен",
            failure is WebViewFailureKind.Network or WebViewFailureKind.NavigationTimeout
                ? "Проверьте подключение к корпоративной сети и повторите попытку."
                : "Автоматическое восстановление остановлено. Нажмите «Повторить».");
    }

    private void RetryCurrentNavigation()
    {
        var core = _webView?.CoreWebView2;
        if (core is null)
        {
            _requiresReset = true;
            ShowRecoveryError(WebViewFailureKind.Initialization);
            return;
        }

        HideError();
        ShowLoading();
        var target = DesktopWorkspaceRoutePolicy.TryGetSafeRoute(
            _options.BaseUri,
            core.Source,
            out var route)
                ? new Uri(_options.BaseUri, route)
                : DesktopBridgeProtocol.IsValidInternalRoute(_lastSafeRoute)
                    ? new Uri(_options.BaseUri, _lastSafeRoute)
                    : _options.BaseUri;
        core.Navigate(target.AbsoluteUri);
    }

    private void StartNavigationTimeout()
    {
        CancelNavigationTimeout();
        var timeout = CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token);
        _navigationTimeout = timeout;
        _ = MonitorNavigationTimeoutAsync(timeout);
    }

    private async Task MonitorNavigationTimeoutAsync(CancellationTokenSource timeout)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(45), timeout.Token);
            if (!ReferenceEquals(_navigationTimeout, timeout))
            {
                return;
            }

            _webView?.CoreWebView2?.Stop();
            await RecoverWebViewAsync(WebViewFailureKind.NavigationTimeout);
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested)
        {
            // Navigation completed or the window closed.
        }
    }

    private void CancelNavigationTimeout()
    {
        var timeout = _navigationTimeout;
        _navigationTimeout = null;
        if (timeout is null)
        {
            return;
        }

        timeout.Cancel();
        timeout.Dispose();
    }

    private async Task ReloadWithoutCacheAsync()
    {
        if (_hardReloadInProgress || _recoveryInProgress || _initializing)
        {
            return;
        }

        _hardReloadInProgress = true;
        ReloadButton.IsEnabled = false;
        try
        {
            if (_requiresReset || _webView?.CoreWebView2 is null)
            {
                await CreateWebViewAsync();
                return;
            }

            HideError();
            ShowLoading();
            var reloaded = await DesktopWebViewHardReload.TryReloadIgnoringCacheAsync(
                _webView.CoreWebView2,
                _shutdown.Token);
            if (!reloaded)
            {
                LoadingIndicator.Visibility = Visibility.Collapsed;
            }
        }
        catch (OperationCanceledException)
        {
            // Secondary window is shutting down.
        }
        finally
        {
            _hardReloadInProgress = false;
            ReloadButton.IsEnabled = true;
        }
    }

    private void ReloadButton_Click(object sender, RoutedEventArgs e) => ReloadWithoutCache();

    private async void RetryButton_Click(object sender, RoutedEventArgs e)
    {
        if (_recoveryInProgress)
        {
            return;
        }

        if (_requiresReset || _webView?.CoreWebView2 is null)
        {
            await CreateWebViewAsync();
            return;
        }

        RetryCurrentNavigation();
    }

    private async void ErrorDiagnosticsButton_Click(object sender, RoutedEventArgs e) =>
        await _globalActions.ShowDiagnosticsAsync();

    private void ErrorBrowserButton_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            Process.Start(new ProcessStartInfo(_options.BaseUri.AbsoluteUri)
            {
                UseShellExecute = true,
            });
        }
        catch (Exception exception)
        {
            DesktopLog.Error("System browser failed to open HUB", exception);
        }
    }

    private void ShowLoading() => LoadingIndicator.Visibility = Visibility.Visible;

    private void ShowError(string title, string details)
    {
        LoadingIndicator.Visibility = Visibility.Collapsed;
        ErrorTitle.Text = title;
        ErrorDetails.Text = details;
        ErrorOverlay.Visibility = Visibility.Visible;
    }

    private void HideError() => ErrorOverlay.Visibility = Visibility.Collapsed;

    private void Downloads_Changed(object? sender, EventArgs e)
    {
        if (!Dispatcher.CheckAccess())
        {
            Dispatcher.BeginInvoke(() => Downloads_Changed(sender, e));
            return;
        }

        PresentDownloadTaskbarProgress();
    }

    private void PresentDownloadTaskbarProgress()
    {
        if (_downloadFailureTimer.IsEnabled)
        {
            return;
        }

        var state = _downloadTaskbarProgress.Calculate(_downloads.Items);
        TaskbarItemInfo.ProgressValue = state.Value;
        TaskbarItemInfo.ProgressState = state.Mode switch
        {
            DesktopTaskbarProgressMode.Normal => TaskbarItemProgressState.Normal,
            DesktopTaskbarProgressMode.Paused => TaskbarItemProgressState.Paused,
            DesktopTaskbarProgressMode.Indeterminate => TaskbarItemProgressState.Indeterminate,
            _ => TaskbarItemProgressState.None,
        };
    }

    private void ShowDownloadFailureTaskbarState()
    {
        _downloadFailureTimer.Stop();
        TaskbarItemInfo.ProgressValue = 1;
        TaskbarItemInfo.ProgressState = TaskbarItemProgressState.Error;
        _downloadFailureTimer.Start();
    }

    private void DownloadFailureTimer_Tick(object? sender, EventArgs e)
    {
        _downloadFailureTimer.Stop();
        PresentDownloadTaskbarProgress();
    }

    private void DisposeDesktopBridge()
    {
        if (_desktopBridge is null)
        {
            return;
        }

        _desktopBridge.Ready -= DesktopBridge_Ready;
        _desktopBridge.ThemeChanged -= DesktopBridge_ThemeChanged;
        _desktopBridge.OpenDownloadedFileRequested -= DesktopBridge_OpenDownloadedFileRequested;
        _desktopBridge.PrepareDownloadedFileRequested -= DesktopBridge_PrepareDownloadedFileRequested;
        _desktopBridge.ShellStatusChanged -= DesktopBridge_ShellStatusChanged;
        _desktopBridge.QuickRoutesChanged -= DesktopBridge_QuickRoutesChanged;
        _desktopBridge.PrintCurrentDocumentRequested -= DesktopBridge_PrintCurrentDocumentRequested;
        _desktopBridge.DocumentPrintRequested -= DesktopBridge_DocumentPrintRequested;
        _desktopBridge.EquipmentQrPrintRequested -= DesktopBridge_EquipmentQrPrintRequested;
        _desktopBridge.OpenDownloadsRequested -= DesktopBridge_OpenDownloadsRequested;
        _desktopBridge.OpenDiagnosticsRequested -= DesktopBridge_OpenDiagnosticsRequested;
        _desktopBridge.CheckForUpdatesRequested -= DesktopBridge_CheckForUpdatesRequested;
        _desktopBridge.OpenCurrentInBrowserRequested -= DesktopBridge_OpenCurrentInBrowserRequested;
        _desktopBridge.MailComposeWindowRequested -= DesktopBridge_MailComposeWindowRequested;
        _desktopBridge.WorkspaceWindowRequested -= DesktopBridge_WorkspaceWindowRequested;
        _desktopBridge.WorkspaceChromeChanged -= DesktopBridge_WorkspaceChromeChanged;
        _desktopBridge.Dispose();
        _desktopBridge = null;
    }

    private void Window_Closed(object? sender, EventArgs e)
    {
        _windowManager.WindowAvailabilityChanged -= WindowManager_WindowAvailabilityChanged;
        _downloads.Changed -= Downloads_Changed;
        _downloadFailureTimer.Stop();
        _downloadFailureTimer.Tick -= DownloadFailureTimer_Tick;
        CancelNavigationTimeout();
        _shutdown.Cancel();
        _windowSource?.RemoveHook(WindowMessageHook);
        _windowSource = null;
        DisposeDesktopBridge();
        _webViewHost.Dispose();
        _webView = null;
        _shutdown.Dispose();
        DesktopLog.Info("Secondary HUB window closed");
    }

    /// <summary>Элемент вкладки документа в заголовке окна (данные из workspace.chrome).</summary>
    private sealed class WorkspaceTabItem(string id, string title, bool dirty, bool isActive)
    {
        public string Id { get; } = id;

        public string Title { get; } = title;

        public bool Dirty { get; } = dirty;

        public bool IsActive { get; } = isActive;
    }
}

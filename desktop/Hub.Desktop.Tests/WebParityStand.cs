using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Hub.Desktop.Native;
using Hub.Desktop.Native.Api;
using Hub.Desktop.Native.ViewModels;
using Xunit;
using Xunit.Abstractions;

namespace Hub.Desktop.Tests;

/// <summary>
/// Живой стенд паритета: поднимает настоящее HubWindow на реальном HubApiClient
/// против локального e2e-бэкенда и исполняет JSON-команды из каталога.
/// Тест env-гейтован: без HUB_PARITY_BACKEND завершается успехом сразу.
///
/// Запуск:
///   HUB_PARITY_BACKEND=http://127.0.0.1:18001
///   HUB_PARITY_CMD_DIR=&lt;каталог команд&gt;
///   HUB_PARITY_OUT=&lt;каталог кадров&gt;
///   dotnet test --filter "FullyQualifiedName~WebParityStand"
///
/// Командный файл *.cmd.json в CMD_DIR:
///   {"op":"resize","w":1280,"h":720,"left":40,"top":40}
///   {"op":"theme","value":"dark"|"light"}
///   {"op":"select","title":"E2E Пользователь"} | {"op":"select","id":"..."}
///   {"op":"folder","key":"..."}                     ActiveFolderKey
///   {"op":"invoke","path":"Chat.TogglePeerCardCommand","param":null}
///   {"op":"set","path":"Chat.ComposerText","value":"текст"}
///   {"op":"get","path":"Chat.SelectedConversation.Title"}
///   {"op":"send_text","text":"..."}
///   {"op":"shot","name":"x.png"}                    RenderTargetBitmap всего окна
///   {"op":"measure","name":"x.json"}                дамп именованных областей
///   {"op":"wait","ms":500} | {"op":"wait_until","path":"Chat.IsReady","ms":10000}
///   {"op":"quit"}
/// Результат — одноимённый *.done.json {ok, result|error}.
/// </summary>
[Collection("NativeTheme")]
public sealed class WebParityStand
{
    private readonly ITestOutputHelper _output;

    public WebParityStand(ITestOutputHelper output) => _output = output;

    private static readonly string[] MeasureNames =
    {
        "ChatAreaGrid", "SidebarHost", "ChatDropArea", "MessagesList",
        "ComposerInput", "MessageSearchPanel", "GroupSettingsPanel",
        "PeerInfoPanel", "HistoryScrollViewer", "MediaViewerOverlay",
        "HeaderMessageSearchButton",
        "CompactSearchButton", "SidebarSplitter",
        "DeleteCancelButton", "MentionList", "StickerPanel",
    };

    [Fact]
    public void LiveStand()
    {
        var backend = Environment.GetEnvironmentVariable("HUB_PARITY_BACKEND");
        if (string.IsNullOrWhiteSpace(backend))
        {
            return; // env-gated: в обычном прогоне стенд не участвует
        }

        // WEB-99: стенд — только разрешённый тестовый endpoint. Loopback по
        // умолчанию; удалённый хост — только явным HUB_PARITY_ALLOW_REMOTE=1,
        // иначе приёмка молча могла бы уйти на продакшн.
        if (!Uri.TryCreate(backend, UriKind.Absolute, out var backendUri)
            || !IsLoopbackHost(backendUri.Host))
        {
            var allowed = string.Equals(
                Environment.GetEnvironmentVariable("HUB_PARITY_ALLOW_REMOTE"),
                "1", StringComparison.Ordinal);
            Assert.True(
                allowed,
                $"Стенд отказал в endpoint '{backend}': не loopback. "
                + "Для тестового удалённого хоста задайте HUB_PARITY_ALLOW_REMOTE=1.");
        }

        var cmdDir = ResolveCommandDir();
        var outDir = Environment.GetEnvironmentVariable("HUB_PARITY_OUT")
            ?? Path.Combine(cmdDir, "shots");
        var username = Environment.GetEnvironmentVariable("HUB_PARITY_USER") ?? "e2e_admin";
        var password = Environment.GetEnvironmentVariable("HUB_PARITY_PASS") ?? "e2e-local-admin-pass";
        var theme = Environment.GetEnvironmentVariable("HUB_PARITY_THEME") ?? "dark";
        var route = Environment.GetEnvironmentVariable("HUB_PARITY_ROUTE") ?? "/chat";
        var width = double.TryParse(Environment.GetEnvironmentVariable("HUB_PARITY_W"), out var w) ? w : 1280;
        var height = double.TryParse(Environment.GetEnvironmentVariable("HUB_PARITY_H"), out var h) ? h : 720;
        Directory.CreateDirectory(cmdDir);
        Directory.CreateDirectory(outDir);
        _output.WriteLine($"cmdDir={cmdDir}\noutDir={outDir}");
        File.WriteAllText(
            Path.Combine(cmdDir, "stand.meta.json"),
            JsonSerializer.Serialize(new { backend, user = username, startedUtc = DateTimeOffset.UtcNow }));

        Exception? captured = null;
        var thread = new Thread(() =>
        {
            try
            {
                Run(backend, username, password, theme, route, width, height, cmdDir, outDir);
            }
            catch (Exception exception)
            {
                captured = exception;
            }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        Assert.True(thread.Join(TimeSpan.FromMinutes(30)), "Стенд не завершился за 30 минут.");
        Assert.Null(captured);
    }

    /// <summary>
    /// WEB-99: без явного HUB_PARITY_CMD_DIR каждый запуск получает свой
    /// подкаталог %TEMP%/hub-parity-cmd/&lt;время&gt;-&lt;pid&gt;-&lt;guid&gt; —
    /// параллельные прогоны не перехватывают командные файлы друг друга
    /// и не смешивают артефакты. Родитель стабилен: драйвер находит прогоны
    /// по шаблону hub-parity-cmd/*/stand.ready.
    /// </summary>
    internal static string ResolveCommandDir()
    {
        var configured = Environment.GetEnvironmentVariable("HUB_PARITY_CMD_DIR");
        if (!string.IsNullOrWhiteSpace(configured))
        {
            return configured;
        }

        var runId = $"{DateTimeOffset.UtcNow:yyyyMMdd-HHmmss-fff}-"
            + $"{Environment.ProcessId}-{Guid.NewGuid().ToString("N")[..8]}";
        return Path.Combine(Path.GetTempPath(), "hub-parity-cmd", runId);
    }

    /// <summary>
    /// WEB-99: два «параллельных» запуска без явных путей получают разные
    /// каталоги — командный файл одного не доходит до другого.
    /// </summary>
    [Fact]
    public void DefaultCommandDirIsUniquePerRun()
    {
        var saved = Environment.GetEnvironmentVariable("HUB_PARITY_CMD_DIR");
        Environment.SetEnvironmentVariable("HUB_PARITY_CMD_DIR", null);
        try
        {
            var first = ResolveCommandDir();
            var second = ResolveCommandDir();
            Assert.NotEqual(first, second);
            var parent = Path.Combine(Path.GetTempPath(), "hub-parity-cmd");
            Assert.Equal(parent, Path.GetDirectoryName(first));
            Assert.Equal(parent, Path.GetDirectoryName(second));

            Directory.CreateDirectory(first);
            Directory.CreateDirectory(second);
            try
            {
                File.WriteAllText(Path.Combine(first, "probe.cmd.json"), "{}");
                Assert.Single(Directory.GetFiles(first, "*.cmd.json"));
                Assert.Empty(Directory.GetFiles(second, "*.cmd.json"));
            }
            finally
            {
                Directory.Delete(first, recursive: true);
                Directory.Delete(second, recursive: true);
            }
        }
        finally
        {
            Environment.SetEnvironmentVariable("HUB_PARITY_CMD_DIR", saved);
        }
    }

    /// <summary>loopback-хост разрешён стенду без дополнительного флага.</summary>
    private static bool IsLoopbackHost(string host) =>
        string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
        || host is "127.0.0.1" or "::1"
        || host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase);

    private static void Run(
        string backend, string username, string password, string theme, string route,
        double width, double height, string cmdDir, string outDir)
    {
        if (Application.Current is null)
        {
            _ = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        }

        SynchronizationContext.SetSynchronizationContext(
            new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher));
        var themeLog = Path.Combine(cmdDir, "stand.theme.log");
        void LogTheme(string tag) => File.AppendAllText(
            themeLog,
            $"{DateTime.Now:HH:mm:ss.fff} {tag} current={NativeThemeManager.CurrentMode} effective={NativeThemeManager.EffectiveMode}\n");
        NativeThemeManager.EffectiveThemeChanged += (_, _) => LogTheme("flip");
        NativeThemeManager.Apply(theme);
        LogTheme("startup");

        var api = new HubApiClient(new Uri(backend), new MemorySessionStore());
        var loginTask = api.LoginAsync(username, password, CancellationToken.None);
        Pump(loginTask);
        if (loginTask.Result.Session is null)
        {
            throw new InvalidOperationException($"Login failed: {loginTask.Result.Status}");
        }

        var window = new Hub.Desktop.Native.Views.HubWindow(api)
        {
            WindowStartupLocation = WindowStartupLocation.Manual,
            Left = 40,
            Top = 40,
            Width = width,
            Height = height,
        };
        Pump(window.ViewModel.InitializeAsync());
        window.NavigateToRoute(route);
        window.Show();
        window.ViewModel.Chat.DraftStore = new Fakes.FakeChatDraftStore();
        window.ViewModel.Chat.VoiceRecorderFactory =
            () => new Fakes.FakeNativeVoiceRecorder { RecordingDuration = TimeSpan.FromSeconds(3) };
        var vm = window.ViewModel;
        PumpUntil(() => vm.IsReady, TimeSpan.FromSeconds(30));
        PumpUntil(() => vm.Chat.Conversations.Count > 0, TimeSpan.FromSeconds(30));
        // Window_Loaded вызывает InitializeAsync повторно (async void) — вторая
        // LoadPagesAsync добегает позже и ApplySettings() подмешивает theme_mode
        // из профиля /settings/me уже ПОСЛЕ нашего Apply. Ждём вторую загрузку
        // настроек (IsLoading true → false), затем фиксируем тему стенда.
        PumpUntil(() => vm.Settings.IsLoading, TimeSpan.FromSeconds(10));
        PumpUntil(() => !vm.Settings.IsLoading, TimeSpan.FromSeconds(30));
        NativeThemeManager.Apply(theme);
        window.UpdateLayout();
        LogTheme("ready");
        // WEB-99: метаданные прогона рядом с артефактами — версии, роль, тема,
        // DPI; учётные данные в отчёт не пишем (только имя/роль пользователя).
        try
        {
            var meTask = api.GetCurrentUserAsync(CancellationToken.None);
            Pump(meTask);
            var me = meTask.Result;
            File.WriteAllText(
                Path.Combine(cmdDir, "stand.meta.json"),
                JsonSerializer.Serialize(new
                {
                    backend = new Uri(backend).GetLeftPart(UriPartial.Authority),
                    user = api.CurrentSession?.UserName,
                    fullName = api.CurrentSession?.FullName,
                    userRole = me?.Role,
                    theme,
                    route,
                    dpi = VisualTreeHelper.GetDpi(window).PixelsPerInchX,
                    runtime = System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription,
                    os = System.Runtime.InteropServices.RuntimeInformation.OSDescription,
                    assemblyVersion = typeof(WebParityStand).Assembly.GetName().Version?.ToString(),
                    readyUtc = DateTimeOffset.UtcNow,
                }));
        }
        catch
        {
            // Мета необязательна для команд — стенд работает и без неё.
        }

        File.WriteAllText(Path.Combine(cmdDir, "stand.ready"), DateTimeOffset.UtcNow.ToString("O"));

        var done = Path.Combine(cmdDir, "stand.done");
        var retries = new Dictionary<string, int>(StringComparer.Ordinal);
        var busy = false;
        var standTheme = theme;
        var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(90) };
        timer.Tick += (_, _) =>
        {
            if (busy)
            {
                return; // Pump/PumpUntil внутри команды крутят вложенный цикл —
            }           // без флага тик исполнил бы ту же команду повторно.
            busy = true;
            try
            {
                if (File.Exists(done))
                {
                    Dispatcher.CurrentDispatcher.InvokeShutdown();
                    return;
                }

                foreach (var file in Directory.GetFiles(cmdDir, "*.cmd.json").OrderBy(f => f, StringComparer.Ordinal))
                {
                    var name = Path.GetFileName(file);
                    JsonDocument doc;
                    try { doc = JsonDocument.Parse(File.ReadAllText(file)); }
                    catch (Exception readError)
                    {
                        // Файл может быть ещё недописан клиентом — пропускаем до
                        // следующего тика; удаляем лишь после ~5 с неудач подряд.
                        var attempts = retries.TryGetValue(file, out var n) ? n : 0;
                        retries[file] = attempts + 1;
                        if (attempts > 50)
                        {
                            File.Delete(file);
                            retries.Remove(file);
                            File.AppendAllText(Path.Combine(cmdDir, "stand.commands.log"),
                                $"{DateTime.Now:HH:mm:ss.fff} DROP {name} unreadable x{attempts} {readError.GetType().Name}: {readError.Message}\n");
                        }
                        else if (attempts == 1)
                        {
                            File.AppendAllText(Path.Combine(cmdDir, "stand.commands.log"),
                                $"{DateTime.Now:HH:mm:ss.fff} RETRY {name} {readError.GetType().Name}: {readError.Message}\n");
                        }
                        continue;
                    }
                    retries.Remove(file);
                    // Замеры/кадры детерминированы: перед ними возвращаем тему
                    // стенда — любой запоздалый ApplySettings не портит съёмку.
                    var opName = doc.RootElement.TryGetProperty("op", out var opEl)
                        ? opEl.GetString() : null;
                    if (opName is "shot" or "measure")
                    {
                        NativeThemeManager.Apply(standTheme);
                    }
                    Dictionary<string, object?> result;
                    try
                    {
                        result = Execute(window, api, doc.RootElement, outDir);
                    }
                    catch (Exception execError)
                    {
                        // Одна падающая команда не должна блокировать очередь:
                        // отвечаем ok=false, файл удаляется ниже на общем пути.
                        File.AppendAllText(Path.Combine(cmdDir, "stand.errors.log"),
                            $"{DateTime.Now:HH:mm:ss.fff} EXEC {name}: {execError}\n");
                        result = Fail($"{execError.GetType().Name}: {execError.Message}");
                    }
                    if (opName == "theme" && result.TryGetValue("ok", out var okFlag) && okFlag is true)
                    {
                        standTheme = doc.RootElement.TryGetProperty("value", out var vEl)
                            ? vEl.GetString() ?? standTheme
                            : standTheme;
                    }
                    File.WriteAllText(
                        Path.Combine(cmdDir, name[..^".cmd.json".Length] + ".done.json"),
                        JsonSerializer.Serialize(result));
                    File.AppendAllText(Path.Combine(cmdDir, "stand.commands.log"),
                        $"{DateTime.Now:HH:mm:ss.fff} DONE {name} ok={result["ok"]}\n");
                    File.Delete(file);
                    if (result.TryGetValue("quit", out var q) && q is true)
                    {
                        Dispatcher.CurrentDispatcher.InvokeShutdown();
                        return;
                    }
                }
            }
            catch (Exception exception)
            {
                File.AppendAllText(Path.Combine(cmdDir, "stand.errors.log"), exception + Environment.NewLine);
            }
            finally
            {
                busy = false;
            }
        };
        timer.Start();
        Dispatcher.Run();
        window.Close();
        File.WriteAllText(Path.Combine(cmdDir, "stand.exited"), DateTimeOffset.UtcNow.ToString("O"));
    }

    private static Dictionary<string, object?> Execute(
        Hub.Desktop.Native.Views.HubWindow window,
        HubApiClient api,
        JsonElement cmd,
        string outDir)
    {
        var op = cmd.TryGetProperty("op", out var o) ? o.GetString() : null;
        var vm = window.ViewModel;
        switch (op)
        {
            case "resize":
                window.Width = GetDouble(cmd, "w", window.Width);
                window.Height = GetDouble(cmd, "h", window.Height);
                if (cmd.TryGetProperty("left", out var l)) window.Left = l.GetDouble();
                if (cmd.TryGetProperty("top", out var t)) window.Top = t.GetDouble();
                window.UpdateLayout();
                return Ok(new { window.Width, window.Height });

            case "theme":
                NativeThemeManager.Apply(GetStr(cmd, "value", "dark"));
                window.UpdateLayout();
                return Ok(NativeThemeManager.EffectiveMode);

            case "select":
            {
                object? target = null;
                if (cmd.TryGetProperty("id", out var idEl))
                {
                    var id = idEl.GetString();
                    target = vm.Chat.Conversations.FirstOrDefault(c => c.Id == id);
                }
                else
                {
                    var title = GetStr(cmd, "title", "");
                    target = vm.Chat.Conversations.FirstOrDefault(
                        c => c.Title?.Contains(title, StringComparison.OrdinalIgnoreCase) == true);
                }

                if (target is null)
                {
                    var names = string.Join("|", vm.Chat.Conversations.Select(c => c.Title).Take(20));
                    return Fail($"conversation not found; have: {names}");
                }

                vm.Chat.SelectedConversation = (ConversationItemViewModel)target;
                PumpUntil(() => vm.Chat.Messages.Count > 0 || vm.Chat.IsMessagesEmpty
                    || vm.Chat.HasHistoryError, TimeSpan.FromSeconds(15));
                window.UpdateLayout();
                return Ok(vm.Chat.SelectedConversation?.Title);
            }

            case "folder":
                vm.Chat.ActiveFolderKey = GetStr(cmd, "key", "");
                window.UpdateLayout();
                return Ok(vm.Chat.ActiveFolderKey);

            case "nav":
                window.SetNavigationPaneCollapsed(
                    cmd.TryGetProperty("collapsed", out var c) && c.ValueKind == JsonValueKind.True);
                window.UpdateLayout();
                return Ok("nav");

            case "route":
                // Повторная навигация: Window_Loaded второй InitializeAsync может
                // вернуть роут на "/home" после стартового NavigateToRoute.
                window.NavigateToRoute(GetStr(cmd, "route", "/chat"));
                window.UpdateLayout();
                return Ok("route");

            case "invoke":
            {
                var target = Resolve(vm, GetStr(cmd, "path", ""));
                if (target is ICommand command)
                {
                    var param = cmd.TryGetProperty("param", out var p) && p.ValueKind == JsonValueKind.String
                        ? p.GetString()
                        : null;
                    if (!command.CanExecute(param))
                    {
                        return Fail("command CanExecute=false");
                    }

                    command.Execute(param);
                    window.UpdateLayout();
                    return Ok("executed");
                }

                return Fail($"not a command: {target?.GetType().Name ?? "null"}");
            }

            case "msg_cmd":
            {
                // Команда над элементом ленты: {"op":"msg_cmd","cmd":"BeginReplyCommand",
                //   "index":-1} | {"own":true} | {"id":"<messageId>"}.
                var messages = vm.Chat.Messages.OfType<ChatMessageViewModel>().ToList();
                ChatMessageViewModel? target = null;
                if (cmd.TryGetProperty("id", out var midEl))
                {
                    var mid = midEl.GetString();
                    target = messages.FirstOrDefault(m => m.Id == mid);
                }
                else if (cmd.TryGetProperty("own", out var ownEl) && ownEl.ValueKind == JsonValueKind.True)
                {
                    target = messages.LastOrDefault(m => m.IsOwn);
                }
                else
                {
                    var index = (int)GetDouble(cmd, "index", -1);
                    var resolved = index < 0 ? messages.Count + index : index;
                    target = resolved >= 0 && resolved < messages.Count ? messages[resolved] : null;
                }

                if (target is null)
                {
                    return Fail($"message not found; count={messages.Count}");
                }

                var cmdName = GetStr(cmd, "cmd", "");
                var cmdProp = vm.Chat.GetType().GetProperty(cmdName);
                if (cmdProp?.GetValue(vm.Chat) is ICommand messageCommand)
                {
                    if (!messageCommand.CanExecute(target))
                    {
                        return Fail($"command {cmdName} CanExecute=false");
                    }

                    messageCommand.Execute(target);
                    window.UpdateLayout();
                    return Ok($"executed {cmdName}");
                }

                // Команды самого сообщения (OpenReplyTargetCommand и др. —
                // клик по цитате в пузыре идёт без параметра). ReactionCommand
                // принимает строку эмодзи через "param":"👍". Вложенные пути
                // с индексаторами — "PollOptions[0].VoteCommand" — резолвит Resolve.
                if (Resolve(target, cmdName) is ICommand bubbleCommand)
                {
                    var bubbleParam = cmd.TryGetProperty("param", out var bp)
                        && bp.ValueKind == JsonValueKind.String
                            ? bp.GetString()
                            : null;
                    if (!bubbleCommand.CanExecute(bubbleParam))
                    {
                        return Fail($"command {cmdName} CanExecute=false");
                    }

                    bubbleCommand.Execute(bubbleParam);
                    window.UpdateLayout();
                    return Ok($"executed {cmdName} on message");
                }

                return Fail($"command {cmdName} not found on Chat or message");
            }

            case "pending_cmd":
            {
                // Команда над строкой очереди вложений модала подтверждения:
                // {"op":"pending_cmd","cmd":"BeginEditPendingAttachmentCommand","index":0}.
                var pending = vm.Chat.PendingAttachments.ToList();
                var pendingIndex = (int)GetDouble(cmd, "index", -1);
                var resolvedPending = pendingIndex < 0 ? pending.Count + pendingIndex : pendingIndex;
                if (resolvedPending < 0 || resolvedPending >= pending.Count)
                {
                    return Fail($"pending attachment not found; count={pending.Count}");
                }

                var pendingItem = pending[resolvedPending];
                var pendingCmdName = GetStr(cmd, "cmd", "");
                if (vm.Chat.GetType().GetProperty(pendingCmdName)?.GetValue(vm.Chat) is ICommand pendingCommand)
                {
                    if (!pendingCommand.CanExecute(pendingItem))
                    {
                        return Fail($"command {pendingCmdName} CanExecute=false");
                    }

                    pendingCommand.Execute(pendingItem);
                    window.UpdateLayout();
                    return Ok($"executed {pendingCmdName}");
                }

                return Fail($"command {pendingCmdName} not found on Chat");
            }

            case "people_cmd":
            {
                // Команда над строкой «Люди» сайдбар-поиска:
                // {"op":"people_cmd","cmd":"PickUserCommand","index":0}.
                var people = vm.Chat.SidebarFoundUsers.ToList();
                var index = (int)GetDouble(cmd, "index", 0);
                var target = index >= 0 && index < people.Count ? people[index] : null;
                if (target is null)
                {
                    return Fail($"person not found; count={people.Count}");
                }

                var cmdName = GetStr(cmd, "cmd", "PickUserCommand");
                var cmdProp = vm.Chat.GetType().GetProperty(cmdName);
                if (cmdProp?.GetValue(vm.Chat) is ICommand peopleCommand)
                {
                    if (!peopleCommand.CanExecute(target))
                    {
                        return Fail($"command {cmdName} CanExecute=false");
                    }

                    peopleCommand.Execute(target);
                    window.UpdateLayout();
                    return Ok($"executed {cmdName} on {target.DisplayName}");
                }

                return Fail($"command {cmdName} not found on Chat");
            }

            case "forward_pick":
            {
                // Выбор цели пересылки: {"op":"forward_pick","index":0}
                // по коллекции Chat.ForwardTargets → PickForwardTargetCommand.
                var targets = vm.Chat.ForwardTargets.ToList();
                var fwdIndex = (int)GetDouble(cmd, "index", 0);
                var fwdTarget = fwdIndex >= 0 && fwdIndex < targets.Count ? targets[fwdIndex] : null;
                if (fwdTarget is null)
                {
                    return Fail($"forward target not found; count={targets.Count}");
                }

                var pickCmd = vm.Chat.PickForwardTargetCommand;
                if (!pickCmd.CanExecute(fwdTarget))
                {
                    return Fail($"PickForwardTargetCommand CanExecute=false");
                }

                pickCmd.Execute(fwdTarget);
                window.UpdateLayout();
                return Ok($"picked {fwdTarget.Title}");
            }

            case "ctx_open":
            {
                // Открыть реальное контекстное меню пузыря и вернуть пункты:
                // {"op":"ctx_open","index":-1}|{"own":true}|{"id":"<mid>"}.
                // result: {items:[header…]} — проверка набора действий и обрезки у края.
                var ctxMessages = vm.Chat.Messages.OfType<ChatMessageViewModel>().ToList();
                ChatMessageViewModel? ctxTarget = null;
                if (cmd.TryGetProperty("id", out var ctxIdEl))
                {
                    ctxTarget = ctxMessages.FirstOrDefault(m => m.Id == ctxIdEl.GetString());
                }
                else if (cmd.TryGetProperty("own", out var ctxOwnEl) && ctxOwnEl.ValueKind == JsonValueKind.True)
                {
                    ctxTarget = ctxMessages.LastOrDefault(m => m.IsOwn);
                }
                else
                {
                    var ctxIdx = (int)GetDouble(cmd, "index", -1);
                    var resolvedIdx = ctxIdx < 0 ? ctxMessages.Count + ctxIdx : ctxIdx;
                    ctxTarget = resolvedIdx >= 0 && resolvedIdx < ctxMessages.Count
                        ? ctxMessages[resolvedIdx]
                        : null;
                }

                if (ctxTarget is null)
                {
                    return Fail($"message not found; count={ctxMessages.Count}");
                }

                if (FindNamed(window, "MessagesList") is not System.Windows.Controls.ListBox list)
                {
                    return Fail("MessagesList not found");
                }

                var itemIndex = ctxMessages.IndexOf(ctxTarget);
                if (list.ItemContainerGenerator.ContainerFromIndex(itemIndex) is not DependencyObject container)
                {
                    return Fail($"container not realized; index={itemIndex}");
                }

                FrameworkElement? menuHost = null;
                var pendingHosts = new Queue<DependencyObject>();
                pendingHosts.Enqueue(container);
                while (pendingHosts.Count > 0 && menuHost is null)
                {
                    var current = pendingHosts.Dequeue();
                    if (current is FrameworkElement element && element.ContextMenu is not null)
                    {
                        menuHost = element;
                        continue;
                    }

                    for (var i = 0; i < VisualTreeHelper.GetChildrenCount(current); i++)
                    {
                        pendingHosts.Enqueue(VisualTreeHelper.GetChild(current, i));
                    }
                }

                if (menuHost?.ContextMenu is not { } contextMenu)
                {
                    return Fail("no context menu under container");
                }

                // При программном IsOpen PlacementTarget не выставляется сам —
                // без него биндинги пунктов теряют DataContext и всё видно сразу.
                contextMenu.PlacementTarget = menuHost;
                contextMenu.IsOpen = true;
                window.UpdateLayout();
                var items = contextMenu.Items.OfType<MenuItem>()
                    .Where(item => item.IsVisible)
                    .Select(item => item.Header?.ToString() ?? string.Empty)
                    .ToList();

                // Экранный прямоугольник popup: проверка, что меню целиком
                // помещается в пределы экрана (UI-029 — край окна без обрезки).
                object? menuRect = null;
                {
                    var firstItem = contextMenu.Items.OfType<MenuItem>()
                        .FirstOrDefault(item => item.IsVisible);
                    if (firstItem is not null)
                    {
                        DependencyObject root = firstItem;
                        while (VisualTreeHelper.GetParent(root) is { } parent)
                        {
                            root = parent;
                        }

                        if (root is Visual rootVisual)
                        {
                            var bounds = VisualTreeHelper.GetDescendantBounds(rootVisual);
                            var origin = rootVisual.PointToScreen(new Point(bounds.X, bounds.Y));
                            menuRect = new
                            {
                                x = Math.Round(origin.X, 1),
                                y = Math.Round(origin.Y, 1),
                                w = Math.Round(bounds.Width, 1),
                                h = Math.Round(bounds.Height, 1),
                                screenW = Math.Round(SystemParameters.WorkArea.Width, 1),
                                screenH = Math.Round(SystemParameters.WorkArea.Height, 1),
                            };
                        }
                    }
                }

                // Меню — отдельный popup-HWND: оконный RenderTargetBitmap его не
                // ловит, поэтому рендерим визуал самого popup-дерева.
                string? shotPath = null;
                var shotName = GetStr(cmd, "shot", "");
                if (!string.IsNullOrEmpty(shotName))
                {
                    var firstItem = contextMenu.Items.OfType<MenuItem>()
                        .FirstOrDefault(item => item.IsVisible);
                    if (firstItem is not null)
                    {
                        DependencyObject root = firstItem;
                        while (VisualTreeHelper.GetParent(root) is { } parent)
                        {
                            root = parent;
                        }

                        if (root is Visual rootVisual)
                        {
                            var bounds = VisualTreeHelper.GetDescendantBounds(rootVisual);
                            if (bounds is { Width: > 1, Height: > 1 })
                            {
                                var rtb = new RenderTargetBitmap(
                                    (int)Math.Ceiling(bounds.Width),
                                    (int)Math.Ceiling(bounds.Height),
                                    96, 96, PixelFormats.Pbgra32);
                                rtb.Render(rootVisual);
                                var encoder = new PngBitmapEncoder();
                                encoder.Frames.Add(BitmapFrame.Create(rtb));
                                shotPath = Path.Combine(outDir, shotName);
                                Directory.CreateDirectory(outDir);
                                using (var stream = File.Create(shotPath))
                                {
                                    encoder.Save(stream);
                                }
                            }
                        }
                    }
                }

                return Ok(new { items, shot = shotPath, rect = menuRect });
            }

            case "key":
            {
                // Реальный ввод через конвейер InputManager: {"op":"key","key":"Tab",
                //   "mods":"ctrl"} — модификаторы жмутся как настоящие KeyDown/KeyUp.
                var keyName = GetStr(cmd, "key", "Tab");
                var key = (Key)Enum.Parse(typeof(Key), keyName, true);
                var mods = GetStr(cmd, "mods", "").Split(
                    ',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                var modKeys = new List<Key>();
                foreach (var m in mods)
                {
                    modKeys.Add(m.Equals("ctrl", StringComparison.OrdinalIgnoreCase) ? Key.LeftCtrl
                        : m.Equals("shift", StringComparison.OrdinalIgnoreCase) ? Key.LeftShift
                        : m.Equals("alt", StringComparison.OrdinalIgnoreCase) ? Key.LeftAlt
                        : (Key)Enum.Parse(typeof(Key), m, true));
                }

                var source = PresentationSource.FromVisual(window)
                    ?? throw new InvalidOperationException("no presentation source");
                void SendKey(Key k, RoutedEvent routed)
                {
                    var args = new KeyEventArgs(Keyboard.PrimaryDevice, source, 0, k)
                    {
                        RoutedEvent = routed,
                    };
                    _ = InputManager.Current.ProcessInput(args);
                }

                foreach (var m in modKeys) SendKey(m, Keyboard.KeyDownEvent);
                SendKey(key, Keyboard.KeyDownEvent);
                SendKey(key, Keyboard.KeyUpEvent);
                foreach (var m in modKeys) SendKey(m, Keyboard.KeyUpEvent);
                window.UpdateLayout();
                return Ok($"key {keyName}");
            }

            case "key_os":
            {
                // Настоящий ввод ОС через keybd_event: Keyboard.Modifiers видит
                // модификаторы (нужно для Ctrl+F и прочих сочетаний). Требует,
                // чтобы окно стенда было foreground — проверяем GetForegroundWindow.
                var keyName = GetStr(cmd, "key", "F");
                var key = (Key)Enum.Parse(typeof(Key), keyName, true);
                var mods = GetStr(cmd, "mods", "").Split(
                    ',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                var modKeys = mods.Select(m =>
                        m.Equals("ctrl", StringComparison.OrdinalIgnoreCase) ? Key.LeftCtrl
                        : m.Equals("shift", StringComparison.OrdinalIgnoreCase) ? Key.LeftShift
                        : m.Equals("alt", StringComparison.OrdinalIgnoreCase) ? Key.LeftAlt
                        : (Key)Enum.Parse(typeof(Key), m, true))
                    .ToList();
                var hwnd = new System.Windows.Interop.WindowInteropHelper(window).Handle;
                // WPF-активация + foreground-lock трюк: право на SetForegroundWindow
                // получает процесс, последним генерировавший ввод (тап безобидного Ctrl).
                _ = window.Activate();
                keybd_event(0x11, 0, 0, UIntPtr.Zero);
                keybd_event(0x11, 0, KeyeventfKeyup, UIntPtr.Zero);
                Thread.Sleep(50);
                _ = SetForegroundWindow(hwnd);
                PumpUntil(() => false, TimeSpan.FromMilliseconds(250));
                if (GetForegroundWindow() != hwnd)
                {
                    _ = SetForegroundWindow(hwnd);
                    PumpUntil(() => false, TimeSpan.FromMilliseconds(250));
                }

                if (GetForegroundWindow() != hwnd)
                {
                    return Fail("window is not foreground; OS input would go elsewhere");
                }

                byte Vk(Key k) => (byte)KeyInterop.VirtualKeyFromKey(k);
                foreach (var m in modKeys)
                {
                    keybd_event(Vk(m), 0, 0, UIntPtr.Zero);
                    Thread.Sleep(15);
                }

                keybd_event(Vk(key), 0, 0, UIntPtr.Zero);
                Thread.Sleep(15);
                keybd_event(Vk(key), 0, KeyeventfKeyup, UIntPtr.Zero);
                foreach (var m in modKeys)
                {
                    keybd_event(Vk(m), 0, KeyeventfKeyup, UIntPtr.Zero);
                    Thread.Sleep(15);
                }

                PumpUntil(() => false, TimeSpan.FromMilliseconds(150));
                window.UpdateLayout();
                return Ok($"key_os {keyName}; focused={Keyboard.FocusedElement?.GetType().Name}");
            }

            case "mouse_wheel":
            {
                // Настоящее колесо ОС (mouse_event MOUSEEVENTF_WHEEL) над лентой —
                // идёт через MessagesList_PreviewMouseWheel → ScrollChanged →
                // QueueOlderHistory, как у пользователя с мышью.
                var elName = GetStr(cmd, "element", "MessagesList");
                var el = (FindNamed(window, elName) ?? FindByAutomationName(window, elName))
                    as FrameworkElement;
                if (el is null)
                {
                    return Fail($"element not found: {elName}");
                }

                var wheelDelta = (int)GetDouble(cmd, "delta", 120);
                var clicks = (int)GetDouble(cmd, "clicks", 1);
                var hwnd = new System.Windows.Interop.WindowInteropHelper(window).Handle;
                _ = window.Activate();
                keybd_event(0x11, 0, 0, UIntPtr.Zero);
                keybd_event(0x11, 0, KeyeventfKeyup, UIntPtr.Zero);
                Thread.Sleep(50);
                _ = SetForegroundWindow(hwnd);
                PumpUntil(() => false, TimeSpan.FromMilliseconds(250));
                if (GetForegroundWindow() != hwnd)
                {
                    _ = SetForegroundWindow(hwnd);
                    PumpUntil(() => false, TimeSpan.FromMilliseconds(250));
                }

                if (GetForegroundWindow() != hwnd)
                {
                    return Fail("window is not foreground; OS input would go elsewhere");
                }

                var pt = el.PointToScreen(
                    new System.Windows.Point(el.ActualWidth / 2, el.ActualHeight / 2));
                _ = SetCursorPos((int)pt.X, (int)pt.Y);
                Thread.Sleep(60);
                for (var i = 0; i < clicks; i++)
                {
                    var input = new INPUT
                    {
                        type = InputMouse,
                        mi = new MOUSEINPUT
                        {
                            dwFlags = MouseeventfWheel,
                            mouseData = wheelDelta,
                        },
                    };
                    _ = SendInput(
                        1, new[] { input },
                        System.Runtime.InteropServices.Marshal.SizeOf<INPUT>());
                    Thread.Sleep(80);
                }

                PumpUntil(() => false, TimeSpan.FromMilliseconds(150));
                window.UpdateLayout();
                return Ok($"wheel {wheelDelta}x{clicks} at {(int)pt.X},{(int)pt.Y}");
            }

            case "focus_el":
            {
                // Поставить фокус на элемент: {"op":"focus_el","name":"ComposerInput"}
                // — по x:Name, фолбэк на AutomationProperties.Name.
                var elName = GetStr(cmd, "name", "");
                var el = (FindNamed(window, elName) ?? FindByAutomationName(window, elName))
                    as UIElement;
                if (el is null)
                {
                    return Fail($"element not found: {elName}");
                }

                _ = el.Focus();
                window.UpdateLayout();
                return Ok($"focused {elName}: {Keyboard.FocusedElement?.GetType().Name}");
            }

            case "focus":
            {
                var focused = Keyboard.FocusedElement;
                var scope = FocusManager.GetFocusedElement(window);
                string Describe(object? element)
                {
                    if (element is not FrameworkElement fe)
                    {
                        return element?.GetType().Name ?? "null";
                    }

                    var automationName = System.Windows.Automation
                        .AutomationProperties.GetName(fe);
                    var content = fe is System.Windows.Controls.ContentControl cc
                        ? cc.Content?.ToString()
                        : null;
                    DependencyObject walker = fe;
                    string? ancestor = null;
                    while (walker is not null && string.IsNullOrEmpty(ancestor))
                    {
                        walker = walker is Visual or System.Windows.Media.Media3D.Visual3D
                            ? VisualTreeHelper.GetParent(walker)
                            : LogicalTreeHelper.GetParent(walker);
                        if (walker is FrameworkElement parent && !string.IsNullOrEmpty(parent.Name))
                        {
                            ancestor = $"{parent.GetType().Name}:{parent.Name}";
                        }
                    }

                    return $"{fe.GetType().Name}:{fe.Name} auto=\"{automationName}\" content=\"{content}\" under={ancestor}";
                }

                return Ok(new
                {
                    keyboard = Describe(focused),
                    scope = Describe(scope),
                    keyboardModifiers = Keyboard.Modifiers.ToString(),
                });
            }

            case "set":
            {
                SetProp(vm, GetStr(cmd, "path", ""), cmd.GetProperty("value"));
                window.UpdateLayout();
                return Ok("set");
            }

            case "get":
            {
                var target = Resolve(vm, GetStr(cmd, "path", ""));
                return Ok(target?.ToString());
            }

            case "drop":
            {
                // {"op":"drop","paths":["C:\\a.png",...]} — файловый ввод
                // (скрепка/вставка/drop сходятся в AttachDroppedFilesCommand →
                //  общий модал подтверждения). OS-DnD в неинтерактивной сессии
                // не синтезируется.
                var paths = cmd.TryGetProperty("paths", out var pathsEl)
                    && pathsEl.ValueKind == JsonValueKind.Array
                        ? pathsEl.EnumerateArray()
                            .Select(e => e.GetString() ?? "")
                            .Where(s => s.Length > 0)
                            .ToArray()
                        : [];
                var dropCommand = vm.Chat.AttachDroppedFilesCommand;
                if (!dropCommand.CanExecute(paths))
                {
                    return Fail("AttachDroppedFilesCommand CanExecute=false");
                }

                dropCommand.Execute(paths);
                PumpUntil(() => vm.Chat.IsAttachmentConfirmOpen
                    || !string.IsNullOrEmpty(vm.Chat.BannerErrorText),
                    TimeSpan.FromSeconds(15));
                window.UpdateLayout();
                return Ok(vm.Chat.PendingAttachmentTitleText);
            }

            case "send_text":
                vm.Chat.ComposerText = GetStr(cmd, "text", "");
                vm.Chat.SendCommand.Execute(null);
                PumpUntil(() => string.IsNullOrEmpty(vm.Chat.ComposerText)
                    || !vm.Chat.IsSending, TimeSpan.FromSeconds(15));
                window.UpdateLayout();
                return Ok("sent");

            case "shot":
            {
                var name = GetStr(cmd, "name", "shot.png");
                window.UpdateLayout();
                Dispatcher.CurrentDispatcher.Invoke(
                    DispatcherPriority.Render, new Action(() => { }));
                SaveWindowPng(window, Path.Combine(outDir, name));
                return Ok(name);
            }

            case "measure":
            {
                var name = GetStr(cmd, "name", "measure.json");
                var names = cmd.TryGetProperty("names", out var ns) && ns.ValueKind == JsonValueKind.Array
                    ? ns.EnumerateArray().Select(e => e.GetString() ?? "").ToArray()
                    : MeasureNames;
                var dump = Measure(window, names);
                File.WriteAllText(Path.Combine(outDir, name), JsonSerializer.Serialize(dump, new JsonSerializerOptions { WriteIndented = true }));
                return Ok(name);
            }

            case "scroll":
            {
                // Прокрутка области: {"op":"scroll","element":"MessagesList",
                //   "to":"top"|"offset":N|"delta":N} через внутренний ScrollViewer.
                // Дельта вверх при offset<=160 триггерит автоподгрузку истории,
                // как колесо мыши (QueueOlderHistory → LoadOlderCommand).
                var hostName = GetStr(cmd, "element", "MessagesList");
                var host = (FindNamed(window, hostName) as DependencyObject) ?? window;
                ScrollViewer? sv = null;
                var pending = new Queue<DependencyObject>();
                pending.Enqueue(host);
                while (pending.Count > 0 && sv is null)
                {
                    var current = pending.Dequeue();
                    if (current is ScrollViewer found)
                    {
                        sv = found;
                        break;
                    }

                    for (var i = 0; i < VisualTreeHelper.GetChildrenCount(current); i++)
                    {
                        pending.Enqueue(VisualTreeHelper.GetChild(current, i));
                    }
                }

                if (sv is null)
                {
                    return Fail($"no ScrollViewer under {hostName}");
                }

                if (GetStr(cmd, "to", "") == "top")
                {
                    sv.ScrollToTop();
                }
                else if (cmd.TryGetProperty("offset", out var offsetEl))
                {
                    sv.ScrollToVerticalOffset(offsetEl.GetDouble());
                }
                else if (cmd.TryGetProperty("delta", out var deltaEl))
                {
                    sv.ScrollToVerticalOffset(sv.VerticalOffset + deltaEl.GetDouble());
                }

                window.UpdateLayout();
                return Ok(new
                {
                    sv.VerticalOffset,
                    sv.ScrollableHeight,
                    sv.ViewportHeight,
                    sv.ExtentHeight,
                });
            }

            case "rows":
            {
                // Реализованные строки MessagesList: [{index, auto, y, h}] —
                // якорь для проверки стабильности позиции при догрузке (UI-020).
                if (FindNamed(window, "MessagesList") is not System.Windows.Controls.ListBox list)
                {
                    return Fail("MessagesList not found");
                }

                var rows = new List<object>();
                for (var i = 0; i < list.Items.Count; i++)
                {
                    if (list.ItemContainerGenerator.ContainerFromIndex(i)
                        is FrameworkElement container && container.IsVisible)
                    {
                        var top = container.TransformToAncestor(list)
                            .Transform(new Point(0, 0));
                        rows.Add(new
                        {
                            index = i,
                            auto = System.Windows.Automation.AutomationProperties
                                .GetName(container),
                            y = Math.Round(top.Y, 1),
                            h = Math.Round(container.RenderSize.Height, 1),
                        });
                    }
                }

                return Ok(rows);
            }

            case "wait":
                PumpUntil(() => false, TimeSpan.FromMilliseconds(GetDouble(cmd, "ms", 200)));
                return Ok("waited");

            case "wait_until":
            {
                var path = GetStr(cmd, "path", "");
                var timeout = TimeSpan.FromMilliseconds(GetDouble(cmd, "ms", 10000));
                var deadline = DateTime.UtcNow + timeout;
                object? value = null;
                while (DateTime.UtcNow < deadline)
                {
                    value = Resolve(vm, path);
                    var truthy = value is bool b ? b : value is not null;
                    if (truthy) return Ok(value?.ToString());
                    PumpUntil(() => false, TimeSpan.FromMilliseconds(60));
                }

                return Fail($"timeout waiting {path}; last={value}");
            }

            case "quit":
                return OkQuit();

            default:
                return Fail($"unknown op {op}");
        }
    }

    private static Dictionary<string, object?> Ok(object? result) =>
        new() { ["ok"] = true, ["result"] = result };

    private static Dictionary<string, object?> OkQuit() =>
        new() { ["ok"] = true, ["quit"] = true };

    private static Dictionary<string, object?> Fail(string error) =>
        new() { ["ok"] = false, ["error"] = error };

    private static string GetStr(JsonElement cmd, string name, string fallback) =>
        cmd.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString() ?? fallback
            : fallback;

    private static double GetDouble(JsonElement cmd, string name, double fallback) =>
        cmd.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number
            ? v.GetDouble()
            : fallback;

    private static object? Resolve(object root, string path)
    {
        object? current = root;
        foreach (var part in path.Split('.', StringSplitOptions.RemoveEmptyEntries))
        {
            if (current is null) return null;
            var bracket = part.IndexOf('[');
            var name = bracket >= 0 ? part[..bracket] : part;
            if (name.Length > 0)
            {
                var prop = current.GetType().GetProperty(name,
                    System.Reflection.BindingFlags.Public
                    | System.Reflection.BindingFlags.NonPublic
                    | System.Reflection.BindingFlags.Instance);
                if (prop is null) return null;
                current = prop.GetValue(current);
            }

            // "Messages[0]" — индексатор по коллекции/IList.
            if (bracket >= 0 && current is not null)
            {
                var end = part.IndexOf(']', bracket);
                if (end < 0
                    || !int.TryParse(part[(bracket + 1)..end], out var idx)
                    || current is not System.Collections.IList list
                    || idx < 0 || idx >= list.Count)
                {
                    return null;
                }

                current = list[idx];
            }
        }

        return current;
    }

    private static void SetProp(object root, string path, JsonElement value)
    {
        // Родительский путь — через Resolve: поддерживаются индексаторы
        // ("Chat.PollOptions[0].Text"), как в get.
        var lastDot = path.LastIndexOf('.');
        var parentPath = lastDot > 0 ? path[..lastDot] : string.Empty;
        var leaf = lastDot > 0 ? path[(lastDot + 1)..] : path;
        var current = string.IsNullOrEmpty(parentPath) ? root : Resolve(root, parentPath);

        if (current is null) throw new InvalidOperationException($"path root not found: {path}");
        var prop = current.GetType().GetProperty(leaf,
            System.Reflection.BindingFlags.Public
            | System.Reflection.BindingFlags.NonPublic
            | System.Reflection.BindingFlags.Instance)
            ?? throw new InvalidOperationException($"prop not found: {path}");
        object? typed = value.ValueKind switch
        {
            JsonValueKind.String => Convert.ChangeType(value.GetString(), Nullable.GetUnderlyingType(prop.PropertyType) ?? prop.PropertyType),
            JsonValueKind.Number => Convert.ChangeType(value.GetDouble(), Nullable.GetUnderlyingType(prop.PropertyType) ?? prop.PropertyType),
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            JsonValueKind.Null => null,
            _ => value.GetRawText(),
        };
        prop.SetValue(current, typed);
    }

    private static Dictionary<string, object?> Measure(Window window, string[] names)
    {
        var result = new Dictionary<string, object?>
        {
            ["window"] = new
            {
                Width = window.ActualWidth,
                Height = window.ActualHeight,
                Dpi = VisualTreeHelper.GetDpi(window).PixelsPerInchX,
            },
        };
        var found = new Dictionary<string, object?>();
        foreach (var name in names)
        {
            var el = FindNamed(window, name);
            if (el is null) continue;
            var topLeft = el.TransformToAncestor(window).Transform(new Point(0, 0));
            found[name] = new
            {
                X = Math.Round(topLeft.X, 1),
                Y = Math.Round(topLeft.Y, 1),
                W = Math.Round(el.RenderSize.Width, 1),
                H = Math.Round(el.RenderSize.Height, 1),
                Visible = el.IsVisible,
            };
        }

        result["elements"] = found;
        var chatVm = window is Hub.Desktop.Native.Views.HubWindow hub ? hub.ViewModel.Chat : null;
        result["vm"] = chatVm is null ? null : new
        {
            chatVm.SelectedConversation?.Title,
            Messages = chatVm.Messages.Count,
            Conversations = chatVm.Conversations.Count,
            chatVm.ComposerText,
        };
        return result;
    }

    private static FrameworkElement? FindNamed(DependencyObject root, string name)
    {
        if (root is FrameworkElement fe && fe.Name == name) return fe;
        var count = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < count; i++)
        {
            var child = FindNamed(VisualTreeHelper.GetChild(root, i), name);
            if (child is not null) return child;
        }

        return null;
    }

    private static FrameworkElement? FindByAutomationName(DependencyObject root, string name)
    {
        if (root is FrameworkElement fe
            && System.Windows.Automation.AutomationProperties.GetName(fe) == name)
        {
            return fe;
        }

        var count = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < count; i++)
        {
            if (FindByAutomationName(VisualTreeHelper.GetChild(root, i), name) is { } found)
            {
                return found;
            }
        }

        return null;
    }

    /// <summary>Прогоняет диспетчер, пока Task не завершится (STA-ожидание без deadlock).</summary>
    private static void Pump(Task task)
    {
        var frame = new DispatcherFrame();
        _ = task.ContinueWith(_ => frame.Continue = false, TaskScheduler.Default);
        Dispatcher.PushFrame(frame);
        if (task.IsFaulted)
        {
            throw task.Exception!;
        }
    }

    private static void PumpUntil(Func<bool> condition, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (!condition() && DateTime.UtcNow < deadline)
        {
            var frame = new DispatcherFrame();
            var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(30) };
            timer.Tick += (_, _) => frame.Continue = false;
            timer.Start();
            Dispatcher.PushFrame(frame);
            timer.Stop();
        }
    }

    private const uint KeyeventfKeyup = 0x0002;

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(nint hWnd);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();

    private const uint MouseeventfWheel = 0x0800;
    private const uint InputMouse = 0;

    [System.Runtime.InteropServices.StructLayout(
        System.Runtime.InteropServices.LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public int mouseData;
        public uint dwFlags;
        public uint time;
        public nint dwExtraInfo;
    }

    [System.Runtime.InteropServices.StructLayout(
        System.Runtime.InteropServices.LayoutKind.Explicit)]
    private struct INPUT
    {
        [System.Runtime.InteropServices.FieldOffset(0)]
        public uint type;
        [System.Runtime.InteropServices.FieldOffset(8)]
        public MOUSEINPUT mi;
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool SetCursorPos(int x, int y);

    /// <summary>Кадр ровно по клиентскому размеру окна — паритет с веб-вьюпортом.</summary>
    private static void SaveWindowPng(Window window, string path)
    {
        var bitmap = new RenderTargetBitmap(
            Math.Max(1, (int)Math.Ceiling(window.ActualWidth)),
            Math.Max(1, (int)Math.Ceiling(window.ActualHeight)),
            96, 96, PixelFormats.Pbgra32);
        bitmap.Render(window);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using var stream = File.Create(path);
        encoder.Save(stream);
    }

    private static void SavePng(Visual visual, string path)
    {
        var bounds = VisualTreeHelper.GetDescendantBounds(visual);
        var bitmap = new RenderTargetBitmap(
            Math.Max(1, (int)Math.Ceiling(bounds.Width)),
            Math.Max(1, (int)Math.Ceiling(bounds.Height)),
            96, 96, PixelFormats.Pbgra32);
        bitmap.Render(visual);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using var stream = File.Create(path);
        encoder.Save(stream);
    }

    private sealed class MemorySessionStore : INativeSessionStore
    {
        private NativeSession? _session;
        private string? _deviceId;
        public Task<NativeSession?> LoadAsync(CancellationToken cancellationToken) =>
            Task.FromResult(_session);
        public Task SaveAsync(NativeSession session, CancellationToken cancellationToken)
        {
            _session = session;
            return Task.CompletedTask;
        }

        public Task ClearAsync(CancellationToken cancellationToken)
        {
            _session = null;
            return Task.CompletedTask;
        }

        public Task<string> GetOrCreateClientDeviceIdAsync(CancellationToken cancellationToken)
        {
            _deviceId ??= $"parity-stand-{Guid.NewGuid():N}";
            return Task.FromResult(_deviceId);
        }
    }
}

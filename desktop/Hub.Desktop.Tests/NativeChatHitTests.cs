using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;
using Hub.Desktop.Native;
using Hub.Desktop.Native.Api;
using Hub.Desktop.Native.ViewModels;
using Hub.Desktop.Native.Views;
using Hub.Desktop.Tests.Fakes;
using Xunit;

namespace Hub.Desktop.Tests;

/// <summary>
/// WEB-83: физическая граница сайдбар↔композер. InputHitTest — тот же маршрут,
/// что у реального клика/колеса: точка внутри панели обязана попадать в её
/// поддерево, а не проваливаться к ленте/композеру позади. Проверяем expanded,
/// overlay-панель над списком и collapsed-рейл на узком окне.
/// </summary>
[Collection("NativeTheme")]
public sealed class NativeChatHitTests
{
    [Fact]
    public void SidebarBoundaryBlocksInputAtEverySidebarMode()
    {
        Exception? captured = null;
        var thread = new Thread(() =>
        {
            try
            {
                RunScenario();
            }
            catch (Exception exception)
            {
                captured = exception;
            }
            finally
            {
                Dispatcher.FromThread(Thread.CurrentThread)?.InvokeShutdown();
            }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();

        Assert.True(thread.Join(TimeSpan.FromMinutes(2)), "Сценарий не завершился за 2 минуты.");
        Assert.Null(captured);
    }

    private static void RunScenario()
    {
        if (Application.Current is null)
        {
            _ = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        }

        SynchronizationContext.SetSynchronizationContext(
            new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher));
        NativeThemeManager.Apply("dark");

        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2"), Conv("c3")],
            },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "c1", DateTimeOffset.UtcNow.AddMinutes(-3)),
                    Msg("m2", "c1", DateTimeOffset.UtcNow.AddMinutes(-1)),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        var view = new ChatView { DataContext = model };
        var window = new Window
        {
            Width = 1180,
            Height = 720,
            Left = -30000,
            Top = -30000,
            WindowStyle = WindowStyle.None,
            ShowInTaskbar = false,
            Content = view,
        };
        window.Show();
        try
        {
            Pump(model.LoadAsync());
            model.SetSidebarMode(ChatViewModel.ChatSidebarModeExpanded, persist: false);
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => model.Messages.Count >= 2, TimeSpan.FromSeconds(10));
            PumpUntil(() => view.ComposerInput.IsVisible, TimeSpan.FromSeconds(10));
            window.UpdateLayout();
            Assert.True(
                !model.IsMediaViewerOpen
                    && view.MediaViewerOverlay.Visibility != Visibility.Visible,
                $"Оверлей просмотрщика виден при IsMediaViewerOpen={model.IsMediaViewerOpen}: "
                    + $"Visibility={view.MediaViewerOverlay.Visibility}, "
                    + $"IsHitTestVisible={view.MediaViewerOverlay.IsHitTestVisible}, "
                    + $"IsVisible={view.MediaViewerOverlay.IsVisible}");

            var sidebar = view.SidebarHost;
            var list = view.ConversationList;
            var composer = view.ComposerInput;

            // ── Expanded: клик по строке списка остаётся в списке диалогов. ──
            var listBounds = BoundsInRoot(list, view);
            var composerBounds = BoundsInRoot(composer, view);
            var listProbe = new Point(listBounds.Left + 20, listBounds.Top + 40);
            var hit = HitTestAt(view, listProbe);
            Assert.True(
                IsDescendantOf(hit, list),
                $"Клик внутри списка попал не в список диалогов: {Describe(hit)}");

            var composerProbe = new Point(
                composerBounds.Left + composerBounds.Width / 2,
                composerBounds.Top + composerBounds.Height / 2);
            hit = HitTestAt(view, composerProbe);
            Assert.True(
                IsDescendantOf(hit, composer),
                $"Клик внутри композера попал мимо: {Describe(hit)}");
            Assert.False(IsDescendantOf(hit, sidebar), "Клик по композеру ушёл в сайдбар.");

            // ── Overlay-панель «Управление папками» поверх списка: клик в зоне
            // списка обязан попадать на панель, а не на скрытые строки диалогов. ──
            model.ToggleFolderManagerCommand.Execute(null);
            PumpUntil(() => model.IsFolderManagerOpen, TimeSpan.FromSeconds(5));
            window.UpdateLayout();

            hit = HitTestAt(view, listProbe);
            Assert.False(
                IsDescendantOf(hit, list),
                $"Клик сквозь панель «Управление папками» попал в список: {Describe(hit)}");
            Assert.True(
                IsDescendantOf(hit, sidebar),
                $"Клик по панели вышел за пределы сайдбара: {Describe(hit)}");
            model.CloseFolderManagerCommand.Execute(null);
            PumpUntil(() => !model.IsFolderManagerOpen, TimeSpan.FromSeconds(5));
            window.UpdateLayout();

            // ── Collapsed-рейл на узком окне: вкладки папок кликабельны,
            // композер остаётся доступным справа от рейла. ──
            model.SetSidebarMode(ChatViewModel.ChatSidebarModeCollapsed, persist: false);
            window.UpdateLayout();
            PumpUntil(() => sidebar.ActualWidth <= 80, TimeSpan.FromSeconds(5));
            window.UpdateLayout();

            var sidebarBounds = BoundsInRoot(sidebar, view);
            var railProbe = new Point(sidebarBounds.Left + 29, sidebarBounds.Top + 80);
            hit = HitTestAt(view, railProbe);
            Assert.True(
                IsDescendantOf(hit, sidebar),
                $"Клик по collapsed-рейлу промахнулся: {Describe(hit)}");

            composerBounds = BoundsInRoot(composer, view);
            composerProbe = new Point(
                composerBounds.Left + composerBounds.Width / 2,
                composerBounds.Top + composerBounds.Height / 2);
            hit = HitTestAt(view, composerProbe);
            Assert.True(
                IsDescendantOf(hit, composer),
                $"Композер недоступен на узком окне: {Describe(hit)}");
            Assert.False(IsDescendantOf(hit, sidebar), "Клик по композеру ушёл в рейл.");
        }
        finally
        {
            window.Close();
        }
    }

    /// <summary>
    /// UI-002: на узком окне карточка «Информация» — самостоятельный оверлей
    /// на всю область ленты; слева не остаётся обрезанного кликабельного
    /// обломка истории/композера.
    /// </summary>
    [Fact]
    public void PeerInfoOverlayCoversWholeFeedAtNarrowWidth()
    {
        Exception? captured = null;
        var thread = new Thread(() =>
        {
            try
            {
                RunPeerOverlayScenario();
            }
            catch (Exception exception)
            {
                captured = exception;
            }
            finally
            {
                Dispatcher.FromThread(Thread.CurrentThread)?.InvokeShutdown();
            }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();

        Assert.True(thread.Join(TimeSpan.FromMinutes(2)), "Сценарий не завершился за 2 минуты.");
        Assert.Null(captured);
    }

    private static void RunPeerOverlayScenario()
    {
        if (Application.Current is null)
        {
            _ = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        }

        SynchronizationContext.SetSynchronizationContext(
            new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher));
        NativeThemeManager.Apply("dark");

        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", DateTimeOffset.UtcNow.AddMinutes(-1))],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        var view = new ChatView { DataContext = model };
        var window = new Window
        {
            Width = 1024,
            Height = 600,
            Left = -30000,
            Top = -30000,
            WindowStyle = WindowStyle.None,
            ShowInTaskbar = false,
            Content = view,
        };
        window.Show();
        try
        {
            Pump(model.LoadAsync());
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => model.Messages.Count >= 1, TimeSpan.FromSeconds(10));
            model.TogglePeerCardCommand.Execute(null);
            PumpUntil(() => model.IsPeerCardOpen, TimeSpan.FromSeconds(5));
            window.UpdateLayout();
            PumpUntil(() => model.IsCompactInfoOverlay, TimeSpan.FromSeconds(5));
            window.UpdateLayout();

            var panel = view.PeerInfoPanel;
            var chatArea = BoundsInRoot(view.ChatAreaGrid, view);
            var sidebar = BoundsInRoot(view.SidebarHost, view);
            // Область ленты — ChatAreaGrid правее сайдбара и 5px-сплиттера
            // (колонки 0=сайдбар, 1=сплиттер, 2..3=лента+инфо).
            var feedLeft = sidebar.Right + 5;
            var feedRight = chatArea.Right;
            var panelBounds = BoundsInRoot(panel, view);

            // Панель покрывает ленту целиком — левый край области ленты тоже её.
            Assert.True(
                panelBounds.Left <= feedLeft + 2 && panelBounds.Right >= feedRight - 2,
                $"Оверлей не перекрыл ленту целиком: panel={panelBounds}, " +
                    $"feedLeft={feedLeft}, feedRight={feedRight}");

            // Точка в левой части ленты (там, где раньше торчал обломок
            // истории) попадает в панель, а не в ленту/композер позади.
            var listProbe = new Point(feedLeft + 40, chatArea.Top + chatArea.Height / 2);
            var hit = HitTestAt(view, listProbe);
            Assert.True(
                IsDescendantOf(hit, panel),
                $"Клик в левой части ленты прошёл мимо карточки: {Describe(hit)}");
        }
        finally
        {
            window.Close();
        }
    }

    // ── геометрия и хит-тест ────────────────────────────────────────────────

    /// <summary>
    /// WEB-11/62/UI-020: sentinel «Загрузить ещё» — не постоянный оверлей
    /// над лентой. Внизу истории скрыт (IsFeedNearTop), у верхней границы
    /// виден и кликабелен, а при открытом окне вложений клик по его месту
    /// достаётся модалу — кнопка не просвечивает поверх него.
    /// </summary>
    [Fact]
    public void LoadOlderSentinelStaysUnderAttachModalAndHiddenAtBottom()
    {
        Exception? captured = null;
        var thread = new Thread(() =>
        {
            try
            {
                RunLoadOlderSentinelScenario();
            }
            catch (Exception exception)
            {
                captured = exception;
            }
            finally
            {
                Dispatcher.FromThread(Thread.CurrentThread)?.InvokeShutdown();
            }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();

        Assert.True(thread.Join(TimeSpan.FromMinutes(2)), "Сценарий не завершился за 2 минуты.");
        Assert.Null(captured);
    }

    private static void RunLoadOlderSentinelScenario()
    {
        if (Application.Current is null)
        {
            _ = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        }

        SynchronizationContext.SetSynchronizationContext(
            new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher));
        NativeThemeManager.Apply("dark");

        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = Enumerable.Range(1, 80)
                    .Select(i => Msg($"m{i:D3}", "c1", now.AddMinutes(-i)))
                    .ToList(),
                HasOlder = true,
                OlderCursorMessageId = "m080",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        var view = new ChatView { DataContext = model };
        var window = new Window
        {
            Width = 1024,
            Height = 600,
            Left = -30000,
            Top = -30000,
            WindowStyle = WindowStyle.None,
            ShowInTaskbar = false,
            Content = view,
        };
        window.Show();
        var filePath = Path.Combine(Path.GetTempPath(), $"sentinel-{Guid.NewGuid():N}.txt");
        File.WriteAllText(filePath, "sentinel");
        try
        {
            Pump(model.LoadAsync());
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => model.Messages.Count >= 80, TimeSpan.FromSeconds(10));
            window.UpdateLayout();
            PumpUntil(
                () => view.MessagesList.Template.FindName("HistoryScrollViewer", view.MessagesList)
                        is ScrollViewer { ScrollableHeight: > 0 },
                TimeSpan.FromSeconds(10));

            var scroller = (ScrollViewer)view.MessagesList.Template
                .FindName("HistoryScrollViewer", view.MessagesList)!;
            var button = view.LoadOlderButton;
            Assert.True(model.ShowLoadOlderButton, "HasOlder должен давать ручную догрузку.");

            // ── Чтение внизу: sentinel скрыт, над лентой не висит. ──
            scroller.ScrollToEnd();
            window.UpdateLayout();
            PumpUntil(() => scroller.VerticalOffset > 160, TimeSpan.FromSeconds(5));
            window.UpdateLayout();
            Assert.False(view.IsFeedNearTop, "У низа ленты IsFeedNearTop должен быть false.");
            Assert.False(button.IsVisible, "«Загрузить ещё» не должна висеть над лентой внизу.");

            // ── У верхней границы: sentinel виден и кликабелен. ──
            scroller.ScrollToTop();
            window.UpdateLayout();
            PumpUntil(() => view.IsFeedNearTop && button.IsVisible, TimeSpan.FromSeconds(5));
            Assert.True(button.IsVisible, "У верхней границы «Загрузить ещё» должна быть видна.");
            var buttonCenter = BoundsInRoot(button, view);
            var probe = new Point(
                buttonCenter.Left + buttonCenter.Width / 2,
                buttonCenter.Top + buttonCenter.Height / 2);
            var hit = HitTestAt(view, probe);
            Assert.True(
                IsDescendantOf(hit, button),
                $"Клик по sentinel у верха промахнулся: {Describe(hit)}");

            // ── Окно вложений поверх ленты: sentinel под модалом. ──
            Pump(model.AttachFilesAsync([filePath], CancellationToken.None));
            PumpUntil(() => model.IsAttachmentConfirmOpen, TimeSpan.FromSeconds(5));
            window.UpdateLayout();
            hit = HitTestAt(view, probe);
            Assert.False(
                IsDescendantOf(hit, button),
                $"Sentinel просвечивает поверх окна вложений: {Describe(hit)}");
        }
        finally
        {
            window.Close();
            File.Delete(filePath);
        }
    }

    private static Rect BoundsInRoot(FrameworkElement element, Visual root) =>
        element.TransformToAncestor(root)
            .TransformBounds(new Rect(new Point(0, 0), element.RenderSize));

    /// <summary>
    /// Тот же маршрут, что у физического клика/колеса мыши: InputHitTest
    /// учитывает Visibility, IsHitTestVisible и IsEnabled (VisualTreeHelper
    /// бьёт и скрытые элементы — для клика не подходит).
    /// </summary>
    private static DependencyObject? HitTestAt(UIElement root, Point point) =>
        root.InputHitTest(point) as DependencyObject;

    private static bool IsDescendantOf(DependencyObject? element, DependencyObject ancestor)
    {
        for (var current = element; current is not null;)
        {
            if (ReferenceEquals(current, ancestor))
            {
                return true;
            }

            current = current is Visual or System.Windows.Media.Media3D.Visual3D
                ? VisualTreeHelper.GetParent(current)
                : LogicalTreeHelper.GetParent(current);
        }

        return false;
    }

    private static string Describe(DependencyObject? hit)
    {
        if (hit is null)
        {
            return "<null>";
        }

        var names = new List<string>();
        for (var current = hit; current is not null && names.Count < 8;)
        {
            var name = current is FrameworkElement fe && !string.IsNullOrEmpty(fe.Name)
                ? $"{current.GetType().Name}#{fe.Name}"
                : current.GetType().Name;
            names.Add(name);
            current = current is Visual or System.Windows.Media.Media3D.Visual3D
                ? VisualTreeHelper.GetParent(current)
                : LogicalTreeHelper.GetParent(current);
        }

        return string.Join(" → ", names);
    }

    // ── STA-прогон диспетчера ────────────────────────────────────────────────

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
            Dispatcher.CurrentDispatcher.Invoke(
                DispatcherPriority.Background, new Action(() => { }));
            Thread.Sleep(15);
        }
    }

    // ── фикстуры ────────────────────────────────────────────────────────────

    private static HubChatConversation Conv(string id) => new()
    {
        Id = id,
        Kind = "direct",
        Title = "Диалог " + id,
        LastMessageAt = DateTimeOffset.UtcNow,
        LastMessagePreview = "preview-" + id,
        DirectPeer = new HubChatUser { Id = 9, Username = "peer-" + id, FullName = "Пользователь " + id },
    };

    private static HubChatMessage Msg(string id, string conversationId, DateTimeOffset createdAt) => new()
    {
        Id = id,
        ConversationId = conversationId,
        Kind = "text",
        Body = "Текст " + id,
        CreatedAt = createdAt,
        Sender = new HubChatUser { Id = 7, Username = "peer", FullName = "Пётр" },
    };
}

using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Hub.Desktop.Native;
using Hub.Desktop.Native.Api;
using Hub.Desktop.Native.ViewModels;
using Hub.Desktop.Native.Views;
using Hub.Desktop.Tests.Fakes;
using Xunit;
using Xunit.Abstractions;

namespace Hub.Desktop.Tests;

/// <summary>
/// WEB-80: память и диспетчер на холодной и тёплой фотоленте. Измеряемое
/// (а не модельное) поведение живого окна: реализованные контейнеры ленты,
/// число повторных загрузок превью при прокрутке и возврате в чат, дельта
/// памяти. База фиксируется в выводе теста — критерий от неё.
/// </summary>
[Collection("NativeTheme")]
public sealed class NativeChatPerfTests
{
    private const int MessageCount = 60;

    private readonly ITestOutputHelper _output;

    public NativeChatPerfTests(ITestOutputHelper output)
    {
        _output = output;
    }

    [Fact]
    public void PhotoFeedKeepsRealizedContainersBoundedAndCachesWarmReturn()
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

        Assert.True(thread.Join(TimeSpan.FromMinutes(3)), "Сценарий не завершился за 3 минуты.");
        Assert.Null(captured);
    }

    private void RunScenario()
    {
        if (Application.Current is null)
        {
            _ = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        }

        SynchronizationContext.SetSynchronizationContext(
            new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher));
        NativeThemeManager.Apply("dark");

        var imageBytes = RenderPng();
        var photoFeed = Enumerable.Range(1, MessageCount)
            .Select(i => PhotoMsg($"m{i}", "c1", DateTimeOffset.UtcNow.AddMinutes(-i)))
            .ToList();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ImageDownloadBytes = imageBytes,
        };
        api.ChatMessagesAsyncFactory = (conversationId, _) => Task.FromResult(
            new HubChatMessageList
            {
                Items = conversationId == "c1" ? photoFeed : [],
            });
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
            var memoryBefore = GC.GetTotalMemory(forceFullCollection: true);
            var selectWatch = Stopwatch.StartNew();
            model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
            PumpUntil(() => model.Messages.Count >= MessageCount, TimeSpan.FromSeconds(15));
            PumpUntil(
                () => model.Messages.SelectMany(m => m.AttachmentItems).All(a => a.HasPreview),
                TimeSpan.FromSeconds(30));
            window.UpdateLayout();
            selectWatch.Stop();

            var coldContainers = CountRealizedContainers(view.MessagesList);
            var coldDownloads = api.ImageDownloadCalls.Count;
            var memoryAfterOpen = GC.GetTotalMemory(forceFullCollection: true);

            _output.WriteLine(
                $"холодный прогон: сообщений={model.Messages.Count}, "
                + $"контейнеров={coldContainers}, загрузок превью={coldDownloads}, "
                + $"open={selectWatch.ElapsedMilliseconds}ms, "
                + $"mem={memoryAfterOpen - memoryBefore:+#,##0} B");

            // Прокрутка туда-обратно: новых сетевых загрузок нет — кэш дедуплицирует.
            var scrollWatch = Stopwatch.StartNew();
            var list = view.MessagesList;
            list.ScrollIntoView(model.Messages[0]);
            window.UpdateLayout();
            list.ScrollIntoView(model.Messages[model.Messages.Count - 1]);
            window.UpdateLayout();
            PumpUntil(() => view.MessagesList.IsVisible, TimeSpan.FromSeconds(2));
            scrollWatch.Stop();
            var warmContainers = CountRealizedContainers(list);
            var afterScroll = api.ImageDownloadCalls.Count;
            _output.WriteLine(
                $"тёплая прокрутка: контейнеров={warmContainers}, "
                + $"догрузок={afterScroll - coldDownloads}, scroll={scrollWatch.ElapsedMilliseconds}ms");

            // Уход в другой чат и возврат: состояние и картинки без повторных загрузок.
            model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
            PumpUntil(() => model.Messages.Count == 0 || model.Messages.Count < MessageCount,
                TimeSpan.FromSeconds(10));
            model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
            PumpUntil(() => model.Messages.Count >= MessageCount, TimeSpan.FromSeconds(15));
            window.UpdateLayout();
            var afterReturn = api.ImageDownloadCalls.Count;
            var returnContainers = CountRealizedContainers(list);
            _output.WriteLine(
                $"возврат в чат: контейнеров={returnContainers}, догрузок={afterReturn - afterScroll}");

            // Контейнеры реализуются только под вьюпорт (виртуализация + recycling):
            // 60 пузырей в окне 720px → сильно меньше 60, и число не растёт после
            // тёплой прокрутки.
            Assert.InRange(coldContainers, 1, MessageCount - 1);
            Assert.InRange(warmContainers, 1, MessageCount - 1);
            Assert.InRange(returnContainers, 1, MessageCount - 1);

            // Повторные загрузки: холодный прогон уже выкачал все превью жадно
            // (eager LoadPreviewAsync у attachment-VM) — дальше только кэш.
            Assert.Equal(0, afterScroll - coldDownloads);
            Assert.Equal(0, afterReturn - afterScroll);
        }
        finally
        {
            window.Close();
        }
    }

    /// <summary>Реализованные контейнеры ListBoxItem в визуальном дереве ленты.</summary>
    private static int CountRealizedContainers(DependencyObject root)
    {
        var count = 0;
        var children = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < children; i++)
        {
            var child = VisualTreeHelper.GetChild(root, i);
            if (child is ListBoxItem)
            {
                count++;
            }
            else
            {
                count += CountRealizedContainers(child);
            }
        }

        return count;
    }

    /// <summary>Минимальный PNG (32×32) — достаточен декодеру превью.</summary>
    private static byte[] RenderPng()
    {
        var bitmap = new WriteableBitmap(32, 32, 96, 96, PixelFormats.Bgra32, null);
        var pixels = new byte[32 * 32 * 4];
        for (var i = 0; i < pixels.Length; i += 4)
        {
            pixels[i] = 0x40;
            pixels[i + 1] = 0x80;
            pixels[i + 2] = 0xC0;
            pixels[i + 3] = 0xFF;
        }

        bitmap.WritePixels(new Int32Rect(0, 0, 32, 32), pixels, 32 * 4, 0);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using var stream = new MemoryStream();
        encoder.Save(stream);
        return stream.ToArray();
    }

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

    private static HubChatConversation Conv(string id) => new()
    {
        Id = id,
        Kind = "direct",
        Title = "Диалог " + id,
        LastMessageAt = DateTimeOffset.UtcNow,
        LastMessagePreview = "preview-" + id,
        DirectPeer = new HubChatUser { Id = 9, Username = "peer-" + id, FullName = "Пользователь " + id },
    };

    private static HubChatMessage PhotoMsg(string id, string conversationId, DateTimeOffset createdAt) =>
        new()
        {
            Id = id,
            ConversationId = conversationId,
            Kind = "text",
            CreatedAt = createdAt,
            Attachments =
            [
                new HubChatAttachment
                {
                    Id = "att-" + id,
                    FileName = $"photo-{id}.png",
                    MediaKind = "image",
                    FileSize = 4096,
                },
            ],
            Sender = new HubChatUser { Id = 7, Username = "peer", FullName = "Пётр" },
        };
}

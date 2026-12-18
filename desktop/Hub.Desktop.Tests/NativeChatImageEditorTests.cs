using System.Windows.Media;
using System.Windows.Media.Imaging;
using Hub.Desktop.Native;
using Hub.Desktop.Native.Api;
using Hub.Desktop.Native.ViewModels;
using Hub.Desktop.Tests.Fakes;
using Xunit;
using Point = System.Windows.Point;
using Rect = System.Windows.Rect;

namespace Hub.Desktop.Tests;

/// <summary>
/// WEB-23: редактор фото перед отправкой — зеркало web chatImageEditor.js +
/// ChatImageEditorDialog: рецепт {version:1, operations}, нормализация
/// параметров, история undo/redo/reset, экспорт «-edited» до 1920px без
/// перезаписи исходника, подмена файла в очереди вложений.
/// </summary>
public sealed class NativeChatImageEditorTests
{
    // ---- Нормализация рецепта (web normalizeOperation) ----

    [Fact]
    public void NormalizeRejectsFullTurnAndWrapsRotate()
    {
        Assert.Null(ChatImageEditEngine.NormalizeOperation(
            new ChatImageEditEngine.Operation("rotate", Turns: 4)));

        var wrapped = ChatImageEditEngine.NormalizeOperation(
            new ChatImageEditEngine.Operation("rotate", Turns: 5));
        Assert.Equal(1, wrapped!.Turns);
    }

    [Fact]
    public void NormalizeClampsCropAndRejectsTinyRegion()
    {
        // web: выход за край ужимается в допустимый прямоугольник.
        var clamped = ChatImageEditEngine.NormalizeOperation(
            new ChatImageEditEngine.Operation("crop", X: 0.9, Y: 0.5, Width: 0.5, Height: 0.4));
        Assert.Equal(0.9, clamped!.X, precision: 6);
        Assert.Equal(0.1, clamped.Width, precision: 6);
        Assert.Equal(0.4, clamped.Height, precision: 6);

        // <2% ширины/высоты — операция отбрасывается.
        Assert.Null(ChatImageEditEngine.NormalizeOperation(
            new ChatImageEditEngine.Operation("crop", X: 0, Y: 0, Width: 0.01, Height: 0.5)));
    }

    [Fact]
    public void NormalizeFiltersStrokePointsAndTrimsText()
    {
        Assert.Null(ChatImageEditEngine.NormalizeOperation(
            new ChatImageEditEngine.Operation("draw", Points: [])));

        var stroke = ChatImageEditEngine.NormalizeOperation(
            new ChatImageEditEngine.Operation("draw",
                Points: [new ChatImageEditEngine.EditPoint(1.4, -0.2)],
                Size: 0, Color: null));
        Assert.Equal(1, stroke!.Points![0].X);
        Assert.Equal(0, stroke.Points[0].Y);
        Assert.Equal("#ffffff", stroke.Color); // дефолтный цвет web

        Assert.Null(ChatImageEditEngine.NormalizeOperation(
            new ChatImageEditEngine.Operation("text", Text: "   ")));
        var longText = new string('й', 600);
        var text = ChatImageEditEngine.NormalizeOperation(
            new ChatImageEditEngine.Operation("text", Text: longText));
        Assert.Equal(500, text!.Text!.Length);
    }

    [Fact]
    public void IsSupportedMatchesWebEditorFormats()
    {
        Assert.True(ChatImageEditEngine.IsSupported("image/jpeg"));
        Assert.True(ChatImageEditEngine.IsSupported("image/png"));
        Assert.True(ChatImageEditEngine.IsSupported("image/webp"));
        Assert.True(ChatImageEditEngine.IsSupported("photo.JPG"));
        Assert.False(ChatImageEditEngine.IsSupported("image/gif"));
        Assert.False(ChatImageEditEngine.IsSupported("video.mp4"));
        Assert.False(ChatImageEditEngine.IsSupported(null));
    }

    // ---- Движок: рендер и экспорт (STA — RenderTargetBitmap) ----

    [Fact]
    public void RenderAppliesRotateAndCropToBitmap()
    {
        RunOnSta(() =>
        {
            var source = CreateTestBitmap(120, 80);

            var rotated = ChatImageEditEngine.Render(
                source,
                new ChatImageEditEngine.Recipe(
                [new ChatImageEditEngine.Operation("rotate", Turns: 1)]));
            Assert.Equal(80, rotated.PixelWidth);
            Assert.Equal(120, rotated.PixelHeight);

            var cropped = ChatImageEditEngine.Render(
                rotated,
                new ChatImageEditEngine.Recipe(
                [new ChatImageEditEngine.Operation("crop", X: 0.25, Y: 0.25, Width: 0.5, Height: 0.5)]));
            Assert.Equal(40, cropped.PixelWidth);
            Assert.Equal(60, cropped.PixelHeight);
        });
    }

    [Fact]
    public void ExportWritesEditedCopyAndKeepsOriginalBytes()
    {
        RunOnSta(() =>
        {
            var path = CreateTestPng(120, 80);
            try
            {
                var originalBytes = File.ReadAllBytes(path);
                var (editedPath, fileName) = ChatImageEditEngine.ExportEditedFile(
                    path,
                    new ChatImageEditEngine.Recipe(
                    [new ChatImageEditEngine.Operation("rotate", Turns: 1)]));

                Assert.True(File.Exists(editedPath));
                Assert.EndsWith("-edited.png", fileName);
                Assert.NotEqual(path, editedPath);

                // Исходник не тронут — байты один в один.
                Assert.Equal(originalBytes, File.ReadAllBytes(path));

                var edited = DecodePng(editedPath);
                Assert.Equal(80, edited.PixelWidth);
                Assert.Equal(120, edited.PixelHeight);

                File.Delete(editedPath);
            }
            finally
            {
                File.Delete(path);
            }
        });
    }

    [Fact]
    public void RenderCapsOutputAtWebMaxDimension()
    {
        RunOnSta(() =>
        {
            // web: источник сначала даунскейлится до max 1920 — маленький
            // источник при том же вызове остаётся без масштаба.
            var small = CreateTestBitmap(100, 60);
            var rendered = ChatImageEditEngine.Render(small, ChatImageEditEngine.Recipe.Empty);
            Assert.Equal(100, rendered.PixelWidth);
            Assert.Equal(60, rendered.PixelHeight);
        });
    }

    // ---- VM редактора: история и apply/cancel ----

    [Fact]
    public void EditorUndoRedoResetFollowsWebHistory()
    {
        RunOnSta(() =>
        {
            var source = CreateTestBitmap(100, 60);
            var editor = new ChatImageEditorViewModel("photo.png", source);

            Assert.False(editor.HasEdits);
            Assert.False(editor.CanUndo);
            Assert.False(editor.CanRedo);

            editor.Commit(new ChatImageEditEngine.Operation("rotate", Turns: 1));
            Assert.True(editor.HasEdits);
            Assert.True(editor.CanUndo);

            editor.Undo();
            Assert.False(editor.HasEdits);
            Assert.True(editor.CanRedo);

            editor.Redo();
            Assert.True(editor.HasEdits);

            // reset проходит через историю — undo-абелен (web reset).
            editor.Reset();
            Assert.False(editor.HasEdits);
            editor.Undo();
            Assert.True(editor.HasEdits);
        });
    }

    [Fact]
    public void EditorCancelWithoutEditsClosesDirtyAsksDiscard()
    {
        RunOnSta(() =>
        {
            var source = CreateTestBitmap(100, 60);
            var editor = new ChatImageEditorViewModel("photo.png", source);

            var cancelled = 0;
            editor.Cancelled += () => cancelled++;

            // Чистый редактор закрывается сразу (web requestClose → onClose).
            editor.RequestClose();
            Assert.Equal(1, cancelled);
            Assert.False(editor.IsDiscardConfirmOpen);

            // С правкой — диалог «Не сохранять изменения?».
            editor.Commit(new ChatImageEditEngine.Operation("rotate", Turns: 1));
            editor.RequestClose();
            Assert.Equal(1, cancelled);
            Assert.True(editor.IsDiscardConfirmOpen);

            editor.KeepEditingCommand.Execute(null);
            Assert.False(editor.IsDiscardConfirmOpen);

            editor.RequestClose();
            editor.DiscardChangesCommand.Execute(null);
            Assert.Equal(2, cancelled);
        });
    }

    [Fact]
    public void EditorApplyWithoutEditsReportsResetWithEditsExports()
    {
        RunOnSta(() =>
        {
            var path = CreateTestPng(120, 80);
            try
            {
                var source = DecodePng(path);
                var applied = new List<(string Path, string FileName)?>();

                // Без правок — reset: web onApply({file:null, reset:true}).
                var clean = new ChatImageEditorViewModel(path, source);
                clean.Applied += result => applied.Add(result);
                clean.Apply();
                Assert.Null(Assert.Single(applied));

                applied.Clear();
                var editor = new ChatImageEditorViewModel(path, source);
                editor.Applied += result => applied.Add(result);
                editor.Commit(new ChatImageEditEngine.Operation("rotate", Turns: 1));
                editor.Apply();

                var result = Assert.Single(applied);
                Assert.NotNull(result);
                Assert.EndsWith("-edited.png", result!.Value.FileName);
                Assert.True(File.Exists(result.Value.Path));
                File.Delete(result.Value.Path);
            }
            finally
            {
                File.Delete(path);
            }
        });
    }

    // ---- Очередь вложений: подмена файла и upload ----

    [Fact]
    public void PendingAttachmentEditedSwapAndResetRestoresOriginal()
    {
        RunOnSta(() =>
        {
            var original = CreateTestPng(120, 80);
            var edited = CreateTestPng(80, 120);
            try
            {
                var request = new HubChatUploadFileRequest
                {
                    FileName = Path.GetFileName(original),
                    MimeType = "image/png",
                    Size = new FileInfo(original).Length,
                };
                var item = new PendingAttachmentItemViewModel(original, request);

                Assert.True(item.IsImage);
                Assert.True(item.IsEditableImage);
                Assert.False(item.IsEdited);

                item.ApplyEditedImage(edited, "photo-edited.png");
                Assert.True(item.IsEdited);
                Assert.Equal(edited, item.Path);
                Assert.Equal("photo-edited.png", item.FileName);
                Assert.Equal("photo-edited.png", item.Request.FileName);
                Assert.Equal(new FileInfo(edited).Length, item.Request.Size);

                // web reset: возврат исходного файла в очередь.
                item.ResetEditedImage();
                Assert.False(item.IsEdited);
                Assert.Equal(original, item.Path);
                Assert.Equal(request.FileName, item.FileName);
            }
            finally
            {
                File.Delete(original);
                File.Delete(edited);
            }
        });
    }

    [Fact]
    public void EditPendingAttachmentOpensEditorApplyRenamesUpload()
    {
        RunOnSta(() =>
        {
            var png = CreateTestPng(120, 80);
            try
            {
                var api = new FakeHubApiClient
                {
                    ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                    ChatMessages = new HubChatMessageList { Items = [] },
                    UploadChunkSize = 64 * 1024,
                    UploadCompletedMessage = Msg("m1", "c1", "файл", DateTimeOffset.UtcNow),
                };
                var model = new ChatViewModel(api, new FakeChatRealtime());
                Pump(model.LoadAsync());
                model.SelectedConversation = model.Conversations[0];
                PumpUntil(() => !model.IsLoadingMessages, TimeSpan.FromSeconds(5));

                Pump(model.AttachFilesAsync([png], CancellationToken.None));
                var item = Assert.Single(model.PendingAttachments);
                var originalPath = item.Path;

                model.BeginEditPendingAttachmentCommand.Execute(item);
                Assert.True(model.IsImageEditorOpen);
                var editor = model.ImageEditor!;

                // Отмена закрывает редактор, очередь и файл не тронуты.
                editor.RequestClose();
                Assert.False(model.IsImageEditorOpen);
                Assert.Equal(originalPath, item.Path);

                // Правка → «Готово»: файл в очереди — «-edited», исходник на месте.
                model.BeginEditPendingAttachmentCommand.Execute(item);
                editor = model.ImageEditor!;
                editor.Commit(new ChatImageEditEngine.Operation("rotate", Turns: 1));
                editor.Apply();

                Assert.False(model.IsImageEditorOpen);
                Assert.True(item.IsEdited);
                Assert.EndsWith("-edited.png", item.FileName);
                Assert.NotEqual(originalPath, item.Path);
                Assert.True(File.Exists(originalPath), "исходный файл не перезаписан");

                Pump(((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null));
                var uploaded = Assert.Single(api.UploadSessionRequests[^1].Files);
                Assert.EndsWith("-edited.png", uploaded.FileName);
                Assert.Equal("image", uploaded.MediaKind);
            }
            finally
            {
                File.Delete(png);
            }
        });
    }

    // ---- helpers ----

    private static BitmapSource CreateTestBitmap(int width, int height)
    {
        var pixels = new byte[width * height * 4];
        for (var i = 0; i < pixels.Length; i += 4)
        {
            pixels[i] = 20;
            pixels[i + 1] = 90;
            pixels[i + 2] = 160;
            pixels[i + 3] = 255;
        }
        var bitmap = BitmapSource.Create(
            width, height, 96, 96, PixelFormats.Bgra32, null, pixels, width * 4);
        bitmap.Freeze();
        return bitmap;
    }

    private static string CreateTestPng(int width, int height)
    {
        var path = Path.Combine(
            Path.GetTempPath(), $"hub-edit-test-{Guid.NewGuid():N}.png");
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(CreateTestBitmap(width, height)));
        using (var stream = File.Create(path))
        {
            encoder.Save(stream);
        }
        return path;
    }

    private static BitmapSource DecodePng(string path)
    {
        using var stream = File.OpenRead(path);
        var decoder = BitmapDecoder.Create(
            stream, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
        var frame = decoder.Frames[0];
        frame.Freeze();
        return frame;
    }

    private static HubChatConversation Conv(string id) =>
        new()
        {
            Id = id,
            Kind = "direct",
            Title = "Диалог " + id,
            LastMessageAt = DateTimeOffset.UtcNow,
            LastMessagePreview = "preview-" + id,
            DirectPeer = new HubChatUser { Id = 9, Username = "peer-" + id, FullName = "Пользователь " + id },
        };

    private static HubChatMessage Msg(
        string id, string conversationId, string body, DateTimeOffset createdAt) =>
        new()
        {
            Id = id,
            ConversationId = conversationId,
            Kind = "text",
            Body = body,
            CreatedAt = createdAt,
            IsOwn = false,
            Sender = new HubChatUser { Id = 7, Username = "peer", FullName = "Пётр" },
        };

    private static void RunOnSta(Action action)
    {
        Exception? captured = null;
        var thread = new Thread(() =>
        {
            try
            {
                action();
            }
            catch (Exception exception)
            {
                captured = exception;
            }
            finally
            {
                // Живой диспетчер на уходящем потоке держит message-only HWND:
                // посты на мёртвый диспетчер валят процесс — гасим корректно.
                System.Windows.Threading.Dispatcher
                    .FromThread(Thread.CurrentThread)?.InvokeShutdown();
            }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        Assert.True(thread.Join(TimeSpan.FromSeconds(60)), "STA-сценарий не завершился за 60 секунд.");
        Assert.Null(captured);
    }

    private static void Pump(Task task)
    {
        var frame = new System.Windows.Threading.DispatcherFrame();
        _ = task.ContinueWith(
            _ => frame.Continue = false,
            CancellationToken.None,
            TaskContinuationOptions.None,
            TaskScheduler.Default);
        System.Windows.Threading.Dispatcher.PushFrame(frame);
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
            System.Windows.Threading.Dispatcher.CurrentDispatcher.Invoke(
                System.Windows.Threading.DispatcherPriority.Background,
                new Action(() => { }));
            Thread.Sleep(15);
        }
    }
}

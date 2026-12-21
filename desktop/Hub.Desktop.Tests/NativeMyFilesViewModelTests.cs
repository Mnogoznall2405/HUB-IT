using System.IO;
using Hub.Desktop.Native.Api;
using Hub.Desktop.Native.ViewModels;
using Hub.Desktop.Tests.Fakes;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class NativeMyFilesViewModelTests
{
    private static HubMyFileLibraryList Libraries(params HubMyFileLibrary[] items) =>
        new() { Items = items, CanManage = false };

    private static HubMyFileLibrary Library(string id, string name, string role = "edit") =>
        new()
        {
            Id = id,
            Name = name,
            MyRole = role,
            QuotaBytes = 10 * 1024 * 1024,
            UsedBytes = 1024 * 1024,
            FilesCount = 3,
            MembersCount = 2,
        };

    private static HubMyFileFolder Folder(string id, string name, int fileCount = 0) =>
        new() { Id = id, Name = name, FileCount = fileCount };

    private static HubMyFileItem File(
        string id,
        string name,
        long size = 128,
        string status = "ready",
        int retentionDays = 0,
        DateTimeOffset? expiresAt = null) =>
        new()
        {
            Id = id,
            OriginalFileName = name,
            OriginalSizeBytes = size,
            Status = status,
            MimeType = "application/octet-stream",
            CreatedAt = new DateTimeOffset(2026, 2, 1, 10, 0, 0, TimeSpan.Zero),
            RetentionDays = retentionDays,
            ExpiresAt = expiresAt,
        };

    private static HubMyFileListPage Page(
        IReadOnlyList<HubMyFileFolder>? folders = null,
        IReadOnlyList<HubMyFileItem>? items = null,
        IReadOnlyList<HubMyFileFolder>? breadcrumbs = null) =>
        new() { Folders = folders ?? [], Items = items ?? [], Breadcrumbs = breadcrumbs ?? [] };

    // ---- Локации и список ----

    [Fact]
    public async Task LoadListsPersonalDiskLibrariesAndContents()
    {
        var api = new FakeHubApiClient
        {
            MyFileLibraries = Libraries(Library("lib-1", "Общий диск отдела")),
            MyFilesPage = Page(
                folders: [Folder("f1", "Документы", fileCount: 2)],
                items: [File("file-1", "отчёт.pdf", size: 2048)]),
        };
        var model = new MyFilesViewModel(api);

        await model.LoadAsync();

        Assert.False(model.HasBannerError);
        Assert.Equal(2, model.Locations.Count);
        Assert.True(model.Locations[0].IsPersonal);
        Assert.Equal("Мои файлы", model.Locations[0].Name);
        Assert.Equal("lib-1", model.Locations[1].LibraryId);
        Assert.Equal("Общий диск отдела", model.Locations[1].Name);
        Assert.Equal(2, model.Items.Count);
        Assert.True(model.Items[0].IsFolder);
        Assert.Equal("отчёт.pdf", model.Items[1].Name);
        Assert.Equal("2 КБ", model.Items[1].SizeText);
        Assert.Null(api.MyFilesListCalls[0].FolderId);
        Assert.Null(api.MyFilesListCalls[0].LibraryId);
        Assert.Single(model.Breadcrumbs); // только синтетический корень
        Assert.False(model.CanGoUp);
    }

    [Fact]
    public async Task ListFailureShowsErrorBanner()
    {
        var api = new FakeHubApiClient
        {
            MyFilesListException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var model = new MyFilesViewModel(api);

        await model.LoadAsync();

        Assert.True(model.HasBannerError);
        Assert.Contains("соединения", model.BannerErrorText, StringComparison.OrdinalIgnoreCase);
    }

    // ---- Навигация ----

    [Fact]
    public async Task EnterFolderLoadsContentsAndBuildsBreadcrumbs()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPageFactory = (folderId, _) => folderId switch
            {
                "f1" => Page(
                    items: [File("file-1", "внутри.txt")],
                    breadcrumbs: [Folder("f1", "Документы")]),
                _ => Page(folders: [Folder("f1", "Документы")]),
            },
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();

        var folder = Assert.Single(model.Items);
        await ((NativeAsyncCommand)model.OpenEntryCommand).ExecuteAsync(folder);

        var row = Assert.Single(model.Items);
        Assert.Equal("внутри.txt", row.Name);
        Assert.Equal(2, model.Breadcrumbs.Count);
        Assert.Null(model.Breadcrumbs[0].FolderId);
        Assert.Equal("Мои файлы", model.Breadcrumbs[0].Name);
        Assert.Equal("f1", model.Breadcrumbs[1].FolderId);
        Assert.True(model.CanGoUp);
        Assert.Equal("f1", api.MyFilesListCalls[^1].FolderId);
        Assert.Null(api.MyFilesListCalls[^1].LibraryId);
    }

    [Fact]
    public async Task GoUpReturnsToLocationRoot()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPageFactory = (folderId, _) => folderId switch
            {
                "f1" => Page(items: [File("file-1", "внутри.txt")],
                    breadcrumbs: [Folder("f1", "Документы")]),
                _ => Page(folders: [Folder("f1", "Документы")]),
            },
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.OpenEntryCommand).ExecuteAsync(model.Items[0]);
        Assert.True(model.CanGoUp);

        await ((NativeAsyncCommand)model.GoUpCommand).ExecuteAsync(null);

        Assert.False(model.CanGoUp);
        Assert.Null(api.MyFilesListCalls[^1].FolderId);
        Assert.Single(model.Breadcrumbs);
    }

    [Fact]
    public async Task CrumbNavigationGoesToParentFolder()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPageFactory = (folderId, _) => folderId switch
            {
                "f1" => Page(folders: [Folder("f2", "Внутренняя")],
                    breadcrumbs: [Folder("f1", "Документы")]),
                "f2" => Page(items: [File("file-1", "глубоко.txt")],
                    breadcrumbs: [Folder("f1", "Документы"), Folder("f2", "Внутренняя")]),
                _ => Page(folders: [Folder("f1", "Документы")]),
            },
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.OpenEntryCommand).ExecuteAsync(model.Items[0]);
        await ((NativeAsyncCommand)model.OpenEntryCommand).ExecuteAsync(model.Items[0]);
        Assert.Equal(3, model.Breadcrumbs.Count);

        await ((NativeAsyncCommand)model.GoToCrumbCommand).ExecuteAsync(model.Breadcrumbs[1]);

        Assert.Equal("f1", api.MyFilesListCalls[^1].FolderId);
        var folder = Assert.Single(model.Items);
        Assert.Equal("Внутренняя", folder.Name);
    }

    [Fact]
    public async Task SelectLocationListsLibraryRoot()
    {
        var api = new FakeHubApiClient
        {
            MyFileLibraries = Libraries(
                Library("lib-view", "Архив (просмотр)", role: "view")),
            MyFilesPageFactory = (folderId, libraryId) => Page(
                items: libraryId == "lib-view" ? [File("lf-1", "общий.xlsx")] : []),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();

        await ((NativeAsyncCommand)model.SelectLocationCommand)
            .ExecuteAsync(model.Locations[1]);

        Assert.Null(api.MyFilesListCalls[^1].FolderId);
        Assert.Equal("lib-view", api.MyFilesListCalls[^1].LibraryId);
        Assert.Equal("Архив (просмотр)", model.HeaderText);
        var row = Assert.Single(model.Items);
        Assert.Equal("общий.xlsx", row.Name);
        // Роль view — только чтение: кнопки записи скрываются.
        Assert.False(model.CanWrite);
        Assert.False(model.UploadCommand.CanExecute(null));
    }

    [Fact]
    public async Task ContentRoleEditsDocumentsButNotFiles()
    {
        var api = new FakeHubApiClient
        {
            MyFileLibraries = Libraries(
                Library("lib-content", "Проекты", role: "content")),
            MyFilesPageFactory = (folderId, libraryId) => Page(
                items: libraryId == "lib-content"
                    ? [File("lf-1", "план.xlsx") with
                    {
                        DocumentRole = "edit",
                        DocumentRoleSource = "library",
                    }]
                    : []),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();

        await ((NativeAsyncCommand)model.SelectLocationCommand)
            .ExecuteAsync(model.Locations[1]);

        var row = Assert.Single(model.Items);
        // Документная роль видна в строке, но файловых операций не даёт.
        Assert.Equal("Редактирование · Общая папка", row.AccessText);
        // Не-офисные типы не показывают документный доступ, даже если backend его прислал.
        Assert.Empty(MyFileEntryViewModel.FromFile(File("i", "scan.png") with
        {
            DocumentRole = "edit",
            DocumentRoleSource = "library",
        }).AccessText);
        Assert.StartsWith("Редактор содержимого", model.Locations[1].MetaText);
        Assert.False(model.CanWrite);
        Assert.False(model.UploadCommand.CanExecute(null));
        Assert.False(model.BeginShareCommand.CanExecute(row));
    }

    [Fact]
    public async Task LibraryMembersRoundTripPreservesContentRole()
    {
        var api = new FakeHubApiClient
        {
            MyFilesLibraryMembers = new HubMyFileLibraryMembers
            {
                Items =
                [
                    new HubMyFileLibraryMember
                    {
                        PrincipalType = "user", PrincipalId = "7", Role = "content", Name = "Редактор",
                    },
                    new HubMyFileLibraryMember
                    {
                        PrincipalType = "user", PrincipalId = "8", Role = "view", Name = "Читатель",
                    },
                ],
            },
        };
        var library = Library("lib-1", "Общая", role: "manage");
        var model = new MyFilesLibraryMembersViewModel(api, library);

        await model.LoadAsync();

        Assert.Equal(2, model.Members.Count);
        // Роль content не сводится к edit ни при загрузке, ни в списке выбора.
        Assert.Equal("content", model.Members[0].Role);
        Assert.Contains(model.RoleOptions, option => option.Value == "content");

        model.Members[1].Role = "comment";
        Assert.True(await model.SubmitAsync());

        var saved = Assert.Single(api.MyFilesLibraryMembersSet);
        var roles = saved.Members.ToDictionary(member => member.PrincipalId, member => member.Role);
        Assert.Equal("content", roles["7"]);
        Assert.Equal("comment", roles["8"]);
    }

    // ---- Скачивание ----

    [Fact]
    public async Task DownloadGoesThroughFileSaverSeam()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "отчёт.pdf")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        MyFileEntryViewModel? saved = null;
        model.FileSaver = item =>
        {
            saved = item;
            return Task.CompletedTask;
        };

        await ((NativeAsyncCommand)model.DownloadEntryCommand).ExecuteAsync(model.Items[0]);

        Assert.Same(model.Items[0], saved);
        Assert.Empty(api.MyFilesDownloadCalls); // шов заменяет весь путь скачивания
    }

    [Fact]
    public async Task NotReadyFileCannotBeOpened()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "скан.docx", status: "processing")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        var saverCalled = false;
        model.FileSaver = _ =>
        {
            saverCalled = true;
            return Task.CompletedTask;
        };

        var row = Assert.Single(model.Items);
        Assert.False(row.CanOpen);
        Assert.Equal("Обрабатывается…", row.StatusText);
        Assert.False(model.OpenEntryCommand.CanExecute(row));

        await ((NativeAsyncCommand)model.OpenEntryCommand).ExecuteAsync(row);
        Assert.False(saverCalled);
    }

    // ---- Загрузка ----

    [Fact]
    public async Task UploadRunsSessionChunksCompleteThenRefreshes()
    {
        var api = new FakeHubApiClient
        {
            MyFilesUploadChunkSize = 4,
            MyFilesPage = Page(items: [File("old-1", "старое.txt")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        var listCallsBefore = api.MyFilesListCalls.Count;
        var bytes = new byte[] { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 }; // 10 байт → 3 чанка по 4
        model.FilePicker = () => ["C:\\temp\\новый.bin"];
        model.OpenUploadStream = _ => new MemoryStream(bytes, writable: false);
        model.DelayAsync = (_, _) => Task.CompletedTask;

        Assert.True(model.UploadCommand.CanExecute(null));
        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);

        // Picker открыл staging-диалог: загрузка не стартует, пока не выбран срок.
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        Assert.Empty(api.MyFilesUploadSessionRequests);
        var candidate = Assert.Single(dialog.Files);
        Assert.Equal("новый.bin", candidate.Name);
        Assert.False(dialog.SubmitCommand.CanExecute(null));
        Assert.Equal("Загрузить", dialog.SubmitText);
        Assert.Null(dialog.RetentionDays);

        dialog.RetentionDays = 7;
        Assert.True(dialog.SubmitCommand.CanExecute(null));
        Assert.Equal("Загрузить 1 файл на 7 дней", dialog.SubmitText);
        await ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);
        Assert.Null(model.UploadDialog); // диалог закрыт при подтверждении

        var request = Assert.Single(api.MyFilesUploadSessionRequests);
        Assert.Equal("новый.bin", request.FileName);
        Assert.Equal(10, request.FileSize);
        Assert.Equal(7, request.RetentionDays);
        Assert.Null(request.FolderId);
        Assert.Null(request.LibraryId);
        var sessionId = Assert.Single(api.MyFilesCompletedSessions);
        Assert.Equal(3, api.MyFilesUploadedChunks.Count);
        Assert.Equal(sessionId, api.MyFilesUploadedChunks[0].FileId);
        Assert.Equal(0, api.MyFilesUploadedChunks[0].Offset);
        Assert.Equal(4, api.MyFilesUploadedChunks[0].Data.Length);
        Assert.Equal(4, api.MyFilesUploadedChunks[1].Offset);
        Assert.Equal(8, api.MyFilesUploadedChunks[2].Offset);
        Assert.Equal(2, api.MyFilesUploadedChunks[2].Data.Length); // хвост меньше чанка
        Assert.Empty(api.MyFilesCancelledSessions);
        Assert.True(api.MyFilesListCalls.Count > listCallsBefore); // список обновлён
        Assert.False(model.IsUploading);
        Assert.False(model.HasBannerError);
    }

    [Fact]
    public async Task CancelledFilePickerDoesNotOpenDialog()
    {
        var api = new FakeHubApiClient();
        var model = new MyFilesViewModel(api);
        model.FilePicker = () => [];

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);

        // Отмена picker — диалог даже не появляется, выбора срока ещё не существует.
        Assert.Null(model.UploadDialog);
        Assert.Empty(api.MyFilesUploadSessionRequests);
    }

    [Fact]
    public async Task ReopeningDialogResetsStagingAndRetention()
    {
        var api = new FakeHubApiClient();
        var model = new MyFilesViewModel(api);
        model.FilePicker = () => ["one.bin"];

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var first = model.UploadDialog;
        Assert.NotNull(first);
        first.RetentionDays = 3;
        first.CloseCommand.Execute(null);
        Assert.Null(model.UploadDialog);

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var second = model.UploadDialog;
        Assert.NotNull(second);
        Assert.NotSame(first, second);
        Assert.Null(second.RetentionDays);
        Assert.False(second.SubmitCommand.CanExecute(null));
        Assert.All(second.RetentionOptions, option => Assert.False(option.IsSelected));
    }

    [Fact]
    public async Task UploadIntoLibraryFolderSendsFolderAndLibraryIds()
    {
        var api = new FakeHubApiClient
        {
            MyFileLibraries = Libraries(Library("lib-1", "Общая")),
            MyFilesUploadChunkSize = 1024,
            MyFilesPageFactory = (folderId, libraryId) => (folderId, libraryId) switch
            {
                ("f9", "lib-1") => Page(
                    items: [File("inner-1", "внутри.txt")],
                    breadcrumbs: [Folder("f9", "Подпапка")]),
                (null, "lib-1") => Page(folders: [Folder("f9", "Подпапка")]),
                _ => Page(),
            },
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.SelectLocationCommand).ExecuteAsync(model.Locations[1]);
        var folder = Assert.Single(model.Items);
        await ((NativeAsyncCommand)model.OpenEntryCommand).ExecuteAsync(folder);
        model.FilePicker = () => ["x.bin"];
        model.OpenUploadStream = _ => new MemoryStream([1, 2, 3]);
        model.DelayAsync = (_, _) => Task.CompletedTask;

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);

        // В библиотеке сегменты скрыты, submit активен сразу, срок всегда 0.
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        Assert.True(dialog.IsLibrary);
        Assert.False(dialog.AreRetentionOptionsVisible);
        Assert.True(dialog.HasLibraryNotice);
        Assert.True(dialog.SubmitCommand.CanExecute(null));
        Assert.Equal("Загрузить 1 файл навсегда", dialog.SubmitText);
        await ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);

        var request = Assert.Single(api.MyFilesUploadSessionRequests);
        Assert.Equal("f9", request.FolderId);
        Assert.Equal("lib-1", request.LibraryId);
        Assert.Equal(0, request.RetentionDays);
    }

    [Fact]
    public async Task ChunkFailureRetriesOnceThenCancelsSession()
    {
        var api = new FakeHubApiClient
        {
            MyFilesUploadChunkSize = 4,
            MyFilesUploadChunkException = new HubApiException(
                HubApiErrorKind.Transport, "chunk lost"),
        };
        var model = new MyFilesViewModel(api);
        var delays = 0;
        model.FilePicker = () => ["a.bin"];
        model.OpenUploadStream = _ => new MemoryStream([1, 2, 3, 4, 5]);
        model.DelayAsync = (_, _) =>
        {
            delays++;
            return Task.CompletedTask;
        };

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        dialog.RetentionDays = 1;
        await ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);

        Assert.Equal(1, delays); // одна повторная попытка после паузы
        Assert.Equal(2, api.MyFilesUploadChunkCalls); // обе попытки одного чанка
        Assert.Empty(api.MyFilesUploadedChunks); // успешных чанков нет
        Assert.Single(api.MyFilesCancelledSessions);
        Assert.Empty(api.MyFilesCompletedSessions);
        Assert.True(model.HasBannerError);
        Assert.False(model.IsUploading);
    }

    [Fact]
    public void BuildUploadTasksSkipsCoveredRanges()
    {
        // Сессия вернула уже принятый диапазон [0,8) — качать надо только хвост.
        var tail = MyFilesViewModel.BuildUploadTasks(
            [[0, 8]], totalBytes: 12, chunkSizeBytes: 4);
        Assert.Equal([(8L, 12L)], tail);

        var gap = MyFilesViewModel.BuildUploadTasks(
            [[4, 8]], totalBytes: 12, chunkSizeBytes: 4);
        Assert.Equal([(0L, 4L), (8L, 12L)], gap);
    }

    [Fact]
    public async Task RetentionEchoMismatchFailsBeforeChunksAndCancelsSession()
    {
        var api = new FakeHubApiClient
        {
            MyFilesUploadChunkSize = 4,
            // Эхо не совпадает с запрошенным сроком — fail-closed.
            MyFilesUploadSession = new HubMyFileUploadSession
            {
                FileId = "my-upload-x",
                ChunkSizeBytes = 4,
                FileSizeBytes = 5,
                RetentionDays = 3,
                Ranges = [],
            },
        };
        var model = new MyFilesViewModel(api);
        model.FilePicker = () => ["a.bin"];
        model.OpenUploadStream = _ => new MemoryStream([1, 2, 3, 4, 5]);
        model.DelayAsync = (_, _) => Task.CompletedTask;

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        dialog.RetentionDays = 7;
        await ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);

        Assert.Empty(api.MyFilesUploadedChunks); // чанки не ушли
        Assert.Empty(api.MyFilesCompletedSessions);
        Assert.Single(api.MyFilesCancelledSessions); // висячая сессия отменена
        Assert.True(model.HasBannerError);
        Assert.Contains("не подтвердил выбранный срок", model.BannerErrorText);
        Assert.False(model.IsUploading);
    }

    [Fact]
    public async Task RetentionEchoNullFromLegacyBackendFailsBeforeChunks()
    {
        var api = new FakeHubApiClient
        {
            MyFilesUploadChunkSize = 4,
            // Старый backend не знает поля retention_days в ответе сессии: null,
            // а не другой корректный срок. Клиент обязан fail-closed, как и при mismatch.
            MyFilesUploadSession = new HubMyFileUploadSession
            {
                FileId = "legacy-upload-x",
                ChunkSizeBytes = 4,
                FileSizeBytes = 5,
                RetentionDays = null,
                Ranges = [],
            },
        };
        var model = new MyFilesViewModel(api);
        model.FilePicker = () => ["a.bin"];
        model.OpenUploadStream = _ => new MemoryStream([1, 2, 3, 4, 5]);
        model.DelayAsync = (_, _) => Task.CompletedTask;

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        dialog.RetentionDays = 7;
        await ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);

        Assert.Empty(api.MyFilesUploadedChunks);
        Assert.Empty(api.MyFilesUploadCompleteAttempts);
        var cancel = Assert.Single(api.MyFilesUploadCancelAttempts);
        Assert.Equal(("legacy-upload-x", "Retention echo mismatch"), cancel);
        Assert.True(model.HasBannerError);
        Assert.Contains("не подтвердил выбранный срок", model.BannerErrorText);
    }

    [Fact]
    public async Task BatchKeepsConfirmedTargetWhenLocationChangesMidUpload()
    {
        var api = new FakeHubApiClient
        {
            MyFileLibraries = Libraries(Library("lib-1", "Общая")),
            MyFilesUploadChunkSize = 1024,
            MyFilesPageFactory = (folderId, libraryId) => (folderId, libraryId) switch
            {
                ("f9", "lib-1") => Page(
                    items: [File("inner-1", "внутри.txt")],
                    breadcrumbs: [Folder("f9", "Подпапка")]),
                (null, "lib-1") => Page(folders: [Folder("f9", "Подпапка")]),
                _ => Page(items: [File("personal-1", "личное.txt")]),
            },
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.SelectLocationCommand).ExecuteAsync(model.Locations[1]);
        await ((NativeAsyncCommand)model.OpenEntryCommand).ExecuteAsync(model.Items[0]);
        model.FilePicker = () => ["slow.bin", "fast.bin"];
        model.OpenUploadStream = _ => new MemoryStream([1, 2, 3]);
        var firstChunkStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseFirstChunk = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var chunkCalls = 0;
        api.MyFilesUploadChunkInterceptor = async (_, _, _, cancellationToken) =>
        {
            if (Interlocked.Increment(ref chunkCalls) != 1)
            {
                return;
            }

            firstChunkStarted.TrySetResult();
            await releaseFirstChunk.Task.WaitAsync(cancellationToken);
        };

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        Assert.True(dialog.IsLibrary);
        var uploadTask = ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);
        await firstChunkStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.True(model.IsUploading);
        Assert.False(model.SelectLocationCommand.CanExecute(model.Locations[0]));
        Assert.False(model.OpenEntryCommand.CanExecute(model.Items[0]));

        // Прямой вызов обходит UX-блокировку команд — именно его должен перекрыть snapshot.
        await model.SelectLocationAsync(model.Locations[0]);
        Assert.True(model.SelectedLocation?.IsPersonal);
        Assert.Null(api.MyFilesListCalls[^1].LibraryId);
        releaseFirstChunk.SetResult();
        await uploadTask.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Equal(2, api.MyFilesUploadSessionRequests.Count);
        Assert.All(api.MyFilesUploadSessionRequests, request =>
        {
            Assert.Equal("f9", request.FolderId);
            Assert.Equal("lib-1", request.LibraryId);
            Assert.Equal(0, request.RetentionDays);
        });
        Assert.Equal(2, api.MyFilesCompletedSessions.Count);
        Assert.False(model.HasBannerError);
    }

    [Fact]
    public async Task ResetCancelsBatchWithoutUploadingOrReportingRemainingFiles()
    {
        var api = new FakeHubApiClient { MyFilesUploadChunkSize = 1024 };
        var model = new MyFilesViewModel(api);
        model.FilePicker = () => ["slow.bin", "never.bin"];
        model.OpenUploadStream = _ => new MemoryStream([1, 2, 3]);
        var firstChunkStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var chunkCalls = 0;
        api.MyFilesUploadChunkInterceptor = async (_, _, _, cancellationToken) =>
        {
            if (Interlocked.Increment(ref chunkCalls) != 1)
            {
                return;
            }

            firstChunkStarted.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
        };

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        dialog.RetentionDays = 3;
        var uploadTask = ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);
        await firstChunkStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        model.Reset();
        await uploadTask.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Single(api.MyFilesUploadSessionRequests);
        Assert.Equal(1, api.MyFilesUploadChunkCalls);
        Assert.Empty(api.MyFilesUploadedChunks);
        Assert.Empty(api.MyFilesUploadCompleteAttempts);
        var cancel = Assert.Single(api.MyFilesUploadCancelAttempts);
        Assert.Equal("Upload cancelled", cancel.Reason);
        Assert.Equal("Загрузка отменена", model.UploadStatusText);
        Assert.False(model.HasBannerError);
        Assert.False(model.IsUploading);
    }

    [Fact]
    public async Task CompleteFailureCancelsUploadSessionAndMarksFileFailed()
    {
        var api = new FakeHubApiClient
        {
            MyFilesUploadChunkSize = 1024,
            MyFilesUploadCompleteException = new HubApiException(
                HubApiErrorKind.Transport, "complete lost"),
        };
        var model = new MyFilesViewModel(api);
        model.FilePicker = () => ["a.bin"];
        model.OpenUploadStream = _ => new MemoryStream([1, 2, 3]);

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        dialog.RetentionDays = 7;
        await ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);

        Assert.Single(api.MyFilesUploadedChunks);
        Assert.Single(api.MyFilesUploadCompleteAttempts);
        Assert.Empty(api.MyFilesCompletedSessions);
        Assert.Single(api.MyFilesCancelledSessions);
        Assert.True(model.HasBannerError);
        Assert.Contains("Не удалось загрузить 1 файл", model.BannerErrorText);
    }

    [Fact]
    public async Task CancelFailureDoesNotEscapeAndFileStillCountsAsFailed()
    {
        var api = new FakeHubApiClient
        {
            MyFilesUploadChunkSize = 1024,
            MyFilesUploadCompleteException = new InvalidOperationException("complete exploded"),
            MyFilesUploadCancelException = new InvalidOperationException("cancel exploded"),
        };
        var model = new MyFilesViewModel(api);
        model.FilePicker = () => ["a.bin"];
        model.OpenUploadStream = _ => new MemoryStream([1, 2, 3]);

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        dialog.RetentionDays = 7;
        await ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);

        Assert.Single(api.MyFilesUploadCompleteAttempts);
        Assert.Empty(api.MyFilesCompletedSessions);
        Assert.Single(api.MyFilesUploadCancelAttempts);
        Assert.Empty(api.MyFilesCancelledSessions); // cancel сам упал — успешной отмены не было
        Assert.True(model.HasBannerError);
        Assert.Contains("Не удалось загрузить 1 файл", model.BannerErrorText);
        Assert.Contains("complete exploded", model.BannerErrorText);
        Assert.False(model.IsUploading);
    }

    [Theory]
    [InlineData(2, "2 файла")]
    [InlineData(5, "5 файлов")]
    public async Task MultiErrorBatchSummaryUsesRussianPluralization(int count, string expectedCount)
    {
        var api = new FakeHubApiClient();
        var model = new MyFilesViewModel(api);
        var paths = Enumerable.Range(1, count).Select(index => $"bad{index}.bin").ToArray();
        model.FilePicker = () => paths;
        model.OpenUploadStream = _ => throw new IOException("disk gone");

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        dialog.RetentionDays = 1;
        await ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);

        Assert.Empty(api.MyFilesUploadSessionRequests);
        Assert.True(model.HasBannerError);
        Assert.Contains($"Не удалось загрузить {expectedCount}", model.BannerErrorText);
        Assert.Contains("bad1.bin", model.BannerErrorText);
        Assert.Contains($"bad{count}.bin", model.BannerErrorText);
    }

    [Fact]
    public async Task SuccessfulLibraryUploadInvalidatesCachedLibraryQuota()
    {
        const long megabyte = 1024L * 1024L;
        var api = new FakeHubApiClient
        {
            MyFilesUploadChunkSize = 1024,
            MyFilesPageFactory = (_, libraryId) => libraryId == "lib-1"
                ? Page(items: [File("lib-file", "общий.bin")])
                : Page(),
        };
        api.MyFileLibrariesFactory = () => Libraries(new HubMyFileLibrary
        {
            Id = "lib-1",
            Name = "Общая",
            MyRole = "edit",
            QuotaBytes = 10 * megabyte,
            UsedBytes = megabyte + api.MyFilesCompletedSessions.Count * megabyte,
            FilesCount = 3,
            MembersCount = 2,
        });
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.SelectLocationCommand).ExecuteAsync(model.Locations[1]);
        model.FilePicker = () => ["quota.bin"];
        model.OpenUploadStream = _ => new MemoryStream([1, 2, 3]);
        var librariesCallsBeforeUpload = api.MyFilesLibrariesCallCount;

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var firstDialog = model.UploadDialog;
        Assert.NotNull(firstDialog);
        Assert.Equal("Свободно 9 МБ из 10 МБ", firstDialog.QuotaText);
        await ((NativeAsyncCommand)firstDialog.SubmitCommand).ExecuteAsync(null);

        Assert.Single(api.MyFilesCompletedSessions);
        Assert.True(api.MyFilesLibrariesCallCount > librariesCallsBeforeUpload);

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var refreshedDialog = model.UploadDialog;
        Assert.NotNull(refreshedDialog);
        Assert.Equal("Свободно 8 МБ из 10 МБ", refreshedDialog.QuotaText);
        refreshedDialog.CloseCommand.Execute(null);
    }

    [Fact]
    public async Task FailingFileDoesNotStopBatchAndSummaryGoesToBanner()
    {
        var api = new FakeHubApiClient { MyFilesUploadChunkSize = 1024 };
        var model = new MyFilesViewModel(api);
        model.FilePicker = () => ["bad.bin", "good.bin"];
        model.OpenUploadStream = path => path.Contains("bad", StringComparison.Ordinal)
            ? throw new IOException("disk gone")
            : new MemoryStream([1, 2, 3]);
        model.DelayAsync = (_, _) => Task.CompletedTask;

        await ((NativeAsyncCommand)model.UploadCommand).ExecuteAsync(null);
        var dialog = model.UploadDialog;
        Assert.NotNull(dialog);
        dialog.RetentionDays = 3;
        await ((NativeAsyncCommand)dialog.SubmitCommand).ExecuteAsync(null);

        // Второй файл доехал несмотря на падение первого (у него сессия даже
        // не создавалась — файл не открылся с диска).
        Assert.Single(api.MyFilesCompletedSessions);
        Assert.Single(api.MyFilesUploadSessionRequests);
        Assert.True(model.HasBannerError);
        Assert.Contains("Не удалось загрузить 1 файл", model.BannerErrorText);
        Assert.Contains("bad.bin", model.BannerErrorText);
        Assert.False(model.IsUploading);
    }

    // ---- Плюрализация и подписи диалога ----

    [Theory]
    [InlineData(1, "1 файл")]
    [InlineData(2, "2 файла")]
    [InlineData(3, "3 файла")]
    [InlineData(4, "4 файла")]
    [InlineData(5, "5 файлов")]
    [InlineData(11, "11 файлов")]
    [InlineData(12, "12 файлов")]
    [InlineData(14, "14 файлов")]
    [InlineData(21, "21 файл")]
    [InlineData(111, "111 файлов")]
    [InlineData(122, "122 файла")]
    public void FileCountPluralizationFollowsRussianRules(int count, string expected) =>
        Assert.Equal(expected, MyFilesUploadDialogViewModel.FormatCountRu(count));

    [Theory]
    [InlineData(1, "1 день")]
    [InlineData(3, "3 дня")]
    [InlineData(7, "7 дней")]
    [InlineData(11, "11 дней")]
    [InlineData(30, "30 дней")]
    [InlineData(0, "Навсегда")]
    public void DaysPluralizationFollowsRussianRules(int days, string expected) =>
        Assert.Equal(expected, MyFilesUploadDialogViewModel.FormatDaysRu(days));

    [Fact]
    public void DialogStagingSupportsRemoveAndDedupesPaths()
    {
        var picks = new Queue<IReadOnlyList<string>>([["b.bin", "c.bin"]]);
        long SizeOf(string path) => path.Contains('b') ? 2048 : 512;
        var dialog = new MyFilesUploadDialogViewModel(
            ["a.bin", "a.bin", "A.BIN"],
            addFilesPicker: () => picks.Count > 0 ? picks.Dequeue() : [],
            fileSizeProvider: SizeOf);

        Assert.Single(dialog.Files); // «a.bin»/«A.BIN» — один файл без учёта регистра
        Assert.Equal("2 КБ", dialog.Files[0].SizeText);
        Assert.False(dialog.SubmitCommand.CanExecute(null)); // срок не выбран

        dialog.AddFilesCommand.Execute(null);
        Assert.Equal(3, dialog.Files.Count);

        dialog.RemoveFileCommand.Execute(dialog.Files[0]);
        Assert.Equal(2, dialog.Files.Count);
        Assert.Equal("Загрузить", dialog.SubmitText);

        dialog.RetentionDays = 0;
        Assert.Equal("Загрузить 2 файла навсегда", dialog.SubmitText);
        Assert.True(dialog.SubmitCommand.CanExecute(null));
    }

    [Fact]
    public void ExpiryHintIsErrorOnlyForSingleDayAndMatchesWebCopy()
    {
        var dialog = new MyFilesUploadDialogViewModel(["a.bin"], fileSizeProvider: _ => 1);
        Assert.False(dialog.HasExpiryHint);

        dialog.RetentionDays = 1;
        Assert.True(dialog.IsExpiryHintError);
        Assert.Contains("Публичные ссылки перестанут работать", dialog.ExpiryHintText);

        dialog.RetentionDays = 7;
        Assert.False(dialog.IsExpiryHintError);
        Assert.Contains("Файлы будут удалены", dialog.ExpiryHintText);

        dialog.RetentionDays = 0;
        Assert.False(dialog.IsExpiryHintError);
        Assert.Contains("не будут удаляться автоматически", dialog.ExpiryHintText);
    }

    [Fact]
    public void QuotaTextShowsFreeSpace()
    {
        var dialog = new MyFilesUploadDialogViewModel(
            ["a.bin"],
            quota: new HubMyFileQuota
            {
                UsedBytes = 3L * 1024 * 1024 * 1024,
                LimitBytes = 10L * 1024 * 1024 * 1024,
                RemainingBytes = 7L * 1024 * 1024 * 1024,
            },
            fileSizeProvider: _ => 1);

        Assert.True(dialog.IsQuotaVisible);
        Assert.Equal("Свободно 7 ГБ из 10 ГБ", dialog.QuotaText);
    }

    // ---- Срок хранения в строке списка ----

    [Fact]
    public async Task ListRowShowsExpiryTextAndSeverity()
    {
        var soon = File("exp-soon", "скоро.bin",
            retentionDays: 1, expiresAt: DateTimeOffset.Now.AddHours(20));
        var warning = File("exp-warn", "предупреждение.bin",
            retentionDays: 3, expiresAt: DateTimeOffset.Now.AddDays(2));
        var neutral = File("exp-ok", "спокойный.bin",
            retentionDays: 30, expiresAt: DateTimeOffset.Now.AddDays(20));
        var expired = File("exp-dead", "старый.bin",
            retentionDays: 1, expiresAt: DateTimeOffset.Now.AddHours(-2));
        var forever = File("exp-none", "вечный.bin");
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [soon, warning, neutral, expired, forever]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();

        Assert.Equal("error", model.Items[0].ExpirySeverity);
        Assert.Contains("ещё", model.Items[0].ExpiryText);
        Assert.Contains("до ", model.Items[0].ExpiryText);
        Assert.Equal("warning", model.Items[1].ExpirySeverity);
        Assert.Equal("neutral", model.Items[2].ExpirySeverity);
        Assert.Equal("срок истёк", model.Items[3].ExpiryText);
        Assert.Equal("error", model.Items[3].ExpirySeverity);
        Assert.Equal(string.Empty, model.Items[4].ExpiryText); // бессрочный — без текста
    }

    [Fact]
    public async Task ExpirySeverityUsesInclusive24HourAndThreeDayBoundaries()
    {
        var now = DateTimeOffset.Now;
        var exact24h = File("exp-24", "граница24.bin",
            retentionDays: 1, expiresAt: now.AddHours(24));
        var after24h = File("exp-24plus", "после24.bin",
            retentionDays: 3, expiresAt: now.AddHours(25));
        var exact3d = File("exp-3d", "граница3д.bin",
            retentionDays: 3, expiresAt: now.AddDays(3));
        var after3d = File("exp-3dplus", "после3д.bin",
            retentionDays: 7, expiresAt: now.AddDays(3).AddHours(1));
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [exact24h, after24h, exact3d, after3d]),
        };
        var model = new MyFilesViewModel(api);

        await model.LoadAsync();

        Assert.Equal("error", model.Items[0].ExpirySeverity);   // ровно 24ч входит в error
        Assert.Equal("warning", model.Items[1].ExpirySeverity); // после 24ч — warning
        Assert.Equal("warning", model.Items[2].ExpirySeverity); // ровно 3д входит в warning
        Assert.Equal("neutral", model.Items[3].ExpirySeverity); // после 3д — neutral
    }

    // ---- Создание папки / переименование / удаление ----

    [Fact]
    public async Task NewFolderViaEditorCreatesAndRefreshes()
    {
        var api = new FakeHubApiClient { MyFilesPage = Page() };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        var listCallsBefore = api.MyFilesListCalls.Count;

        await ((NativeAsyncCommand)model.BeginNewFolderCommand).ExecuteAsync(null);
        Assert.True(model.IsNameEditorOpen);
        Assert.Equal("Новая папка", model.NameEditorTitle);

        model.NameEditorText = "  Проекты  ";
        await ((NativeAsyncCommand)model.ConfirmNameEditorCommand).ExecuteAsync(null);

        var created = Assert.Single(api.MyFilesCreatedFolders);
        Assert.Equal("Проекты", created.Name);
        Assert.Null(created.ParentId);
        Assert.Null(created.LibraryId);
        Assert.False(model.IsNameEditorOpen);
        Assert.True(api.MyFilesListCalls.Count > listCallsBefore);
    }

    [Fact]
    public async Task RenameFileViaEditorPatchesFile()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "старое.txt")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        var file = model.Items[0];

        await ((NativeAsyncCommand)model.BeginRenameCommand).ExecuteAsync(file);
        Assert.True(model.IsNameEditorOpen);
        Assert.Equal("старое.txt", model.NameEditorText);

        model.NameEditorText = "новое.txt";
        await ((NativeAsyncCommand)model.ConfirmNameEditorCommand).ExecuteAsync(null);

        Assert.Contains(("file", "file-1", "новое.txt"), api.MyFilesRenamed);
        Assert.False(model.IsNameEditorOpen);
    }

    [Fact]
    public async Task RenameFolderViaFolderPickerSeam()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(folders: [Folder("f1", "Старое имя")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        string? requested = "sentinel";
        model.FolderPicker = current =>
        {
            requested = current;
            return Task.FromResult<string?>("Новое имя");
        };

        await ((NativeAsyncCommand)model.BeginRenameCommand).ExecuteAsync(model.Items[0]);

        Assert.Equal("Старое имя", requested);
        Assert.Contains(("folder", "f1", "Новое имя"), api.MyFilesRenamed);
        Assert.False(model.IsNameEditorOpen); // шов минует встроенный редактор
    }

    [Fact]
    public async Task DeleteFileAsksConfirmationThenDeletesAndRefreshes()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "лишнее.bin")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        var listCallsBefore = api.MyFilesListCalls.Count;
        string? prompt = null;
        model.ConfirmDelete = text =>
        {
            prompt = text;
            return true;
        };

        await ((NativeAsyncCommand)model.DeleteEntryCommand).ExecuteAsync(model.Items[0]);

        Assert.Contains("лишнее.bin", prompt);
        Assert.Contains(("file", "file-1"), api.MyFilesDeleted);
        Assert.True(api.MyFilesListCalls.Count > listCallsBefore);
    }

    [Fact]
    public async Task DeleteCancelledByConfirmKeepsApiUntouched()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "лишнее.bin")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        model.ConfirmDelete = _ => false;

        await ((NativeAsyncCommand)model.DeleteEntryCommand).ExecuteAsync(model.Items[0]);

        Assert.Empty(api.MyFilesDeleted);
    }

    // ---- Публичная ссылка (шаринг) ----

    [Fact]
    public async Task ShareFileCreatesLinkAndOpensPanel()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "отчёт.pdf")]),
            MyFilesShareResult = new HubMyFileShare
            {
                Token = "tok-1",
                PublicPath = "/shared-files/tok-1",
                ExpiresAt = DateTimeOffset.Now.AddDays(7),
            },
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        var row = model.Items[0];

        await ((NativeAsyncCommand)model.BeginShareCommand).ExecuteAsync(row);

        // POST /my-files/{id}/share без rotate — backend вернул или создал ссылку.
        var created = Assert.Single(api.MyFilesShareCreated);
        Assert.Equal(("file", "file-1", false), created);
        Assert.True(model.IsSharePanelOpen);
        Assert.True(row.IsShared);
        // public_path — маршрут портала от origin клиента.
        Assert.Equal("https://hubit.zsgp.ru/shared-files/tok-1", model.ShareUrl);
        var link = Assert.Single(model.ShareLinks);
        Assert.Equal("Активна", link.StatusText);
        Assert.StartsWith("до ", link.ExpiresText, StringComparison.Ordinal);
        Assert.True(model.HasShareLinks);
        Assert.False(model.ShareLinkCopied);
    }

    [Fact]
    public async Task ShareFolderUsesFolderEndpointAndFolderPath()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(folders: [Folder("f1", "Документы")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();

        await ((NativeAsyncCommand)model.BeginShareCommand).ExecuteAsync(model.Items[0]);

        var created = Assert.Single(api.MyFilesShareCreated);
        Assert.Equal(("folder", "f1", false), created);
        Assert.Contains("/shared-folders/", model.ShareUrl, StringComparison.Ordinal);
        Assert.Single(model.ShareLinks);
        Assert.Equal("бессрочно", model.ShareLinks[0].ExpiresText);
    }

    [Fact]
    public async Task RotateShareIssuesNewLink()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "отчёт.pdf")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.BeginShareCommand).ExecuteAsync(model.Items[0]);
        Assert.Equal("https://hubit.zsgp.ru/shared-files/file-share-1", model.ShareUrl);

        await ((NativeAsyncCommand)model.RotateShareCommand).ExecuteAsync(null);

        Assert.Equal(2, api.MyFilesShareCreated.Count);
        Assert.Equal(("file", "file-1", true), api.MyFilesShareCreated[1]);
        Assert.Equal("https://hubit.zsgp.ru/shared-files/file-share-2", model.ShareUrl);
        var link = Assert.Single(model.ShareLinks); // список заменён новой ссылкой
        Assert.Equal(model.ShareUrl, link.Url);
    }

    [Fact]
    public async Task CopyShareLinkGoesThroughClipboardSeam()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "отчёт.pdf")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.BeginShareCommand).ExecuteAsync(model.Items[0]);
        string? copied = null;
        model.ClipboardSetter = text => copied = text;

        model.CopyShareLinkCommand.Execute(null);

        Assert.Equal(model.ShareUrl, copied);
        Assert.True(model.ShareLinkCopied);
        Assert.Equal("Скопировано", model.ShareCopyText);
    }

    [Fact]
    public async Task RevokeShareClearsLinkListAndRowFlag()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "отчёт.pdf")]),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        var row = model.Items[0];
        await ((NativeAsyncCommand)model.BeginShareCommand).ExecuteAsync(row);
        Assert.True(row.IsShared);

        await ((NativeAsyncCommand)model.RevokeShareCommand).ExecuteAsync(null);

        // DELETE /my-files/{id}/share — ссылка исчезла из списка.
        var revoked = Assert.Single(api.MyFilesShareRevoked);
        Assert.Equal(("file", "file-1"), revoked);
        Assert.Empty(model.ShareLinks);
        Assert.False(model.HasShareLinks);
        Assert.Equal(string.Empty, model.ShareUrl);
        Assert.False(row.IsShared);
        Assert.True(model.IsSharePanelOpen); // панель остаётся: можно создать новую ссылку
        Assert.False(model.HasBannerError);
    }

    [Fact]
    public async Task ShareFailureShowsBannerAndKeepsPanelClosed()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "отчёт.pdf")]),
            MyFilesShareException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();

        await ((NativeAsyncCommand)model.BeginShareCommand).ExecuteAsync(model.Items[0]);

        Assert.True(model.HasBannerError);
        Assert.Contains("соединения", model.BannerErrorText, StringComparison.OrdinalIgnoreCase);
        Assert.False(model.IsSharePanelOpen);
        Assert.Empty(model.ShareLinks);
        Assert.False(model.Items[0].IsShared);
    }

    [Fact]
    public async Task RevokeFailureShowsBannerAndKeepsLink()
    {
        var api = new FakeHubApiClient
        {
            MyFilesPage = Page(items: [File("file-1", "отчёт.pdf")]),
            MyFilesShareRevokeException = new HubApiException(
                HubApiErrorKind.Http, "revoke failed"),
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        var row = model.Items[0];
        await ((NativeAsyncCommand)model.BeginShareCommand).ExecuteAsync(row);

        await ((NativeAsyncCommand)model.RevokeShareCommand).ExecuteAsync(null);

        Assert.True(model.HasBannerError);
        Assert.Single(model.ShareLinks); // ссылка не отозвана — список не трогаем
        Assert.True(row.IsShared);
    }

    // ---- Редактор общей папки: расширенная история версий ----

    [Fact]
    public async Task LibraryEditorSendsOnlyExtendedHistoryWhenOnlyTheFlagChanged()
    {
        var api = new FakeHubApiClient();
        var editor = new MyFilesLibraryEditorViewModel(api, Library("lib-1", "Тест", "manage"));

        editor.ExtendedHistory = true;
        var saved = await editor.SubmitAsync();

        Assert.True(saved);
        Assert.Equal(true, api.LastLibraryExtendedHistory);
        var update = Assert.Single(api.MyFilesLibraryUpdated);
        Assert.Equal("lib-1", update.Id);
        // Только флаг: имя и квота не перезаписываются (и не округляются заново).
        Assert.Null(update.Name);
        Assert.Null(update.QuotaBytes);
    }

    [Fact]
    public async Task LibraryEditorWithoutChangesDoesNotCallTheApi()
    {
        var api = new FakeHubApiClient();
        var editor = new MyFilesLibraryEditorViewModel(api, Library("lib-1", "Тест", "manage"));

        var saved = await editor.SubmitAsync();

        Assert.False(saved);
        Assert.Empty(api.MyFilesLibraryUpdated);
        Assert.Null(api.LastLibraryExtendedHistory);
    }

    // ---- Сброс ----

    [Fact]
    public async Task ResetClearsNavigationAndState()
    {
        var api = new FakeHubApiClient
        {
            MyFileLibraries = Libraries(Library("lib-1", "Общая")),
            MyFilesPageFactory = (folderId, _) => folderId switch
            {
                "f1" => Page(items: [File("x", "внутри.txt")],
                    breadcrumbs: [Folder("f1", "Документы")]),
                _ => Page(folders: [Folder("f1", "Документы")]),
            },
        };
        var model = new MyFilesViewModel(api);
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.OpenEntryCommand).ExecuteAsync(model.Items[0]);
        Assert.True(model.CanGoUp);
        model.SetLoadError("ошибка");

        model.Reset();

        Assert.Empty(model.Locations);
        Assert.Empty(model.Items);
        Assert.Empty(model.Breadcrumbs);
        Assert.Null(model.SelectedItem);
        Assert.Null(model.SelectedLocation);
        Assert.False(model.CanGoUp);
        Assert.False(model.IsNameEditorOpen);
        Assert.False(model.IsUploading);
        Assert.False(model.HasBannerError);
        Assert.Equal("Мои файлы", model.HeaderText);
        Assert.True(model.CanWrite);
    }
}

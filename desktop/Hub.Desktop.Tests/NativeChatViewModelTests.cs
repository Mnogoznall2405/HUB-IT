using System.Globalization;
using System.Net;
using System.Text.Json;
using Hub.Desktop.Native.Api;
using Hub.Desktop.Native.ViewModels;
using Hub.Desktop.Native.Voice;
using Hub.Desktop.Tests.Fakes;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class NativeChatViewModelTests
{
    // ---- Загрузка и сортировка ----

    [Fact]
    public async Task LoadSortsPinnedFirstThenByDateDescAndStartsRealtime()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("c1", lastAt: now),
                    Conv("c2", lastAt: now.AddDays(-5), pinned: true),
                    Conv("c3", lastAt: now.AddHours(-1)),
                ],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);

        await model.LoadAsync();

        Assert.Equal(["c2", "c1", "c3"], model.Conversations.Select(c => c.Id).ToArray());
        Assert.Equal(1, realtime.StartCalls);
        Assert.Equal("офлайн", model.ConnectionStatusText);
    }

    [Fact]
    public async Task EmptyConversationListShowsEmptyState()
    {
        var model = new ChatViewModel(new FakeHubApiClient(), new FakeChatRealtime());

        await model.LoadAsync();

        Assert.True(model.IsEmpty);
        Assert.Empty(model.Conversations);
    }

    [Fact]
    public async Task LoadErrorPropagatesAndSetLoadErrorShowsBanner()
    {
        var api = new FakeHubApiClient
        {
            ChatConversationsException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());

        await Assert.ThrowsAsync<HubApiException>(() => model.LoadAsync());
        model.SetLoadError(TasksViewModel.DescribeError(
            new HubApiException(HubApiErrorKind.Transport, "down")));

        Assert.True(model.HasBannerError);
        Assert.Contains("соединения", model.BannerErrorText, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void ConversationItemFormatsTitleBadgeAndKind()
    {
        var direct = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "d1",
            Kind = "direct",
            Title = "Ignored title",
            UnreadCount = 150,
            DirectPeer = new HubChatUser { Id = 5, Username = "petrov", FullName = "Пётр Петров" },
        });
        Assert.Equal("Пётр Петров", direct.Title);
        Assert.Equal("П", direct.AvatarInitial);
        Assert.Equal("99+", direct.UnreadBadgeText);
        Assert.True(direct.HasUnread);

        var group = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "g1",
            Kind = "group",
            Title = "Команда",
            MemberCount = 3,
            UnreadCount = 3,
        });
        Assert.Equal("3", group.UnreadBadgeText);
        Assert.Contains("3 участника", group.KindText);

        var read = new ConversationItemViewModel(new HubChatConversation { Id = "n1", Kind = "direct" });
        Assert.Equal(string.Empty, read.UnreadBadgeText);
        Assert.False(read.HasUnread);
    }

    [Fact]
    public void KindTextMatchesWebHeaderSubtitleForTaskAndNotes()
    {
        // WEB-04: web getConversationHeaderSubtitle — task: «Статус: {label} • N участников»,
        // notes: «Личные заметки».
        var task = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "t1",
            Kind = "task",
            Title = "Ремонт",
            TaskStatus = "in_progress",
            MemberCount = 5,
        });
        Assert.Equal("Статус: В работе · 5 участников", task.KindText);

        var done = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "t2",
            Kind = "task",
            Title = "Аудит",
            TaskStatus = "done",
            MemberCount = 1,
        });
        Assert.Equal("Статус: Выполнена · 1 участник", done.KindText);

        var notes = new ConversationItemViewModel(new HubChatConversation { Id = "n2", Kind = "notes" });
        Assert.Equal("Личные заметки", notes.KindText);
    }

    [Fact]
    public void NotesConversationUsesDedicatedAvatarWithoutStatusEmoji()
    {
        // UI-011: «Заметки» — не рядовой контакт: отдельный аватар-закладка
        // (IsNotes → янтарный оверлей в списке и карточке), 🔖 у заголовка
        // убран, идентичность не дублируется эмодзи.
        var notes = new ConversationItemViewModel(new HubChatConversation { Id = "n3", Kind = "notes" });
        Assert.True(notes.IsNotes);
        Assert.Null(notes.StatusEmoji);
        Assert.False(notes.HasStatusEmoji);

        // Остальные типы не затронуты.
        var ai = new ConversationItemViewModel(new HubChatConversation { Id = "a1", Kind = "ai" });
        Assert.False(ai.IsNotes);
        Assert.Equal("✨", ai.StatusEmoji);

        var direct = new ConversationItemViewModel(new HubChatConversation { Id = "d1", Kind = "direct" });
        Assert.False(direct.IsNotes);
        Assert.Null(direct.StatusEmoji);
    }

    [Fact]
    public void TaskConversationRowMatchesWebPresentation()
    {
        // Web ChatSidebarRows: task-строка = title(task_title/без «Задача: ») +
        // статус-пилюля getStatusMeta + мета «Исполнитель • Срок: …» + превью
        // третьей строкой с сырым «Вы: ».
        var task = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "t1",
            Kind = "task",
            Title = "Задача: Проверить новый сервер",
            TaskTitle = "Проверить новый сервер",
            TaskStatus = "in_progress",
            TaskAssigneeFullName = "Иван Исполнитель",
            TaskDueAt = "2999-06-18T14:30:00+00:00",
            MemberCount = 5,
            LastMessagePreview = "Вы: Файл: plan.docx",
            LastMessageIsOwn = true,
        });

        Assert.True(task.IsTask);
        Assert.Equal("Проверить новый сервер", task.Title);
        Assert.Equal("В работе", task.TaskStatusLabel);
        Assert.NotNull(task.TaskStatusForeground);
        Assert.NotNull(task.TaskStatusBackground);
        var expectedDue = new DateTimeOffset(2999, 6, 18, 14, 30, 0, TimeSpan.Zero).LocalDateTime;
        Assert.Equal($"Иван Исполнитель • Срок: {expectedDue:dd.MM.yyyy}, {expectedDue:HH:mm}", task.TaskMetaLine);
        Assert.Equal(task.TaskMetaLine, task.RowSecondText);
        Assert.Equal("Вы: Файл: plan.docx", task.RowThirdText);
        Assert.False(task.RowThirdIsDraft);
        // Подзаголовок шапки не пострадал — web getConversationHeaderSubtitle.
        Assert.Equal("Статус: В работе · 5 участников", task.KindText);

        // Черновик task-строки — третьей строкой с draft-маркером.
        task.SetDraft("набросок");
        Assert.Equal("Черновик: набросок", task.RowThirdText);
        Assert.True(task.RowThirdIsDraft);

        // Без task_title — срезается префикс «Задача: »; без исполнителя/срока —
        // веб-фоллбэки мета-строки.
        var bare = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "t2",
            Kind = "task",
            Title = "Задача: Без метаданных",
            TaskStatus = "done",
        });
        Assert.Equal("Без метаданных", bare.Title);
        Assert.Equal("Выполнена", bare.TaskStatusLabel);
        Assert.Equal("Исполнитель не назначен • Без срока", bare.TaskMetaLine);

        // task_id без kind="task" — веб тоже считает диалогом задачи.
        var byTaskId = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "t3",
            Kind = "group",
            Title = "Группа задачи",
            TaskId = "task-9",
        });
        Assert.True(byTaskId.IsTask);
        Assert.Equal("Новая", byTaskId.TaskStatusLabel);
    }

    [Fact]
    public void ConversationRowAttachmentPreviewMatchesServerFormat()
    {
        // Backend chat_serialization: 1 вложение → «Файл: имя» (стикер → «Стикер»),
        // несколько → «Файлы: N» — realtime-обновление строки повторяет формат.
        var item = new ConversationItemViewModel(new HubChatConversation { Id = "c1", Kind = "direct", Title = "A" });

        item.UpdateLastMessage(new HubChatMessage
        {
            Id = "m1",
            Kind = "file",
            Attachments = [new HubChatAttachment { FileName = "spec.pdf" }],
        });
        Assert.Equal("Файл: spec.pdf", item.Preview);

        item.UpdateLastMessage(new HubChatMessage
        {
            Id = "m2",
            Kind = "file",
            Attachments =
            [
                new HubChatAttachment { FileName = "a.png" },
                new HubChatAttachment { FileName = "b.png" },
            ],
        });
        Assert.Equal("Файлы: 2", item.Preview);

        item.UpdateLastMessage(new HubChatMessage
        {
            Id = "m3",
            Kind = "file",
            Attachments = [new HubChatAttachment { FileName = "hi.webp", MediaKind = "sticker" }],
        });
        Assert.Equal("Стикер", item.Preview);

        // Текст сообщения важнее вложений; удалённое — служебная подпись.
        item.UpdateLastMessage(new HubChatMessage
        {
            Id = "m4",
            Kind = "file",
            Body = "смотри файл",
            Attachments = [new HubChatAttachment { FileName = "a.png" }],
        });
        Assert.Equal("смотри файл", item.Preview);
        item.UpdateLastMessage(new HubChatMessage { Id = "m5", IsDeleted = true });
        Assert.Equal("Сообщение удалено", item.Preview);
    }

    [Fact]
    public void ConversationRowTickTracksConfirmedReadNotJustOwn()
    {
        // UI-017: список диалогов не отдаёт read-статус — честное «отправлено»,
        // а не ложное прочтение.
        var item = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "c1",
            Kind = "direct",
            Title = "A",
            LastMessageIsOwn = true,
        });
        Assert.Equal("✓", item.LastMessageStatusText);

        var incoming = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "c2",
            Kind = "direct",
            Title = "B",
        });
        Assert.Null(incoming.LastMessageStatusText);

        // Свежая своя реплика без read — всё ещё «отправлено».
        item.UpdateLastMessage(new HubChatMessage { Id = "m1", IsOwn = true });
        Assert.Equal("✓", item.LastMessageStatusText);
        Assert.Equal("m1", item.LastMessageId);

        // Подтверждённый read из DTO — двойная галочка.
        item.UpdateLastMessage(new HubChatMessage { Id = "m2", IsOwn = true, DeliveryStatus = "read", ReadByCount = 1 });
        Assert.Equal("✓✓", item.LastMessageStatusText);

        // Чужое сообщение снимает галочки строки.
        item.UpdateLastMessage(new HubChatMessage { Id = "m3", IsOwn = false });
        Assert.Null(item.LastMessageStatusText);
    }

    [Fact]
    public async Task SearchFiltersConversationsLocally()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("c1", kind: "group", title: "Бухгалтерия"),
                    Conv("c2", kind: "group", title: "Поддержка"),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;

        model.SearchText = "бухг";

        var item = Assert.Single(model.Conversations);
        Assert.Equal("Бухгалтерия", item.Title);
    }

    // ---- Пагинация списка диалогов ----

    [Fact]
    public async Task LoadMoreConversationsAppendsNextPage()
    {
        var api = new FakeHubApiClient
        {
            ChatConversationsFactory = cursor => cursor is null
                ? new HubChatConversationList
                {
                    Items = [Conv("c1"), Conv("c2")],
                    HasMore = true,
                    NextCursor = "cur1",
                }
                : new HubChatConversationList
                {
                    Items = [Conv("c3")],
                    HasMore = false,
                },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        Assert.Equal(2, model.Conversations.Count);
        Assert.True(model.HasMoreConversations);
        Assert.True(model.LoadMoreConversationsCommand.CanExecute(null));

        await ((NativeAsyncCommand)model.LoadMoreConversationsCommand).ExecuteAsync(null);

        Assert.Equal("cur1", api.LastConversationsCursor);
        Assert.Equal(3, model.Conversations.Count);
        Assert.False(model.HasMoreConversations);
        Assert.False(model.LoadMoreConversationsCommand.CanExecute(null));
    }

    [Fact]
    public async Task ConversationsRefreshRefetchesAllLoadedPages()
    {
        var api = new FakeHubApiClient
        {
            ChatConversationsFactory = cursor => cursor is null
                ? new HubChatConversationList
                {
                    Items = [Conv("c1"), Conv("c2")],
                    HasMore = true,
                    NextCursor = "cur1",
                }
                : new HubChatConversationList
                {
                    Items = [Conv("c3")],
                    HasMore = false,
                },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.LoadMoreConversationsCommand).ExecuteAsync(null);
        Assert.Equal(3, model.Conversations.Count);
        var callsBefore = api.ConversationsCallCount;

        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        // Refresh перечитывает все загруженные страницы — список не схлопывается до первой.
        Assert.Equal(callsBefore + 2, api.ConversationsCallCount);
        Assert.Equal(3, model.Conversations.Count);
    }

    [Fact]
    public async Task ConversationsRefreshRemovesItemsVanishedFromLaterPages()
    {
        var page2Items = new List<HubChatConversation> { Conv("c3") };
        var api = new FakeHubApiClient
        {
            ChatConversationsFactory = cursor => cursor is null
                ? new HubChatConversationList
                {
                    Items = [Conv("c1"), Conv("c2")],
                    HasMore = true,
                    NextCursor = "cur1",
                }
                : new HubChatConversationList
                {
                    Items = page2Items.ToList(),
                    HasMore = false,
                },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await ((NativeAsyncCommand)model.LoadMoreConversationsCommand).ExecuteAsync(null);
        Assert.Equal(3, model.Conversations.Count);

        // На сервере «c3» пропал — refresh перечитывает обе страницы и удаляет его.
        page2Items.Clear();
        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        Assert.Equal(2, model.Conversations.Count);
        Assert.DoesNotContain(model.Conversations, c => c.Id == "c3");
        Assert.False(model.HasMoreConversations);
    }

    // ---- Новый диалог ----

    [Fact]
    public async Task OpenNewConversationPanelLoadsUsers()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatUsers = new HubChatUserList
            {
                Items =
                [
                    new HubChatUser { Id = 42, Username = "ivan", FullName = "Иван Иванов", Department = "ИТ" },
                    new HubChatUser { Id = 43, Username = "anna", FullName = "Анна Петрова" },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        model.ToggleNewConversationCommand.Execute(null);
        await WaitFor(() => api.ChatUsersQueries.Count > 0);

        Assert.True(model.IsNewConversationOpen);
        Assert.Equal(2, model.FoundUsers.Count);
        Assert.Equal("Иван Иванов", model.FoundUsers[0].DisplayName);
        Assert.Equal("ИТ", model.FoundUsers[0].Subtitle);
        Assert.Equal("@anna", model.FoundUsers[1].Subtitle);
        // Первый запрос — сразу при открытии, без debounce.
        _ = Assert.Single(api.ChatUsersQueries);
    }

    [Fact]
    public async Task UserSearchDebouncesAndSendsQuery()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatUsers = new HubChatUserList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ToggleNewConversationCommand.Execute(null);
        await WaitFor(() => api.ChatUsersQueries.Count == 1);

        model.NewConversationSearchText = "  иван  ";
        await WaitFor(() => api.ChatUsersQueries.Count > 1);

        Assert.Equal(("иван", 20), api.ChatUsersQueries[^1]);
    }

    [Fact]
    public async Task PickUserCreatesDirectConversationAndSelectsIt()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatUsers = new HubChatUserList
            {
                Items = [new HubChatUser { Id = 42, FullName = "Иван Иванов" }],
            },
            DirectConversationResult = new HubChatConversation
            {
                Id = "direct-42",
                Kind = "direct",
                DirectPeer = new HubChatUser { Id = 42, FullName = "Иван Иванов" },
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ToggleNewConversationCommand.Execute(null);
        await WaitFor(() => model.FoundUsers.Count == 1);

        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.FoundUsers[0]);

        Assert.Equal(42, Assert.Single(api.CreatedDirectConversations));
        Assert.False(model.IsNewConversationOpen);
        var created = model.Conversations.FirstOrDefault(c => c.Id == "direct-42");
        Assert.NotNull(created);
        Assert.Equal("Иван Иванов", created.Title);
        Assert.Same(created, model.SelectedConversation);
        Assert.Empty(model.FoundUsers);
    }

    [Fact]
    public async Task PickUserForExistingConversationSelectsWithoutDuplicate()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatUsers = new HubChatUserList
            {
                Items = [new HubChatUser { Id = 42, FullName = "Иван" }],
            },
            DirectConversationResult = new HubChatConversation
            {
                Id = "c2",
                Kind = "direct",
                DirectPeer = new HubChatUser { Id = 42, FullName = "Иван" },
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ToggleNewConversationCommand.Execute(null);
        await WaitFor(() => model.FoundUsers.Count == 1);

        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.FoundUsers[0]);

        Assert.Equal(2, model.Conversations.Count);
        Assert.Equal("c2", model.SelectedConversation?.Id);
    }

    [Fact]
    public async Task CreateDirectFailureShowsBannerAndKeepsPanel()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatUsers = new HubChatUserList
            {
                Items = [new HubChatUser { Id = 42, FullName = "Иван" }],
            },
            CreateDirectException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ToggleNewConversationCommand.Execute(null);
        await WaitFor(() => model.FoundUsers.Count == 1);

        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.FoundUsers[0]);

        Assert.True(model.HasBannerError);
        Assert.Null(model.SelectedConversation);
    }

    // ---- Групповые диалоги ----

    [Fact]
    public async Task CreateGroupSendsTitleAndMembersAndSelectsConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatUsers = new HubChatUserList
            {
                Items =
                [
                    new HubChatUser { Id = 42, FullName = "Иван Иванов" },
                    new HubChatUser { Id = 43, FullName = "Анна Петрова" },
                ],
            },
            GroupConversationResult = new HubChatConversation
            {
                Id = "g-new",
                Kind = "group",
                Title = "Команда",
                MemberCount = 3,
                ViewerMemberRole = "owner",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        // Новая группа видна только на вкладке «Беседы».
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.ToggleNewConversationCommand.Execute(null);
        await WaitFor(() => model.FoundUsers.Count == 2);

        model.IsNewGroupMode = true;
        model.NewGroupTitle = "Команда";
        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.FoundUsers[0]);
        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.FoundUsers[1]);

        Assert.Equal(2, model.SelectedGroupMembers.Count);
        Assert.True(model.FoundUsers[0].IsSelected);
        Assert.True(model.CanCreateGroup);

        await ((NativeAsyncCommand)model.CreateGroupCommand).ExecuteAsync(null);

        var (title, memberIds) = Assert.Single(api.CreatedGroups);
        Assert.Equal("Команда", title);
        Assert.Equal(new[] { 42, 43 }, memberIds);
        Assert.False(model.IsNewConversationOpen);
        Assert.False(model.IsNewGroupMode);
        Assert.Empty(model.SelectedGroupMembers);
        Assert.Equal("g-new", model.SelectedConversation?.Id);
        Assert.Contains(model.Conversations, c => c.Id == "g-new");
    }

    [Fact]
    public async Task CreateGroupRequiresTitleAndMembers()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatUsers = new HubChatUserList
            {
                Items = [new HubChatUser { Id = 42, FullName = "Иван" }],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ToggleNewConversationCommand.Execute(null);
        await WaitFor(() => model.FoundUsers.Count == 1);

        Assert.False(model.CanCreateGroup);
        model.IsNewGroupMode = true;
        Assert.False(model.CanCreateGroup);
        model.NewGroupTitle = "К";
        Assert.False(model.CanCreateGroup);
        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.FoundUsers[0]);
        Assert.True(model.CanCreateGroup);

        // Повторный клик по тому же пользователю снимает выбор.
        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.FoundUsers[0]);
        Assert.Empty(model.SelectedGroupMembers);
        Assert.False(model.CanCreateGroup);
        Assert.Empty(api.CreatedGroups);
    }

    [Fact]
    public async Task CreateGroupFailureShowsBannerAndKeepsPanel()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatUsers = new HubChatUserList
            {
                Items = [new HubChatUser { Id = 42, FullName = "Иван" }],
            },
            CreateGroupException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ToggleNewConversationCommand.Execute(null);
        await WaitFor(() => model.FoundUsers.Count == 1);
        model.IsNewGroupMode = true;
        model.NewGroupTitle = "Команда";
        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.FoundUsers[0]);

        await ((NativeAsyncCommand)model.CreateGroupCommand).ExecuteAsync(null);

        Assert.True(model.HasBannerError);
        Assert.True(model.IsNewConversationOpen);
        Assert.Null(model.SelectedConversation);
    }

    [Fact]
    public async Task MembersPanelListsMembersAndManagerSeesRemove()
    {
        var api = MembersApiFixture("owner");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        Assert.True(model.IsMembersPanelOpen);
        Assert.Equal("Участники: 3", model.MembersTitleText);
        Assert.True(model.CanManageGroupMembers);
        var me = Assert.Single(model.GroupMembers, m => m.UserId == 7);
        var member = Assert.Single(model.GroupMembers, m => m.UserId == 42);
        var moderator = Assert.Single(model.GroupMembers, m => m.UserId == 43);
        // Себя-владельца исключить нельзя; member и moderator — можно (viewer owner).
        Assert.False(me.CanRemove);
        Assert.True(member.CanRemove);
        Assert.True(moderator.CanRemove);
        Assert.Equal("Владелец", me.RoleText);
        Assert.Null(member.RoleText);
        Assert.Equal("Модератор", moderator.RoleText);
    }

    [Fact]
    public async Task MembersPanelForMemberHidesManagement()
    {
        var api = MembersApiFixture("member");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        Assert.False(model.CanManageGroupMembers);
        Assert.DoesNotContain(model.GroupMembers, m => m.CanRemove);
    }

    /// WEB-91: вторая сторона сняла права, пока открыта панель участников —
    /// гейты и кнопки строк пересчитываются по свежей роли, устаревшее меню
    /// не предлагает недоступные действия.
    [Fact]
    public async Task RoleDemotionWhileMembersPanelOpenDisablesManagement()
    {
        var api = MembersApiFixture("owner");
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);
        Assert.True(model.CanManageGroupMembers);
        Assert.True(model.CanManageGroupOwners);
        Assert.Contains(model.GroupMembers, m => m.CanRemove);

        // Владелец передал права/снял: summary и detail уже отдают member.
        api.ChatConversations = new HubChatConversationList
        {
            Items = [Conv("g1", kind: "group", title: "Команда") with { ViewerMemberRole = "member" }],
        };
        api.ConversationDetailResult = api.ConversationDetailResult! with { ViewerMemberRole = "member" };
        realtime.RaiseEvent("chat.conversation.updated", "{}");

        await WaitFor(() => !model.CanManageGroupMembers, TimeSpan.FromSeconds(5));
        await WaitFor(() => model.GroupMembers.All(m => !m.CanRemove), TimeSpan.FromSeconds(5));
        Assert.False(model.CanManageGroupOwners);
        Assert.True(model.IsMembersPanelOpen); // панель не закрывается — данные остаются видимыми
    }

    [Fact]
    public async Task RemoveMemberCallsApiAndRefreshesPanel()
    {
        var api = MembersApiFixture("owner");
        api.RemoveMemberResult = api.ConversationDetailResult! with
        {
            MemberCount = 2,
            Members =
            [
                new HubChatMember
                {
                    User = new HubChatUser { Id = 7, FullName = "Я" },
                    MemberRole = "owner",
                },
                new HubChatMember
                {
                    User = new HubChatUser { Id = 43, FullName = "Анна Петрова" },
                    MemberRole = "moderator",
                },
            ],
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);
        var ivan = Assert.Single(model.GroupMembers, m => m.UserId == 42);

        ivan.RemoveCommand.Execute(null);
        await WaitFor(() => api.RemovedMembers.Count == 1);

        Assert.Equal(("g1", 42), api.RemovedMembers[0]);
        Assert.DoesNotContain(model.GroupMembers, m => m.UserId == 42);
        Assert.Equal("Участники: 2", model.MembersTitleText);
        Assert.Contains("2 участника", model.Conversations[0].KindText);
    }

    [Fact]
    public async Task MemberSearchAddsCandidateToGroup()
    {
        var api = MembersApiFixture("owner");
        api.ChatUsers = new HubChatUserList
        {
            Items = [new HubChatUser { Id = 55, FullName = "Новый Сотрудник" }],
        };
        api.AddMemberResult = api.ConversationDetailResult! with
        {
            MemberCount = 4,
            Members =
            [
                .. api.ConversationDetailResult!.Members!,
                new HubChatMember
                {
                    User = new HubChatUser { Id = 55, FullName = "Новый Сотрудник" },
                    MemberRole = "member",
                },
            ],
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        model.MemberSearchText = "новый";
        await WaitFor(() => model.MemberCandidateResults.Count == 1);

        await ((NativeAsyncCommand)model.PickMemberCandidateCommand)
            .ExecuteAsync(model.MemberCandidateResults[0]);

        Assert.Equal(("g1", 55), Assert.Single(api.AddedMembers));
        Assert.Contains(model.GroupMembers, m => m.UserId == 55);
        Assert.Equal("Участники: 4", model.MembersTitleText);
        Assert.Equal(string.Empty, model.MemberSearchText);
    }

    [Fact]
    public async Task LeaveGroupRemovesConversationAndClearsSelection()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("c1"),
                    Conv("g1", kind: "group", title: "Команда") with { ViewerMemberRole = "member" },
                ],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        var group = model.Conversations.First(c => c.Id == "g1");
        Assert.True(group.CanLeaveGroup);
        model.SelectedConversation = group;
        await WaitFor(() => !model.IsLoadingMessages);

        group.LeaveGroupCommand.Execute(null);
        await WaitFor(() => api.LeftConversations.Count == 1);

        Assert.Equal("g1", api.LeftConversations[0]);
        Assert.DoesNotContain(model.Conversations, c => c.Id == "g1");
        Assert.Null(model.SelectedConversation);
    }

    [Fact]
    public async Task LeaveGroupFailureShowsBannerAndKeepsConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("g1", kind: "group", title: "Команда") with { ViewerMemberRole = "member" }],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
            LeaveException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        var group = model.Conversations[0];
        model.SelectedConversation = group;
        await WaitFor(() => !model.IsLoadingMessages);

        group.LeaveGroupCommand.Execute(null);
        await WaitFor(() => model.HasBannerError);

        Assert.Contains(model.Conversations, c => c.Id == "g1");
    }

    [Fact]
    public void LeaveMenuShownOnlyForNonOwnerGroup()
    {
        var member = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "g1",
            Kind = "group",
            Title = "Команда",
            ViewerMemberRole = "member",
        });
        Assert.True(member.CanLeaveGroup);

        // Владельцу пункт скрыт: сервер требует successor_user_id при выходе.
        var owner = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "g2",
            Kind = "group",
            Title = "Команда",
            ViewerMemberRole = "owner",
        });
        Assert.False(owner.CanLeaveGroup);

        var direct = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "d1",
            Kind = "direct",
        });
        Assert.False(direct.CanLeaveGroup);

        // kind="task" — IsGroupLike, но group-API его отвергает: скрываем тоже.
        var task = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "t1",
            Kind = "task",
            Title = "Задача",
            ViewerMemberRole = "member",
        });
        Assert.False(task.CanLeaveGroup);
    }

    /// <summary>Fake с группой g1 и detail-ответом на 3 участника (viewer — role).</summary>
    private static FakeHubApiClient MembersApiFixture(string viewerRole)
    {
        var api = new FakeHubApiClient
        {
            StoredSession = new NativeSession(
                AccessToken: "t",
                RefreshToken: "r",
                ClientDeviceId: "d",
                AccessTokenExpiresAtUtc: DateTimeOffset.UtcNow.AddHours(1),
                UserId: 7,
                UserName: "me",
                FullName: "Я"),
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("g1", kind: "group", title: "Команда") with { ViewerMemberRole = viewerRole },
                ],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationDetailResult = new HubChatConversationDetail
            {
                Id = "g1",
                Kind = "group",
                Title = "Команда",
                MemberCount = 3,
                ViewerMemberRole = viewerRole,
                Members =
                [
                    new HubChatMember
                    {
                        User = new HubChatUser { Id = 7, FullName = "Я" },
                        MemberRole = viewerRole == "owner" ? "owner" : "member",
                    },
                    new HubChatMember
                    {
                        User = new HubChatUser { Id = 42, FullName = "Иван Иванов" },
                        MemberRole = "member",
                    },
                    new HubChatMember
                    {
                        User = new HubChatUser { Id = 43, FullName = "Анна Петрова" },
                        MemberRole = "moderator",
                    },
                ],
            },
        };
        return api;
    }

    // ---- Выбор диалога и сообщения ----

    [Fact]
    public async Task SelectingConversationLoadsMessagesAndMarksRead()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1", unread: 4)],
            },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m2", "c1", "второе", DateTimeOffset.UtcNow),
                    Msg("m1", "c1", "первое", DateTimeOffset.UtcNow.AddMinutes(-3)),
                ],
                HasOlder = true,
                OlderCursorMessageId = "m1",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 2);

        Assert.Equal(["m1", "m2"], model.Messages.Select(m => m.Id).ToArray());
        Assert.True(model.HasOlder);
        await WaitFor(() => api.ReadMarkedMessages.Count == 1);
        Assert.Equal(("c1", "m2"), api.ReadMarkedMessages[0]);
        Assert.Equal(0, model.Conversations[0].UnreadCount);
        Assert.False(model.Conversations[0].HasUnread);
    }

    [Fact]
    public async Task LoadOlderPrependsMessages()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m5", "c1", "новое", DateTimeOffset.UtcNow)],
                HasOlder = true,
                OlderCursorMessageId = "m5",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        api.ChatMessages = new HubChatMessageList
        {
            Items = [Msg("m2", "c1", "старое", DateTimeOffset.UtcNow.AddHours(-2))],
            HasOlder = false,
        };
        await ((NativeAsyncCommand)model.LoadOlderCommand).ExecuteAsync(null);

        Assert.Equal(["m2", "m5"], model.Messages.Select(m => m.Id).ToArray());
        Assert.Equal("m5", api.LastBeforeMessageId);
        Assert.False(model.HasOlder);
    }

    // ---- Отправка ----

    [Fact]
    public async Task SendAppendsMessageAndClearsComposer()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "  привет  ";

        Assert.True(model.SendCommand.CanExecute(null));
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        Assert.Equal(("c1", "привет"), Assert.Single(api.SentMessages));
        var message = Assert.Single(model.Messages);
        Assert.Equal("привет", message.BodyText);
        Assert.True(message.IsOwn);
        Assert.Equal(string.Empty, model.ComposerText);
    }

    [Fact]
    public async Task SendFailureKeepsTextAndShowsBanner()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "важное сообщение";

        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        Assert.True(model.HasBannerError);
        Assert.Equal("важное сообщение", model.ComposerText);
        // WEB-54: оптимистичный пузырь остаётся в ленте с ⚠ (web failed).
        var failedBubble = Assert.Single(model.Messages);
        Assert.True(failedBubble.IsSendFailed);
    }

    /// WEB-13: повтор после сбоя идёт с тем же client_message_id —
    /// серверная дедупликация не даёт двойной вставки, как retry в web.
    [Fact]
    public async Task SendRetryReusesClientMessageId()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "текст повтора";

        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        Assert.True(model.HasBannerError);

        api.ChatSendException = null;
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        Assert.Equal(2, api.SentClientMessageIds.Count);
        var retryId = Assert.IsType<string>(api.SentClientMessageIds[0]);
        Assert.False(string.IsNullOrEmpty(retryId));
        Assert.Equal(retryId, api.SentClientMessageIds[1]);
        Assert.Single(api.SentMessages);
        Assert.Equal(string.Empty, model.ComposerText);
        Assert.False(model.HasBannerError);
    }

    /// WEB-14: переключение диалога во время in-flight отправки —
    /// сообщение встаёт в ИСХОДНЫЙ диалог, не в открытую чужую ленту.
    [Fact]
    public async Task SendInFlightGoesToOriginalConversation()
    {
        var gate = new TaskCompletionSource();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            SendMessageGate = () => gate.Task,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "in-flight текст";

        var sendTask = ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => !model.IsLoadingMessages);
        gate.SetResult();
        await sendTask;

        Assert.Single(api.SentMessages);
        Assert.Equal("c1", api.SentMessages[0].ConversationId);
        Assert.Empty(model.Messages);
        Assert.Equal(string.Empty, model.ComposerText);
    }

    /// WEB-53: детерминированный вариант WEB-14 — во время in-flight отправки
    /// в B открыт и набран свой черновик: ответ A не очищает его и не
    /// вставляется в ленту B.
    [Fact]
    public async Task SendInFlightKeepsOtherConversationDraft()
    {
        var gate = new TaskCompletionSource();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            SendMessageGate = () => gate.Task,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "in-flight текст";

        var sendTask = ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "черновик второго";
        gate.SetResult();
        await sendTask;

        Assert.Single(api.SentMessages);
        Assert.Equal("c1", api.SentMessages[0].ConversationId);
        Assert.Empty(model.Messages);
        Assert.Equal("черновик второго", model.ComposerText);
    }

    /// WEB-51: неизменный повтор — та же попытка и тот же client_message_id;
    /// изменённый текст — новая попытка с новым id (сохраняется отдельно).
    [Fact]
    public async Task SendRetryWithEditedTextGetsNewClientMessageId()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "попытка A";

        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        Assert.True(model.HasBannerError);

        api.ChatSendException = null;
        model.ComposerText = "изменённая попытка B";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        Assert.Equal(2, api.SentClientMessageIds.Count);
        Assert.NotEqual(api.SentClientMessageIds[0], api.SentClientMessageIds[1]);
        var sent = Assert.Single(api.SentMessages);
        Assert.Equal("изменённая попытка B", sent.Body);
    }

    /// WEB-51: смена цели ответа после сбоя — тоже новая попытка:
    /// reply_to входит в идемпотентный ключ, а не только текст.
    [Fact]
    public async Task SendRetryWithChangedReplyGetsNewClientMessageId()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "входящее", DateTimeOffset.UtcNow)],
            },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.BeginReplyCommand.Execute(model.Messages[0]);
        model.ComposerText = "ответ";

        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        api.ChatSendException = null;

        model.CancelComposerContextCommand.Execute(null);
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        Assert.Equal(2, api.SentClientMessageIds.Count);
        Assert.NotEqual(api.SentClientMessageIds[0], api.SentClientMessageIds[1]);
    }

    /// WEB-52: «Повторить» в баннере после сбоя отправки replay'ит именно
    /// попытку (тот же client_message_id), а не перезагружает список чатов.
    [Fact]
    public async Task BannerRetryReplaysFailedSend()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        var listCalls = api.ConversationsCallCount;
        model.ComposerText = "важное сообщение";

        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        Assert.True(model.HasBannerError);

        api.ChatSendException = null;
        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        var sent = Assert.Single(api.SentMessages);
        Assert.Equal("важное сообщение", sent.Body);
        Assert.Equal(2, api.SentClientMessageIds.Count);
        Assert.Equal(api.SentClientMessageIds[0], api.SentClientMessageIds[1]);
        Assert.Equal(listCalls, api.ConversationsCallCount);
        Assert.Single(model.Messages);
        Assert.Equal(string.Empty, model.ComposerText);
        Assert.False(model.HasBannerError);
    }

    /// WEB-52: баннерный «Повторить» при открытом ДРУГОМ диалоге отправляет
    /// сохранённую попытку в её диалог, а не черновик открытого.
    [Fact]
    public async Task BannerRetrySendsStoredPayloadNotOtherDraft()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "текст первого";

        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        api.ChatSendException = null;

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "черновик второго";
        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        var sent = Assert.Single(api.SentMessages);
        Assert.Equal("c1", sent.ConversationId);
        Assert.Equal("текст первого", sent.Body);
        Assert.Equal("черновик второго", model.ComposerText);
        Assert.Empty(model.Messages);
        Assert.False(model.HasBannerError);
    }

    /// WEB-52: при ошибке истории баннерный «Повторить» перечитывает историю,
    /// а не replay сохранённой failed-отправки другого диалога.
    [Fact]
    public async Task BannerRetryOnHistoryErrorRetriesHistoryNotStoredSend()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c2", "текст истории", DateTimeOffset.UtcNow)],
            },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "не отправилось";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        Assert.Single(api.SentClientMessageIds);

        // Переключаемся в c2: его история падает — баннер показывает ошибку истории.
        api.ChatMessagesException = new HubApiException(HubApiErrorKind.Transport, "history down");
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => model.HasBannerError);
        Assert.True(model.HasHistoryError);
        api.ChatMessagesException = null;

        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        // Повторилась именно история c2 — отправка c1 НЕ запускалась повторно.
        Assert.Single(api.SentClientMessageIds);
        Assert.Empty(api.SentMessages);
        Assert.Equal("c2", api.LastMessagesConversationId);
        Assert.Contains(model.Messages, m => m.Id == "m1");
        Assert.False(model.HasBannerError);
    }

    /// WEB-52: при ошибке списка диалогов баннерный «Повторить» перечитывает
    /// список — сохранённая failed-отправка другого диалога не запускается.
    [Fact]
    public async Task BannerRetryOnListErrorRetriesListNotStoredSend()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "не отправилось";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        Assert.Single(api.SentClientMessageIds);

        // Список ломается → баннер ошибки списка поверх failed-отправки.
        api.ChatConversationsException = new HubApiException(HubApiErrorKind.Transport, "list down");
        var callCount = api.ConversationsCallCount;
        await ((NativeAsyncCommand)model.RefreshConversationsCommand).ExecuteAsync(null);
        Assert.True(model.HasBannerError);
        api.ChatConversationsException = null;

        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        Assert.Single(api.SentClientMessageIds);
        Assert.Empty(api.SentMessages);
        Assert.True(api.ConversationsCallCount > callCount);
        Assert.False(model.HasBannerError);
    }

    /// WEB-56: неудачные попытки не переживают выход из аккаунта — после Reset()
    /// «Повторить» не отправляет нагрузку старой сессии.
    [Fact]
    public async Task FailedSendDoesNotSurviveLogout()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "тайное сообщение";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        Assert.Single(api.SentClientMessageIds);
        api.ChatSendException = null;

        model.Reset();
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "текст новой сессии";

        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        // Replay старой попытки не случился: отправка не вызывалась вообще,
        // черновик новой сессии не тронут.
        Assert.Single(api.SentClientMessageIds);
        Assert.Empty(api.SentMessages);
        Assert.Equal("текст новой сессии", model.ComposerText);
    }

    /// WEB-56: ответ отправки, вернувшийся после Reset(), не применяется —
    /// сообщение не встаёт в ленту, failed-send не восстанавливается.
    [Fact]
    public async Task LateSendResponseFromOldSessionIsNotApplied()
    {
        var gate = new TaskCompletionSource();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            SendMessageGate = () => gate.Task,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "запоздалая отправка";

        var sendTask = ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        model.Reset();
        gate.SetResult();
        await sendTask;

        Assert.Empty(model.Messages);
        Assert.False(model.HasBannerError);
        Assert.Single(api.SentClientMessageIds);
    }

    /// WEB-58: окончательный отказ сервера (400) не предлагает повтор той же
    /// нагрузки — failed-send не сохраняется, кнопки «Повторить» нет.
    [Fact]
    public async Task RejectedSendDoesNotOfferRetryOfSamePayload()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(
                HubApiErrorKind.Http, "invalid text", HttpStatusCode.BadRequest),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "отклонённый текст";

        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        Assert.True(model.HasBannerError);
        Assert.False(model.HasBannerRetry);
        Assert.Single(api.SentClientMessageIds);

        // Даже вызов RetryCommand напрямую повторной отправки не делает.
        api.ChatSendException = null;
        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);
        Assert.Single(api.SentClientMessageIds);
        Assert.Empty(api.SentMessages);
    }

    /// WEB-14/55: запоздалое подтверждение отправки A не стирает черновик B
    /// того же чата — ни в поле после возврата, ни в хранилище.
    [Fact]
    public async Task LateSendAckKeepsNewerDraftInStoreAndComposer()
    {
        var gate = new TaskCompletionSource();
        var draftStore = new FakeChatDraftStore();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            SendMessageGate = () => gate.Task,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime(), draftStore);
        await model.LoadAsync();
        var c1 = model.Conversations.First(c => c.Id == "c1");
        model.SelectedConversation = c1;
        await WaitFor(() => !model.IsLoadingMessages);

        model.ComposerText = "A";
        var sendTask = ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        model.ComposerText = "B"; // новый текст за время полёта A
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => !model.IsLoadingMessages);
        gate.SetResult();
        await sendTask;

        model.SelectedConversation = c1;
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.Single(api.SentMessages);
        Assert.Equal(("c1", "A"), api.SentMessages[0]);
        Assert.Equal("B", model.ComposerText);
        Assert.Equal("B", draftStore.StoredDrafts["c1"]);
    }

    /// WEB-14/55: неизменённый черновик сгорает после подтверждения, а текст,
    /// набранный после сбоя, повтор через баннер не стирает.
    [Fact]
    public async Task BannerRetryBurnsMatchingDraftKeepsNewer()
    {
        var draftStore = new FakeChatDraftStore();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime(), draftStore);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        // Случай 1: черновик не менялся после сбоя — retry его сгорает.
        model.ComposerText = "текст";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        api.ChatSendException = null;
        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);
        Assert.Single(api.SentMessages);
        await WaitFor(() => !draftStore.StoredDrafts.ContainsKey("c1"));

        // Случай 2: после сбоя набрали другой текст — retry replay'ит старую
        // попытку, а свежий черновик остаётся и в поле, и в хранилище.
        api.ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down");
        model.ComposerText = "второй текст";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        model.ComposerText = "ещё свежее";
        await WaitFor(() => draftStore.StoredDrafts.ContainsKey("c1"));
        api.ChatSendException = null;
        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        Assert.Equal(2, api.SentMessages.Count);
        Assert.Equal(("c1", "второй текст"), api.SentMessages[1]);
        Assert.Equal("ещё свежее", model.ComposerText);
        Assert.Equal("ещё свежее", draftStore.StoredDrafts["c1"]);
    }

    /// WEB-54: задержанная отправка видна оптимистичным пузырём («…»,
    /// web optimisticStatus=sending); подтверждение сливает его в одну
    /// строку с галочкой доставки — без второго пузыря.
    [Fact]
    public async Task SendShowsPendingBubbleThenConfirms()
    {
        var gate = new TaskCompletionSource();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            SendMessageGate = () => gate.Task,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "летит";

        var sendTask = ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        await WaitFor(() => model.Messages.Count == 1);
        Assert.True(model.Messages[0].IsSendPending);
        Assert.Equal("…", model.Messages[0].StatusText);
        Assert.Equal("летит", model.Messages[0].BodyText);

        gate.SetResult();
        await sendTask;

        var delivered = Assert.Single(model.Messages);
        Assert.Null(delivered.SendState);
        Assert.False(delivered.IsSendPending);
    }

    /// WEB-54: ошибка оставляет ⚠-пузырь в ленте; баннерный «Повторить»
    /// возвращает его в «…», и после ответа — всё та же единственная строка.
    [Fact]
    public async Task SendFailureLeavesFailedBubbleUntilRetry()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "важное";

        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        var bubble = Assert.Single(model.Messages);
        Assert.True(bubble.IsSendFailed);
        Assert.Equal("⚠", bubble.StatusText);
        Assert.True(model.HasBannerError);

        api.ChatSendException = null;
        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        var delivered = Assert.Single(model.Messages);
        Assert.Null(delivered.SendState);
        Assert.Equal("✓", delivered.StatusText);
        Assert.False(model.HasBannerError);
    }

    /// WEB-55: подтверждение отправленного A не стирает новый ввод B,
    /// набранный в том же поле, пока A был в полёте.
    [Fact]
    public async Task SendAckKeepsNewlyTypedComposerText()
    {
        var gate = new TaskCompletionSource();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            SendMessageGate = () => gate.Task,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "сообщение A";

        var sendTask = ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        model.ComposerText = "черновик B";
        gate.SetResult();
        await sendTask;

        Assert.Single(api.SentMessages);
        Assert.Equal("сообщение A", api.SentMessages[0].Body);
        Assert.Equal("черновик B", model.ComposerText);
        Assert.Single(model.Messages);
    }

    /// WEB-56: неудачные отправки в двух диалогах не замещают друг друга —
    /// «Повторить» на каждом диалоге replay'ит её собственные id и нагрузку.
    [Fact]
    public async Task FailedSendsAreIndependentPerConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "текст первого";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "текст второго";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        api.ChatSendException = null;
        // На c2 — «Повторить» replay'ит попытку c2, не черновик и не попытку c1.
        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);
        Assert.Single(api.SentMessages);
        Assert.Equal(("c2", "текст второго"), api.SentMessages[0]);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.RetryCommand).ExecuteAsync(null);

        Assert.Equal(2, api.SentMessages.Count);
        Assert.Equal(("c1", "текст первого"), api.SentMessages[1]);
        // Каждая попытка сохранила собственный client_message_id (1,2 — исходные;
        // 3 — replay c2 с id[1], 4 — replay c1 с id[0]).
        Assert.Equal(4, api.SentClientMessageIds.Count);
        Assert.Equal(api.SentClientMessageIds[1], api.SentClientMessageIds[2]);
        Assert.Equal(api.SentClientMessageIds[0], api.SentClientMessageIds[3]);
    }

    /// WEB-58: отказ сервера (400 с detail) и сетевой сбой показывают разные
    /// конкретные причины — текст не смешивается в один «не удалось».
    [Fact]
    public async Task SendFailureShowsServerReasonDistinctFromTransport()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(
                HubApiErrorKind.Http,
                "Сообщение слишком длинное (максимум 8000 символов)",
                System.Net.HttpStatusCode.BadRequest),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.ComposerText = "длинный";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        await WaitFor(() => model.HasBannerError);
        Assert.Contains("Сообщение слишком длинное", model.BannerErrorText);
        Assert.Contains(model.Messages, m => m.IsSendFailed); // пузырь остаётся для повтора

        // Сетевой сбой — своя формулировка про соединение, не серверный текст.
        api.ChatSendException = new HubApiException(HubApiErrorKind.Transport, "down");
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        await WaitFor(() => model.BannerErrorText?.Contains("соединени") == true);
    }

    /// WEB-60: оригинал удалили/изменили, пока выбирали получателя — пересылка
    /// идёт по id (сервер отдаёт актуальное тело); удалённый оригинал отвечает
    /// ошибкой, а не «пустой пересылкой», панель и контекст сохраняются.
    [Fact]
    public async Task ForwardOfDeletedOriginalShowsErrorKeepsContext()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "исходный", DateTimeOffset.UtcNow)],
            },
            ForwardException = new HubApiException(
                HubApiErrorKind.Http, "Message not found", System.Net.HttpStatusCode.NotFound),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.BeginForwardCommand.Execute(model.Messages[0]);
        var target = model.ForwardTargets.First(t => t.Id == "c2");
        await ((NativeAsyncCommand)model.PickForwardTargetCommand).ExecuteAsync(target);

        await WaitFor(() => model.HasBannerError);
        Assert.Single(api.ForwardCalls);
        Assert.True(model.IsForwardPanelOpen);      // контекст не потерян — можно выбрать заново
        Assert.NotNull(model.ForwardingMessage);
        Assert.DoesNotContain(model.Conversations.First(c => c.Id == "c2").Title, "forward");
    }

    /// WEB-67: догрузка старшей страницы через полночь — ровно один разделитель
    /// на дату: у первого сообщения дня пилюля, у продолжения дня её нет.
    [Fact]
    public async Task OlderPageAcrossMidnightKeepsOneSeparatorPerDay()
    {
        var today = DateTime.Today.AddHours(8);
        var yesterday = today.AddDays(-1).AddHours(15); // 23:00 вчера
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m3", "c1", "утро", today), Msg("m4", "c1", "ещё утро", today.AddMinutes(2))],
                HasOlder = true,
                OlderCursorMessageId = "m3",
            },
            ChatMessagesFactory = before => before is null
                ? new HubChatMessageList
                {
                    Items = [Msg("m3", "c1", "утро", today), Msg("m4", "c1", "ещё утро", today.AddMinutes(2))],
                    HasOlder = true,
                    OlderCursorMessageId = "m3",
                }
                : new HubChatMessageList
                {
                    Items = [Msg("m1", "c1", "вечер", yesterday), Msg("m2", "c1", "ночь", yesterday.AddMinutes(30))],
                },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 2);

        await ((NativeAsyncCommand)model.LoadOlderCommand).ExecuteAsync(null);
        await WaitFor(() => model.Messages.Count == 4);

        Assert.True(model.Messages[0].ShowDaySeparator);  // вчера — первая строка
        Assert.Equal("Вчера", model.Messages[0].DaySeparatorText);
        Assert.False(model.Messages[1].ShowDaySeparator); // тот же вчерашний день
        Assert.True(model.Messages[2].ShowDaySeparator);  // полночь пересекли — новая дата
        Assert.Equal("Сегодня", model.Messages[2].DaySeparatorText);
        Assert.False(model.Messages[3].ShowDaySeparator);
    }

    /// WEB-67: стык страниц внутри одного дня — разделитель только у первой
    /// строки дня, у головы текущей страницы дубля нет.
    [Fact]
    public async Task OlderPageSameDayDoesNotDuplicateSeparator()
    {
        var today = DateTime.Today.AddHours(8);
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m3", "c1", "десять", today.AddHours(2))],
                HasOlder = true,
                OlderCursorMessageId = "m3",
            },
            ChatMessagesFactory = before => before is null
                ? new HubChatMessageList
                {
                    Items = [Msg("m3", "c1", "десять", today.AddHours(2))],
                    HasOlder = true,
                    OlderCursorMessageId = "m3",
                }
                : new HubChatMessageList
                {
                    Items = [Msg("m1", "c1", "восемь", today), Msg("m2", "c1", "девять", today.AddHours(1))],
                },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        await ((NativeAsyncCommand)model.LoadOlderCommand).ExecuteAsync(null);
        await WaitFor(() => model.Messages.Count == 3);

        Assert.True(model.Messages[0].ShowDaySeparator);
        Assert.False(model.Messages[1].ShowDaySeparator);
        Assert.False(model.Messages[2].ShowDaySeparator); // старый верх страницы — без дубля
    }

    /// WEB-104: при открытом пикере подписи эмодзи идёт в AttachmentCaption,
    /// черновик композера не трогается; после закрытия — снова в черновик.
    [Fact]
    public async Task CaptionEmojiPickerInsertsIntoCaptionNotComposer()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        var filePath = Path.Combine(Path.GetTempPath(), $"cap-{Guid.NewGuid():N}.txt");
        await File.WriteAllTextAsync(filePath, "x");
        try
        {
            await model.AttachFilesAsync([filePath], CancellationToken.None);
            Assert.True(model.IsAttachmentConfirmOpen);
            model.ComposerText = "черновик";

            model.IsCaptionEmojiOpen = true;
            model.InsertEmojiCommand.Execute("😀");
            Assert.Equal("😀", model.AttachmentCaption);
            Assert.Equal("черновик", model.ComposerText);

            model.IsCaptionEmojiOpen = false;
            model.InsertEmojiCommand.Execute("🎉");
            Assert.Equal("😀", model.AttachmentCaption);
            Assert.Equal("черновик🎉", model.ComposerText);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    /// WEB-86: после события UIA-имя возвращает актуальный текст или
    /// «Сообщение удалено», не прежнее содержимое — диктор читает новое.
    [Fact]
    public async Task AutomationNameRefreshesOnEditAndDelete()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "старое", DateTimeOffset.UtcNow)],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);
        var message = model.Messages[0];
        var changed = new List<string?>();
        message.PropertyChanged += (_, e) => changed.Add(e.PropertyName);

        realtime.RaiseEvent("chat.message.updated", """
            {"message":{"id":"m1","conversation_id":"c1","kind":"text","body":"новое тело","edited_at":"2024-01-01T10:00:00Z"}}
            """);
        Assert.Contains(nameof(ChatMessageViewModel.AutomationName), changed);
        Assert.Contains("новое тело", message.AutomationName);

        changed.Clear();
        realtime.RaiseEvent("chat.message.deleted", """{"message_id":"m1","conversation_id":"c1"}""");
        Assert.Contains(nameof(ChatMessageViewModel.AutomationName), changed);
        Assert.Contains("Сообщение удалено", message.AutomationName);
        Assert.DoesNotContain("новое тело", message.AutomationName);
    }

    /// WEB-77: чат закрыли, пока StartAsync микрофона ещё в полёте — запись не
    /// должна «догнать» чужой диалог: рекордер обрывается, микрофон не
    /// остаётся включённым, черновик в новом чате не появляется.
    [Fact]
    public async Task VoiceStartInFlightAbortsOnConversationSwitch()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var recorder = new FakeNativeVoiceRecorder
        {
            StartGate = new TaskCompletionSource<object?>(),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            VoiceRecorderFactory = () => recorder,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        var startTask = ((NativeAsyncCommand)model.StartVoiceRecordingCommand).ExecuteAsync(null);
        // Запрос доступа к микрофону ещё не завершён — уходим в другой чат.
        model.SelectedConversation =
            model.Conversations.First(c => !ReferenceEquals(c, model.SelectedConversation));
        await WaitFor(() => !model.IsLoadingMessages);

        recorder.StartGate.SetResult(null);
        await startTask;

        Assert.True(recorder.Aborted);
        Assert.True(recorder.Disposed);
        Assert.False(model.IsVoiceRecording);
        Assert.False(model.VoiceBarVisible);
        Assert.False(model.HasVoiceDraft);
    }

    /// WEB-75: быстрое листание при медленном декоде — запоздавший ответ
    /// первого фото не перезаписывает уже показанное второе (marker-гард
    /// _mediaViewerLoadMarker).
    [Fact]
    public async Task MediaViewerStaleDecodeDoesNotOverwriteCurrent()
    {
        var gateA = new TaskCompletionSource<byte[]>();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    new HubChatMessage
                    {
                        Id = "m1",
                        ConversationId = "c1",
                        Kind = "text",
                        Body = "фото",
                        CreatedAt = DateTimeOffset.UtcNow,
                        Attachments =
                        [
                            new HubChatAttachment
                            {
                                Id = "a1", Kind = "image", FileName = "первое.png",
                                MimeType = "image/png",
                            },
                            new HubChatAttachment
                            {
                                Id = "a2", Kind = "image", FileName = "второе.png",
                                MimeType = "image/png",
                            },
                        ],
                    },
                ],
            },
            ImageDownloadAsyncFactory = path => path.Contains("/a1/", StringComparison.Ordinal)
                ? gateA.Task
                : Task.FromResult(TestImageBytes.Png1X1),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
        await WaitFor(() => model.IsMediaViewerLoading); // первое в полёте
        model.MediaViewerNextCommand.Execute(null);
        await WaitFor(() => model.MediaViewerTitle == "второе.png" && !model.IsMediaViewerLoading);

        // Запоздалый декод первого — снимок устарел, второе не перезаписывается.
        gateA.SetResult(TestImageBytes.Png1X1);
        await Task.Delay(50);
        Assert.Equal("второе.png", model.MediaViewerTitle);
        Assert.Equal("2 из 2", model.MediaViewerCounterText);
        Assert.NotNull(model.MediaViewerImage);
    }

    /// WEB-74: сбой финализации complete после загруженных чанков —
    /// ручной повтор идёт под тем же client_message_id и не дублирует
    /// сообщение (серверная идемпотентность по ключу).
    [Fact]
    public async Task AttachCompleteFailureRetriesWithSameClientMessageId()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, new byte[1024]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
                UploadChunkSize = 64 * 1024,
                UploadCompleteException = new InvalidOperationException("lost complete"),
                UploadCompletedMessage = Msg("m-ok", "c1", "файл", DateTimeOffset.UtcNow),
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

            Assert.NotNull(model.BannerErrorText);
            Assert.Single(model.PendingAttachments);
            Assert.Empty(api.CompletedSessions);
            var firstSessionId = Assert.Single(api.UploadSessionRequests).ClientMessageId;

            api.UploadCompleteException = null;
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

            Assert.Equal(2, api.UploadSessionRequests.Count);
            Assert.Equal(firstSessionId, api.UploadSessionRequests[1].ClientMessageId);
            Assert.Single(api.CompletedSessions);
            Assert.Single(model.Messages);
            Assert.Empty(model.PendingAttachments);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    /// WEB-71: исходный файл исчез между предпросмотром и отправкой —
    /// upload-сессия не стартует, баннер называет файл, очередь жива.
    [Fact]
    public async Task AttachSendReportsVanishedSourceFile()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, new byte[1024]);
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await model.AttachFilesAsync([filePath], CancellationToken.None);
        Assert.Single(model.PendingAttachments);

        File.Delete(filePath); // ушёл между предпросмотром и «Отправить»
        await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

        Assert.Contains("не найден", model.BannerErrorText);
        Assert.Empty(api.UploadSessionRequests);
        Assert.Single(model.PendingAttachments); // очередь не потеряна
    }

    /// WEB-71: исходник переписали другим содержимым ТОГО ЖЕ размера — upload
    /// не стартует молча: баннер про изменение, подпись и остальные файлы целы.
    [Fact]
    public async Task AttachSendReportsSameSizeContentSwap()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        var keepPath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.bin");
        await File.WriteAllBytesAsync(filePath, Enumerable.Repeat((byte)'A', 1024).ToArray());
        await File.WriteAllBytesAsync(keepPath, Enumerable.Repeat((byte)'K', 512).ToArray());
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath, keepPath], CancellationToken.None);
            Assert.Equal(2, model.PendingAttachments.Count);
            model.AttachmentCaption = "подпись";

            // Подмена содержимого с сохранением размера — size-only не видит.
            await File.WriteAllBytesAsync(filePath, Enumerable.Repeat((byte)'B', 1024).ToArray());
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

            Assert.Contains("изменился", model.BannerErrorText);
            Assert.Empty(api.UploadSessionRequests);
            Assert.Equal(2, model.PendingAttachments.Count);
            Assert.Equal("подпись", model.AttachmentCaption);
        }
        finally
        {
            File.Delete(filePath);
            File.Delete(keepPath);
        }
    }

    /// WEB-70: утрата членства при открытой истории и поиске — лента чистится,
    /// хиты глобального поиска в удалённый диалог недоступны.
    [Fact]
    public async Task RemovedConversationClearsFeedAndSearchHits()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "лента", DateTimeOffset.UtcNow)],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 1);
        model.GlobalSearchResults.Add(new HubChatGlobalSearchHit
        {
            ConversationId = "c1",
            MessageId = "m1",
            Preview = "лента",
        });
        model.GlobalSearchResults.Add(new HubChatGlobalSearchHit
        {
            ConversationId = "c2",
            MessageId = "m9",
            Preview = "другой",
        });

        realtime.RaiseEvent(
            "chat.conversation.removed",
            "{\"conversation_id\":\"c1\"}");

        Assert.Null(model.SelectedConversation);
        Assert.Empty(model.Messages);
        Assert.DoesNotContain(model.Conversations, c => c.Id == "c1");
        Assert.Single(model.GlobalSearchResults);
        Assert.Equal("c2", model.GlobalSearchResults[0].ConversationId);
    }

    /// WEB-69: правка приходит раньше/независимо от повтора создания — более
    /// старый снимок message_received не откатывает новое состояние.
    [Fact]
    public async Task StaleMessageEchoDoesNotRollbackNewerEdit()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "исходное", now.AddMinutes(-1), own: true)],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 1);

        // Правка пришла по WS первой.
        realtime.RaiseEvent(
            "chat.message.updated",
            "{\"message\":{\"id\":\"m1\",\"conversation_id\":\"c1\",\"kind\":\"text\"," +
            "\"body\":\"отредактировано\",\"edited_at\":\"" + now.ToString("o") + "\"}}");
        Assert.Equal("отредактировано", model.Messages[0].BodyText);
        Assert.Equal("изм.", model.Messages[0].EditedText);

        // Запоздалый pre-edit снимок (повтор создания) — состояние не откатывается.
        realtime.RaiseEvent(
            "chat.message_received",
            "{\"message\":{\"id\":\"m1\",\"conversation_id\":\"c1\",\"kind\":\"text\"," +
            "\"body\":\"исходное\",\"created_at\":\"" + now.AddMinutes(-1).ToString("o") + "\"}}");
        Assert.Single(model.Messages);
        Assert.Equal("отредактировано", model.Messages[0].BodyText);
        Assert.Equal("изм.", model.Messages[0].EditedText);
    }

    /// WEB-68: бейдж «Вниз» — собственное исходящее не считается, удалённое
    /// входящее выпадает из счётчика, повторное событие не дублирует.
    [Fact]
    public async Task ScrollFabBadgeSkipsOwnDeletedAndDuplicate()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("i1", "c1", "входящее", now.AddMinutes(-2)),
                    Msg("o1", "c1", "своё", now.AddMinutes(-1), own: true),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 2);

        // Ниже фолда пришли: чужое + своё — бейдж считает только чужое.
        model.NotifyMessagesBelowViewport(
            new System.Collections.ArrayList { model.Messages[0], model.Messages[1] });
        Assert.Equal("1", model.ScrollFabBadgeText);

        // Повторное событие для того же сообщения — без дубля.
        model.NotifyMessagesBelowViewport(new System.Collections.ArrayList { model.Messages[0] });
        Assert.Equal("1", model.ScrollFabBadgeText);

        // Входящее удалено — выпадает из счётчика (web пропускает is_deleted).
        model.Messages[0].Update(new HubChatMessage
        {
            Id = "i1",
            ConversationId = "c1",
            Body = "",
            Kind = "text",
            IsDeleted = true,
            CreatedAt = now.AddMinutes(-2),
        });
        Assert.Null(model.ScrollFabBadgeText);
    }

    /// WEB-65: «Вниз» из якорного окна догружает промежуток до последнего
    /// сообщения (web jump-to-latest + loadNewerMessages по has_newer).
    [Fact]
    public async Task ScrollToEndFromAnchorWindowLoadsNewerGap()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "первое", now.AddMinutes(-10))],
            },
            ThreadBootstrapResult = new HubChatThreadBootstrap
            {
                Items =
                [
                    Msg("m10", "c1", "якорь-2", now.AddMinutes(-3)),
                    Msg("m11", "c1", "якорь-1", now.AddMinutes(-2)),
                    Msg("m12", "c1", "якорь", now.AddMinutes(-1)),
                ],
                HasOlder = false,
                HasNewer = true,
                NewerCursorMessageId = "m12",
                InitialAnchorMessageId = "m10",
            },
        };
        api.ChatMessagesAsyncFactory = (_, _) => Task.FromResult(
            api.LastAfterMessageId is not null
                ? new HubChatMessageList
                {
                    Items =
                    [
                        Msg("m13", "c1", "новее 1", now.AddSeconds(-30)),
                        Msg("m14", "c1", "последнее", now),
                    ],
                    HasNewer = false,
                }
                : new HubChatMessageList
                {
                    Items = [Msg("m1", "c1", "первое", now.AddMinutes(-10))],
                });
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 1);

        // Переход к далёкому якорю — окно отрезано от хвоста.
        model.PickSearchResultCommand.Execute(model.Messages[0]);
        await WaitFor(() => model.Messages.Count == 3 && model.Messages[2].Id == "m12");
        Assert.True(model.HasNewer);

        var signalBefore = model.ScrollToEndSignal;
        await ((NativeAsyncCommand)model.ScrollToEndCommand).ExecuteAsync(null);

        Assert.Equal(["m10", "m11", "m12", "m13", "m14"], model.Messages.Select(m => m.Id).ToArray());
        Assert.False(model.HasNewer);
        Assert.True(model.ScrollToEndSignal > signalBefore);
    }

    /// WEB-64: старая страница и новое входящее приходят одновременно —
    /// порядок хронологический, новое садится в хвост, старые — сверху.
    [Fact]
    public async Task OlderPageAndIncomingInterleaveChronologically()
    {
        var now = DateTimeOffset.UtcNow;
        var gate = new TaskCompletionSource<HubChatMessageList>();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessagesAsyncFactory = (_, before) => before is null
                ? Task.FromResult(new HubChatMessageList
                {
                    Items = [Msg("m10", "c1", "текущее", now)],
                    HasOlder = true,
                    OlderCursorMessageId = "m10",
                })
                : gate.Task,
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 1 && model.HasOlder);

        var loadTask = ((NativeAsyncCommand)model.LoadOlderCommand).ExecuteAsync(null);
        // Пока старая страница в полёте — новое входящее в хвост.
        realtime.RaiseEvent(
            "chat.message_received",
            "{\"message\":{\"id\":\"m20\",\"conversation_id\":\"c1\",\"kind\":\"text\"," +
            "\"body\":\"новое\",\"created_at\":\"" + now.AddMinutes(1).ToString("o") + "\"}}");
        gate.SetResult(new HubChatMessageList
        {
            Items =
            [
                Msg("m5", "c1", "старое 2", now.AddMinutes(-3)),
                Msg("m6", "c1", "старое 1", now.AddMinutes(-2)),
            ],
            HasOlder = false,
        });
        await loadTask;

        Assert.Equal(["m5", "m6", "m10", "m20"], model.Messages.Select(m => m.Id).ToArray());
    }

    /// WEB-63: страница целиком из уже видимых ID — дублей нет, курсор не
    /// продвинулся → история исчерпана, повторных запросов нет (web
    /// olderHistoryExhausted / appendedCount===0 → hasMore=false).
    [Fact]
    public async Task FullyOverlappingOlderPageMarksHistoryExhausted()
    {
        var now = DateTimeOffset.UtcNow;
        var olderCalls = 0;
        HubChatMessageList Page(string? before) => before is null
            ? new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "c1", "старое", now.AddMinutes(-2)),
                    Msg("m2", "c1", "новее", now.AddMinutes(-1)),
                ],
                HasOlder = true,
                OlderCursorMessageId = "m1",
            }
            : new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "c1", "старое", now.AddMinutes(-2)),
                    Msg("m2", "c1", "новее", now.AddMinutes(-1)),
                ],
                HasOlder = true,
                OlderCursorMessageId = "m1",
            };
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessagesFactory = before =>
            {
                if (before is not null)
                {
                    olderCalls++;
                }

                return Page(before);
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 2);
        Assert.True(model.HasOlder);

        await ((NativeAsyncCommand)model.LoadOlderCommand).ExecuteAsync(null);

        // Дублей нет, история исчерпана — повторный запрос не уходит.
        Assert.Equal(2, model.Messages.Count);
        Assert.False(model.HasOlder);
        Assert.False(model.LoadOlderCommand.CanExecute(null));
        Assert.Equal(1, olderCalls);
    }

    /// WEB-61: устаревшая страница A не трогает ленту B; быстрый возврат в A
    /// запускает свежую загрузку.
    [Fact]
    public async Task StaleHistoryPageDoesNotReplaceCurrentFeed()
    {
        var gateA = new TaskCompletionSource<HubChatMessageList>();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessagesAsyncFactory = (conversationId, _) => conversationId == "c1"
                ? gateA.Task
                : Task.FromResult(new HubChatMessageList
                {
                    Items = [Msg("b1", "c2", "лента B", DateTimeOffset.UtcNow)],
                }),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        // Первая страница A в полёте — уходим в B.
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => model.Messages.Count == 1 && model.Messages[0].Id == "b1");

        // Устаревший ответ A приходит позже — лента B не меняется.
        gateA.SetResult(new HubChatMessageList
        {
            Items = [Msg("a1", "c1", "старая страница A", DateTimeOffset.UtcNow)],
        });
        await Task.Delay(50);
        Assert.Single(model.Messages);
        Assert.Equal("b1", model.Messages[0].Id);
        Assert.Equal("c2", model.SelectedConversation?.Id);

        // Быстрый возврат в A — новая загрузка снова ждёт ответа и затем лента A.
        var gateA2 = new TaskCompletionSource<HubChatMessageList>();
        api.ChatMessagesAsyncFactory = (conversationId, _) => conversationId == "c1"
            ? gateA2.Task
            : Task.FromResult(new HubChatMessageList());
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        Assert.True(model.IsLoadingMessages);
        gateA2.SetResult(new HubChatMessageList
        {
            Items = [Msg("a2", "c1", "свежая A", DateTimeOffset.UtcNow)],
        });
        await WaitFor(() => model.Messages.Count == 1 && model.Messages[0].Id == "a2");
        Assert.False(model.IsLoadingMessages);
    }

    /// WEB-57: запоздавший ответ правки после переключения чата — обновляет
    /// только A; черновик и контекст ответа B остаются на месте.
    [Fact]
    public async Task LateEditAckKeepsOtherConversationReplyContext()
    {
        var gate = new TaskCompletionSource();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "исходное", DateTimeOffset.UtcNow, own: true)],
            },
            EditMessageGate = () => gate.Task,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        model.BeginEditCommand.Execute(model.Messages[0]);
        model.ComposerText = "правка A";

        var sendTask = ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => !model.IsLoadingMessages && model.Messages.Count > 0);
        model.BeginReplyCommand.Execute(model.Messages[0]);
        model.ComposerText = "ответ B";
        gate.SetResult();
        await sendTask;

        // Правка ушла в A и ответ B не потерян.
        Assert.Single(api.EditedMessages);
        Assert.Equal(("c1", "m1", "правка A"), api.EditedMessages[0]);
        Assert.Equal("ответ B", model.ComposerText);
        Assert.NotNull(model.ReplyingTo);
    }

    /// WEB-13: новая отправка в другой диалог получает свежий id,
    /// id провалившейся попытки утекать в чужой диалог не должен.
    [Fact]
    public async Task SendRetryClientMessageIdScopedToConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatSendException = new HubApiException(HubApiErrorKind.Transport, "network down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "текст первого";

        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);
        api.ChatSendException = null;

        model.SelectedConversation = model.Conversations[1];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "текст второго";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        Assert.Equal(2, api.SentClientMessageIds.Count);
        Assert.NotEqual(api.SentClientMessageIds[0], api.SentClientMessageIds[1]);
    }

    [Fact]
    public void SendDisabledWithoutText()
    {
        var model = new ChatViewModel(new FakeHubApiClient(), new FakeChatRealtime());

        Assert.False(model.SendCommand.CanExecute(null));

        model.ComposerText = "   ";
        Assert.False(model.SendCommand.CanExecute(null));
    }

    // ---- Realtime-события ----

    [Fact]
    public async Task IncomingMessageForSelectedConversationAppendsAndMarksRead()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "старое", DateTimeOffset.UtcNow.AddMinutes(-1))],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        realtime.RaiseEvent(
            "chat.message_received",
            "{\"message\":{\"id\":\"m9\",\"conversation_id\":\"c1\",\"kind\":\"text\"," +
            "\"body\":\"новое\",\"created_at\":\""
            + DateTimeOffset.UtcNow.ToString("o") + "\"}}");

        Assert.Equal(2, model.Messages.Count);
        Assert.Equal("m9", model.Messages[1].Id);
        await WaitFor(() => api.ReadMarkedMessages.Any(r => r.MessageId == "m9"));
        Assert.Equal("новое", model.Conversations[0].Preview);
    }

    [Fact]
    public async Task IncomingMessageForOtherConversationIncrementsUnread()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2", unread: 1)],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        var other = model.Conversations.First(c => c.Id == "c2");

        realtime.RaiseEvent(
            "chat.message_received",
            "{\"id\":\"m9\",\"conversation_id\":\"c2\",\"kind\":\"text\",\"body\":\"туда\"}");

        Assert.Equal(2, other.UnreadCount);
        Assert.Equal("2", other.UnreadBadgeText);
        Assert.Empty(model.Messages);
        Assert.Equal("туда", other.Preview);
    }

    [Fact]
    public async Task MessageUpdatedEditsBody()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "было", DateTimeOffset.UtcNow)],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        realtime.RaiseEvent(
            "chat.message.updated",
            "{\"message\":{\"id\":\"m1\",\"body\":\"стало\"," +
            "\"edited_at\":\"" + DateTimeOffset.UtcNow.ToString("o") + "\"}}");

        Assert.Equal("стало", model.Messages[0].BodyText);
        Assert.Equal("изм.", model.Messages[0].EditedText);
    }

    [Fact]
    public async Task MessageDeletedMarksBubble()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "удалят", DateTimeOffset.UtcNow)],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        realtime.RaiseEvent("chat.message.deleted", "{\"message_id\":\"m1\"}");

        Assert.True(model.Messages[0].IsDeleted);
        Assert.Equal("Сообщение удалено", model.Messages[0].BodyText);
    }

    [Fact]
    public async Task ConnectionStateMapsToStatusPill()
    {
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(new FakeHubApiClient(), realtime);
        await model.LoadAsync();

        realtime.RaiseState(HubChatRealtimeState.Connected);
        Assert.Equal("в сети", model.ConnectionStatusText);

        realtime.RaiseState(HubChatRealtimeState.Reconnecting);
        Assert.Equal("переподключение…", model.ConnectionStatusText);

        realtime.RaiseState(HubChatRealtimeState.Disconnected);
        Assert.Equal("офлайн", model.ConnectionStatusText);
    }

    [Fact]
    public async Task ConnectionPillHiddenWhileConnectedAndDelayedOnFailure()
    {
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(new FakeHubApiClient(), realtime);
        await model.LoadAsync();

        // UI-010/web CHAT_CONNECTION_INDICATOR_DELAY_MS: нормальное
        // соединение не занимает шапку пилюлей.
        realtime.RaiseState(HubChatRealtimeState.Connected);
        await WaitFor(() => model.ConnectionStatusText == "в сети");
        Assert.False(model.IsConnectionPillVisible);

        // Краткий реконнект (<2 с) не должен мигать пилюлей.
        realtime.RaiseState(HubChatRealtimeState.Reconnecting);
        await Task.Delay(150);
        Assert.False(model.IsConnectionPillVisible);
        realtime.RaiseState(HubChatRealtimeState.Connected);
        await WaitFor(() => model.ConnectionStatusText == "в сети");
        await Task.Delay(2100);
        Assert.False(model.IsConnectionPillVisible);

        // Затяжной сбой — пилюля появляется после задержки.
        realtime.RaiseState(HubChatRealtimeState.Reconnecting);
        Assert.False(model.IsConnectionPillVisible);
        await WaitFor(() => model.IsConnectionPillVisible);
        Assert.Equal("переподключение…", model.ConnectionStatusText);

        // Восстановление прячет её без задержки.
        realtime.RaiseState(HubChatRealtimeState.Connected);
        await WaitFor(() => !model.IsConnectionPillVisible);
        Assert.Equal("в сети", model.ConnectionStatusText);
    }

    [Fact]
    public async Task ConversationEventReloadsListAfterDebounce()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        Assert.Single(model.Conversations);

        api.ChatConversations = new HubChatConversationList
        {
            Items = [Conv("c1"), Conv("c2", title: "Новый чат")],
        };
        realtime.RaiseEvent("chat.conversation.updated", "{}");

        await WaitFor(() => model.Conversations.Count == 2, TimeSpan.FromSeconds(5));
        Assert.Contains(model.Conversations, c => c.Id == "c2");
    }

    [Fact]
    public async Task ResetStopsRealtimeAndClearsState()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1", unread: 2)] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();

        model.Reset();
        await WaitFor(() => realtime.StopCalls == 1);

        Assert.Empty(model.Conversations);
        Assert.Empty(model.Messages);
        Assert.Null(model.SelectedConversation);
        Assert.Equal("офлайн", model.ConnectionStatusText);
        Assert.Equal(0, realtime.DisposeCalls); // инжектированный realtime не dispose'им
    }

    // ---- Composer: Enter отправляет ----

    /// <summary>
    /// Регрессия: Enter в composer должен вызывать SendCommand. Обработчик
    /// висит на PreviewKeyDown — при AcceptsReturn=True классовый
    /// TextBoxBase.OnKeyDown помечает bubbling KeyDown handled раньше
    /// instance-обработчиков, поэтому событие поднято именно на preview-стадии.
    /// </summary>
    [Fact]
    public void ComposerEnterRaisesSendCommand()
    {
        RunOnSta(() =>
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            Pump(model.LoadAsync());
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => !model.IsLoadingMessages, TimeSpan.FromSeconds(5));
            model.ComposerText = "enter отправляет";

            var view = new Native.Views.ChatView { DataContext = model };
            var window = new System.Windows.Window
            {
                Content = view,
                ShowInTaskbar = false,
                WindowStartupLocation = System.Windows.WindowStartupLocation.Manual,
                Left = -30000,
                Top = -30000,
            };
            window.Show();
            window.UpdateLayout();
            try
            {
                var composer = (System.Windows.Controls.TextBox)view.FindName("ComposerInput");
                var source = System.Windows.PresentationSource.FromVisual(view);
                composer.RaiseEvent(new System.Windows.Input.KeyEventArgs(
                    System.Windows.Input.Keyboard.PrimaryDevice,
                    source,
                    0,
                    System.Windows.Input.Key.Enter)
                {
                    RoutedEvent = System.Windows.UIElement.PreviewKeyDownEvent,
                });

                PumpUntil(() => api.SentMessages.Count == 1, TimeSpan.FromSeconds(5));
            }
            finally
            {
                window.Close();
            }

            Assert.Equal(("c1", "enter отправляет"), Assert.Single(api.SentMessages));
            Assert.Equal(string.Empty, model.ComposerText);
        });
    }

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
                // Живой диспетчер на уходящем потоке держит message-only HWND
                // (HwndWrapper): посты на мёртвый диспетчер материализуют его
                // заново, а WndProc на выгруженном потоке валит процесс
                // (SubclassWndProc NRE) — диспетчер гасим корректно, но только
                // если он был создан (FromThread не создаёт новый).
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

    // ---- Уведомления о входящих сообщениях ----

    [Fact]
    public async Task IncomingMessageRaisesNotificationRequest()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        var raised = new List<ChatMessageNotification>();
        model.NotificationRequested += (_, notification) => raised.Add(notification);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);

        realtime.RaiseEvent(
            "chat.message_received",
            "{\"id\":\"m9\",\"conversation_id\":\"c2\",\"kind\":\"text\",\"body\":\"привет\"}");

        var notification = Assert.Single(raised);
        Assert.Equal("c2", notification.ConversationId);
        Assert.Equal("m9", notification.MessageId);
        Assert.False(notification.IsSelectedConversation);
        Assert.Equal("Пользователь c2", notification.Title);
        Assert.Equal("привет", notification.Body);
    }

    [Fact]
    public async Task MessageOnSelectedConversationRaisesFlaggedNotification()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        var raised = new List<ChatMessageNotification>();
        model.NotificationRequested += (_, notification) => raised.Add(notification);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        realtime.RaiseEvent(
            "chat.message_received",
            "{\"id\":\"m8\",\"conversation_id\":\"c1\",\"kind\":\"text\",\"body\":\"смотришь?\"}");

        // Флаг — не подавление: окно решает, показывать ли toast по IsActive.
        var notification = Assert.Single(raised);
        Assert.True(notification.IsSelectedConversation);
    }

    [Fact]
    public async Task OwnOrDeletedMessageDoesNotNotify()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        var raised = new List<ChatMessageNotification>();
        model.NotificationRequested += (_, notification) => raised.Add(notification);
        await model.LoadAsync();

        realtime.RaiseEvent(
            "chat.message_received",
            "{\"id\":\"m1\",\"conversation_id\":\"c2\",\"kind\":\"text\",\"body\":\"сам\",\"is_own\":true}");
        realtime.RaiseEvent(
            "chat.message_received",
            "{\"id\":\"m2\",\"conversation_id\":\"c2\",\"kind\":\"text\",\"is_deleted\":true}");

        Assert.Empty(raised);
    }

    // ---- Deep link на конкретный диалог ----

    [Fact]
    public async Task SelectConversationByIdSelectsLoadedConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        await model.SelectConversationByIdAsync("c2");

        Assert.Equal("c2", model.SelectedConversation?.Id);
    }

    [Fact]
    public async Task PendingConversationAppliesWhenArrivesOnReload()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();

        // Диалог появился на сервере позже — следующая перезагрузка списка его подберёт.
        var later = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] };
        api.ChatConversations = later;

        await model.SelectConversationByIdAsync("c2");
        Assert.Null(model.SelectedConversation);

        realtime.RaiseEvent("chat.conversation.updated", "{}");

        await WaitFor(() => model.SelectedConversation?.Id == "c2");
    }

    [Fact]
    public async Task ManualSelectionClearsPendingConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();

        var later = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] };
        api.ChatConversations = later;

        await model.SelectConversationByIdAsync("c2");
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);

        realtime.RaiseEvent("chat.conversation.updated", "{}");
        await Task.Delay(700);

        Assert.Equal("c1", model.SelectedConversation?.Id);
    }

    [Fact]
    public async Task SelectConversationByIdWithAnchorBootstrapsAroundMessage()
    {
        // Web /chat?conversation=<id>&message=<id>: диалог выбирается,
        // лента пересобирается срезом вокруг якоря (UI-029).
        var anchor = Msg("m-anchor", "c2", "якорь", DateTimeOffset.UtcNow.AddMinutes(-5));
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ThreadBootstrapResult = new HubChatThreadBootstrap
            {
                Items =
                [
                    anchor,
                    Msg("m-newer", "c2", "новее", DateTimeOffset.UtcNow),
                ],
                HasOlder = true,
                OlderCursorMessageId = "m-anchor",
                InitialAnchorMessageId = "m-anchor",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        await model.SelectConversationByIdAsync("c2", anchorMessageId: "m-anchor");

        await WaitFor(() => model.SelectedConversation?.Id == "c2");
        await WaitFor(() => api.ThreadBootstrapCalls.Count == 1);
        Assert.Equal(("c2", (string?)"m-anchor", 40), api.ThreadBootstrapCalls[0]);
        await WaitFor(() => model.SelectedMessage?.Id == "m-anchor");
        Assert.True(model.HasOlder);
    }

    /// WEB-95: уведомление при свежем запуске — целевой диалог ещё не в списке,
    /// якорное сообщение далеко от хвоста. Pending-выбор дожидается появления
    /// диалога, лента собирается bootstrap-срезом вокруг якоря, has_newer
    /// остаётся для «Вниз». Черновик текущего диалога не трогаем.
    [Fact]
    public async Task NotificationJumpWaitsForConversationAndBootstrapsAnchor()
    {
        var anchor = Msg("m-old", "c2", "старая новость", DateTimeOffset.UtcNow.AddDays(-2));
        var api = new FakeHubApiClient
        {
            // Холодный старт: c2 ещё не пришёл ни в одной странице списка.
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [Msg("m1", "c1", "привет", DateTimeOffset.UtcNow)] },
            ThreadBootstrapResult = new HubChatThreadBootstrap
            {
                Items = [anchor],
                HasOlder = true,
                OlderCursorMessageId = "m-old",
                HasNewer = true,
                NewerCursorMessageId = "m-old",
                InitialAnchorMessageId = "m-old",
            },
        };
        var realtime2 = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime2);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "черновик c1";

        // Уведомление ведёт в c2 к старому сообщению — диалога пока нет.
        await model.SelectConversationByIdAsync("c2", anchorMessageId: "m-old");
        Assert.Equal("c1", model.SelectedConversation?.Id); // текущий выбор не сброшен

        api.ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] };
        realtime2.RaiseEvent("chat.conversation.updated", "{}");

        await WaitFor(() => model.SelectedConversation?.Id == "c2", TimeSpan.FromSeconds(5));
        await WaitFor(() => api.ThreadBootstrapCalls.Count == 1);
        Assert.Equal(("c2", (string?)"m-old", 40), api.ThreadBootstrapCalls[0]);
        await WaitFor(() => model.SelectedMessage?.Id == "m-old");
        Assert.True(model.HasNewer); // срез отрезан от хвоста — «Вниз» догрузит промежуток
        // Черновик c1 сохранён: возврат восстанавливает текст.
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        Assert.Equal("черновик c1", model.ComposerText);
    }

    /// WEB-95: якорь удалён/недоступен — сервер отвечает 404, показываем
    /// понятный итог, лента не остаётся в неопределённом состоянии.
    [Fact]
    public async Task NotificationJumpToMissingAnchorShowsOutcome()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ThreadBootstrapException = new HubApiException(
                HubApiErrorKind.Http, "Not Found", System.Net.HttpStatusCode.NotFound),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        await model.SelectConversationByIdAsync("c2", anchorMessageId: "m-gone");

        await WaitFor(() => api.ThreadBootstrapCalls.Count == 1);
        await WaitFor(() => model.HasBannerError);
        Assert.False(string.IsNullOrWhiteSpace(model.BannerErrorText));
    }

    // ---- Серверный поиск диалогов ----

    [Fact]
    public async Task ServerSearchQueriesApiAndShowsMatches()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("g1", kind: "group", title: "Бухгалтерия"),
                    Conv("g2", kind: "group", title: "ИТ-отдел"),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        model.SearchText = "бухг";

        await WaitFor(() => api.LastConversationsQuery == "бухг");
        await WaitFor(() => model.Conversations.Count == 1);
        Assert.Equal("g1", model.Conversations[0].Id);
    }

    [Fact]
    public async Task ServerSearchErrorFallsBackToLocalFilter()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("g1", kind: "group", title: "Бухгалтерия"),
                    Conv("g2", kind: "group", title: "ИТ-отдел"),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        api.ChatConversationsException = new HubApiException(HubApiErrorKind.Transport, "down");

        model.SearchText = "ит-";

        await WaitFor(() => api.LastConversationsQuery == "ит-");
        await Task.Delay(500);
        Assert.Equal(["g2"], model.Conversations.Select(c => c.Id).ToArray());
        Assert.False(model.HasBannerError);
    }

    [Fact]
    public async Task SidebarSearchQueriesPeopleAndPickOpensDirect()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatUsers = new HubChatUserList
            {
                Items =
                [
                    new HubChatUser { Id = 7, Username = "e2e_user", FullName = "E2E Пользователь" },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        // Тот же запрос идёт и в getUsers — секция «Люди» веб-выдачи.
        model.SearchText = "e2e";

        await WaitFor(() => api.ChatUsersQueries.Count == 1);
        Assert.Equal(("e2e", 12), api.ChatUsersQueries[0]);
        await WaitFor(() => model.SidebarFoundUsers.Count == 1);
        Assert.True(model.HasSidebarPeopleResults);
        Assert.False(model.IsConversationSearchEmpty);

        // Клик по человеку открывает/создаёт прямой диалог, как onOpenPeer в вебе.
        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.SidebarFoundUsers[0]);
        Assert.Equal([7], api.CreatedDirectConversations);
        Assert.Equal("direct-7", model.SelectedConversation?.Id);
        Assert.Equal(string.Empty, model.SearchText);

        model.SearchText = string.Empty;
        Assert.Empty(model.SidebarFoundUsers);
    }

    [Fact]
    public async Task ClearingSearchRestoresLocalList()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("g1", kind: "group", title: "Бухгалтерия"),
                    Conv("g2", kind: "group", title: "ИТ-отдел"),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;

        model.SearchText = "бухг";
        await WaitFor(() => model.Conversations.Count == 1);

        model.SearchText = string.Empty;

        await WaitFor(() => model.Conversations.Count == 2);
    }

    // ---- Действия с сообщениями: ответ / правка / удаление / реакции ----

    [Fact]
    public async Task SendReplyPassesReplyToMessageId()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "исходное", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        model.BeginReplyCommand.Execute(model.Messages[0]);
        Assert.True(model.HasComposerContext);
        Assert.Equal("Ответ", model.ComposerContextTitle);

        model.ComposerText = "ответ";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        var sent = Assert.Single(api.SentMessageDetails);
        Assert.Equal("c1", sent.ConversationId);
        Assert.Equal("ответ", sent.Body);
        Assert.Equal("m1", sent.ReplyToMessageId);
        Assert.False(model.HasComposerContext);
    }

    [Fact]
    public async Task SendWhileEditingCallsPatchAndUpdatesBubble()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "старый текст", DateTimeOffset.UtcNow, own: true)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        model.BeginEditCommand.Execute(model.Messages[0]);
        Assert.Equal("Изменение сообщения", model.ComposerContextTitle);
        Assert.Equal("Сохранить", model.SendButtonText);
        Assert.Equal("старый текст", model.ComposerText);

        model.ComposerText = "новый текст";
        await ((NativeAsyncCommand)model.SendCommand).ExecuteAsync(null);

        var edit = Assert.Single(api.EditedMessages);
        Assert.Equal(("c1", "m1", "новый текст"), edit);
        Assert.Empty(api.SentMessages);
        Assert.Equal("новый текст", model.Messages[0].BodyText);
        Assert.False(model.HasComposerContext);
        Assert.Equal("Отправить", model.SendButtonText);
    }

    [Fact]
    public async Task DeleteCommandMarksMessageDeleted()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "удаляемое", DateTimeOffset.UtcNow, own: true)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var message = model.Messages[0];
        Assert.True(message.CanDelete);
        // «Удалить» открывает модал подтверждения — API ещё не вызван.
        await ((NativeAsyncCommand)model.DeleteMessageCommand).ExecuteAsync(message);
        Assert.True(model.IsDeleteConfirmOpen);
        Assert.Equal("Удалить сообщение", model.DeleteConfirmTitle);
        Assert.Empty(api.DeletedMessages);

        await ((NativeAsyncCommand)model.ConfirmDeleteCommand).ExecuteAsync(null);

        Assert.False(model.IsDeleteConfirmOpen);
        Assert.Equal(("c1", "m1"), Assert.Single(api.DeletedMessages));
        Assert.True(message.IsDeleted);
        Assert.False(message.CanEdit);
        Assert.False(message.CanDelete);
        // Web-паритет: меню удалённого показывает Ответить/Переслать/Закрепить —
        // tombstone-превью покрывает содержимое, сервер решает операцию.
        Assert.True(message.CanReply);
    }

    [Fact]
    public async Task DeleteCancelLeavesMessageAndClosesConfirm()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "оставить", DateTimeOffset.UtcNow, own: true)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var message = model.Messages[0];
        await ((NativeAsyncCommand)model.DeleteMessageCommand).ExecuteAsync(message);
        Assert.True(model.IsDeleteConfirmOpen);

        model.CancelDeleteCommand.Execute(null);

        Assert.False(model.IsDeleteConfirmOpen);
        Assert.Empty(api.DeletedMessages);
        Assert.False(message.IsDeleted);
    }

    [Fact]
    public async Task DeleteFailureLeavesMessageIntact()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "не удалить", DateTimeOffset.UtcNow, own: true)],
            },
            ChatDeleteException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var message = model.Messages[0];
        await ((NativeAsyncCommand)model.DeleteMessageCommand).ExecuteAsync(message);
        await ((NativeAsyncCommand)model.ConfirmDeleteCommand).ExecuteAsync(null);

        Assert.False(message.IsDeleted);
        Assert.True(model.HasBannerError);
    }

    [Fact]
    public async Task ReactionToggleAppliesReturnedReactions()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "лайкни", DateTimeOffset.UtcNow)],
            },
            ReactionToggleResult = new HubChatReactionToggle
            {
                MessageId = "m1",
                ConversationId = "c1",
                Action = "added",
                Emoji = "👍",
                Reactions = [new HubChatReaction { Emoji = "👍", Count = 2, UserIds = [7, 9] }],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var message = model.Messages[0];
        message.ReactionCommand.Execute("👍");
        await WaitFor(() => api.ToggledReactions.Count == 1);
        await WaitFor(() => message.ReactionsText == "👍 2");

        Assert.Equal(("c1", "m1", "👍"), api.ToggledReactions[0]);
    }

    [Fact]
    public async Task CancelComposerContextRestoresComposer()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "текст", DateTimeOffset.UtcNow, own: true)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        model.BeginEditCommand.Execute(model.Messages[0]);
        Assert.Equal("текст", model.ComposerText);

        model.CancelComposerContextCommand.Execute(null);

        Assert.False(model.HasComposerContext);
        Assert.Equal(string.Empty, model.ComposerText);
        Assert.Equal("Отправить", model.SendButtonText);
    }

    [Fact]
    public async Task RealtimeReactionEventUpdatesBubble()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "сообщение", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        realtime.RaiseEvent("chat.message.reaction", """
            {"message_id":"m1","conversation_id":"c1",
             "reactions":[{"emoji":"❤️","count":3,"user_ids":[1,2,3]}]}
            """);

        await WaitFor(() => model.Messages[0].ReactionsText == "❤️ 3");
    }

    [Fact]
    public async Task ComposerContextClearedOnConversationSwitch()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "текст", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 1);

        model.BeginReplyCommand.Execute(model.Messages[0]);
        Assert.True(model.HasComposerContext);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        Assert.False(model.HasComposerContext);
    }

    // ---- Pin/mute диалога и поиск по сообщениям ----

    [Fact]
    public async Task TogglePinCallsPatchAndResorts()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("c1", lastAt: DateTimeOffset.UtcNow.AddMinutes(-10)),
                    Conv("c2", lastAt: DateTimeOffset.UtcNow),
                ],
            },
            ConversationSettingsResult = new HubChatConversation
            {
                Id = "c1",
                Kind = "direct",
                Title = "Диалог c1",
                IsPinned = true,
                LastMessageAt = DateTimeOffset.UtcNow.AddMinutes(-10),
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        var item = model.Conversations.First(c => c.Id == "c1");
        Assert.False(item.IsPinned);
        item.TogglePinCommand.Execute(null);
        await WaitFor(() => api.UpdatedConversationSettings.Count == 1);

        Assert.Equal(("c1", (bool?)true, (bool?)null, (bool?)null, (DateTimeOffset?)null), api.UpdatedConversationSettings[0]);
        Assert.True(item.IsPinned);
        Assert.Equal("c1", model.Conversations[0].Id);
    }

    /// WEB-101: мьют на срок — PATCH только с muted_until = now + срок,
    /// is_muted не шлётся (бэкенд сам ставит флаг по будущему дедлайну),
    /// как web ConversationNotificationsToggle.
    [Fact]
    public async Task MuteForDurationSendsMutedUntil()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1")],
            },
            ConversationSettingsResult = new HubChatConversation
            {
                Id = "c1",
                Kind = "direct",
                Title = "Диалог c1",
                IsMuted = true,
                MutedUntil = DateTimeOffset.UtcNow.AddHours(8),
                LastMessageAt = DateTimeOffset.UtcNow,
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        var item = model.Conversations[0];
        var before = DateTimeOffset.UtcNow;
        item.MuteForCommand.Execute("8h");
        await WaitFor(() => api.UpdatedConversationSettings.Count == 1);
        var after = DateTimeOffset.UtcNow;

        var call = api.UpdatedConversationSettings[0];
        Assert.Equal("c1", call.ConversationId);
        Assert.Null(call.IsMuted);
        var until = Assert.IsType<DateTimeOffset>(call.MutedUntil);
        Assert.InRange(until, before.AddHours(8), after.AddHours(8).AddSeconds(5));
    }

    /// WEB-101: «Навсегда» — is_muted=true без дедлайна (web hours<=0 ветка).
    [Fact]
    public async Task MuteForeverSendsIsMutedWithoutUntil()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1")],
            },
            ConversationSettingsResult = new HubChatConversation
            {
                Id = "c1",
                Kind = "direct",
                Title = "Диалог c1",
                IsMuted = true,
                LastMessageAt = DateTimeOffset.UtcNow,
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        model.Conversations[0].MuteForCommand.Execute("forever");
        await WaitFor(() => api.UpdatedConversationSettings.Count == 1);

        var call = api.UpdatedConversationSettings[0];
        Assert.Equal((bool?)true, call.IsMuted);
        Assert.Null(call.MutedUntil);
    }

    /// WEB-101: снятие мьюта — is_muted=false (бэкенд чистит muted_until).
    [Fact]
    public async Task UnmuteSendsIsMutedFalse()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    new HubChatConversation
                    {
                        Id = "c1",
                        Kind = "direct",
                        Title = "Диалог c1",
                        IsMuted = true,
                        MutedUntil = DateTimeOffset.UtcNow.AddDays(1),
                        LastMessageAt = DateTimeOffset.UtcNow,
                    },
                ],
            },
            ConversationSettingsResult = new HubChatConversation
            {
                Id = "c1",
                Kind = "direct",
                Title = "Диалог c1",
                IsMuted = false,
                LastMessageAt = DateTimeOffset.UtcNow,
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        var item = model.Conversations[0];
        Assert.True(item.IsEffectivelyMuted);
        item.ToggleMuteCommand.Execute(null);
        await WaitFor(() => api.UpdatedConversationSettings.Count == 1);

        var call = api.UpdatedConversationSettings[0];
        Assert.Equal((bool?)false, call.IsMuted);
        Assert.Null(call.MutedUntil);
        Assert.False(item.IsMuted);
    }

    [Fact]
    public async Task MutedConversationSkipsNotification()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("c1", kind: "direct"),
                    new HubChatConversation
                    {
                        Id = "c2",
                        Kind = "direct",
                        Title = "Тихий",
                        IsMuted = true,
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, realtime);
        var notifications = new List<ChatMessageNotification>();
        model.NotificationRequested += (_, n) => notifications.Add(n);
        await model.LoadAsync();

        realtime.RaiseEvent("chat.message_received",
            "{\"id\":\"m1\",\"conversation_id\":\"c2\",\"kind\":\"text\",\"body\":\"тихо\"}");
        await Task.Delay(100);
        Assert.Empty(notifications);

        realtime.RaiseEvent("chat.message_received",
            "{\"id\":\"m2\",\"conversation_id\":\"c1\",\"kind\":\"text\",\"body\":\"громко\"}");
        await WaitFor(() => notifications.Count == 1);
    }

    [Fact]
    public async Task MutedConversationStillNotifiesOnMention()
    {
        // WEB-43 / web chatSocketNotificationPlan: suppress только когда
        // нет mention текущего пользователя — @me пробивает mute.
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            StoredSession = new NativeSession(
                AccessToken: "t",
                RefreshToken: "r",
                ClientDeviceId: "d",
                AccessTokenExpiresAtUtc: DateTimeOffset.UtcNow.AddHours(1),
                UserId: 7,
                UserName: "me",
                FullName: "Я"),
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    new HubChatConversation
                    {
                        Id = "c2",
                        Kind = "direct",
                        Title = "Тихий",
                        IsMuted = true,
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, realtime);
        var notifications = new List<ChatMessageNotification>();
        model.NotificationRequested += (_, n) => notifications.Add(n);
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();

        realtime.RaiseEvent("chat.message_received",
            "{\"id\":\"m1\",\"conversation_id\":\"c2\",\"kind\":\"text\",\"body\":\"@me смотри\",\"mentioned_user_ids\":[7]}");
        await WaitFor(() => notifications.Count == 1);

        // Чужой mention в том же muted-чате по-прежнему глушится.
        realtime.RaiseEvent("chat.message_received",
            "{\"id\":\"m2\",\"conversation_id\":\"c2\",\"kind\":\"text\",\"body\":\"@other\",\"mentioned_user_ids\":[42]}");
        await Task.Delay(120);
        Assert.Single(notifications);
    }

    [Fact]
    public async Task ReconnectResyncsConversationsAndOpenThread()
    {
        // WEB-44: первый Connected — без ресинка (LoadAsync только что
        // всё загрузил); Reconnecting→Connected — список и лента дочитываются.
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "было", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var messageCalls = 0;
        api.ChatMessagesFactory = _ =>
        {
            messageCalls++;
            return api.ChatMessages;
        };
        var callsAfterLoad = api.ConversationsCallCount;
        realtime.RaiseState(HubChatRealtimeState.Connected); // первый коннект
        await Task.Delay(250);
        Assert.Equal(callsAfterLoad, api.ConversationsCallCount);
        Assert.Equal(0, messageCalls);

        api.ChatMessages = new HubChatMessageList
        {
            Items =
            [
                Msg("m1", "c1", "было", DateTimeOffset.UtcNow),
                Msg("m2", "c1", "пропущенное", DateTimeOffset.UtcNow.AddSeconds(5)),
            ],
        };
        realtime.RaiseState(HubChatRealtimeState.Reconnecting);
        realtime.RaiseState(HubChatRealtimeState.Connected);
        await WaitFor(() => api.ConversationsCallCount > callsAfterLoad);
        await WaitFor(() => model.Messages.Count == 2);
        Assert.True(messageCalls > 0);
        Assert.Equal("пропущенное", model.Messages[^1].BodyText);
    }

    [Fact]
    public async Task MessageSearchQueriesServerAfterDebounce()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            MessageSearchResult = new HubChatMessageSearchResult
            {
                Items = [Msg("m9", "c1", "найдено", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.ToggleMessageSearchCommand.Execute(null);
        Assert.True(model.IsMessageSearchOpen);
        model.MessageSearchText = "привет";

        await WaitFor(() => api.MessageSearchQueries.Count == 1);
        Assert.Equal(("c1", "привет", 20), api.MessageSearchQueries[0]);
        await WaitFor(() => model.SearchResults.Count == 1);
        Assert.Equal("найдено", model.SearchResults[0].BodyText);
    }

    [Fact]
    public async Task JumpToSearchResultLoadsAnchorPage()
    {
        var anchor = Msg("m-anchor", "c1", "якорь", DateTimeOffset.UtcNow.AddMinutes(-5));
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ThreadBootstrapResult = new HubChatThreadBootstrap
            {
                Items =
                [
                    anchor,
                    Msg("m-newer", "c1", "новее", DateTimeOffset.UtcNow),
                ],
                HasOlder = true,
                OlderCursorMessageId = "m-anchor",
                InitialAnchorMessageId = "m-anchor",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        var hit = new ChatMessageViewModel(anchor, isGroupConversation: false);
        await ((NativeAsyncCommand)model.PickSearchResultCommand).ExecuteAsync(hit);

        Assert.Equal(("c1", (string?)"m-anchor", 40), Assert.Single(api.ThreadBootstrapCalls));
        Assert.Equal(2, model.Messages.Count);
        Assert.True(model.HasOlder);
        Assert.Equal("m-anchor", model.SelectedMessage?.Id);
        Assert.False(model.IsMessageSearchOpen);
    }

    [Fact]
    public async Task MessageSearchClosesOnConversationSwitch()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);

        model.ToggleMessageSearchCommand.Execute(null);
        model.MessageSearchText = "текст";
        Assert.True(model.IsMessageSearchOpen);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        Assert.False(model.IsMessageSearchOpen);
        Assert.Equal(string.Empty, model.MessageSearchText);
    }

    [Fact]
    public async Task MessageSearchFiltersWorkWithoutTextQuery()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            MessageSearchResult = new HubChatMessageSearchResult
            {
                Items = [Msg("m-img", "c1", "фото", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.ToggleMessageSearchCommand.Execute(null);
        // Фильтр без текста — веб ищет и по одним фильтрам.
        model.SearchKind = "image";

        await WaitFor(() => api.MessageSearchFilterCalls.Count == 1);
        var call = api.MessageSearchFilterCalls[0];
        Assert.Equal("c1", call.ConversationId);
        Assert.Equal("image", call.Filters?.Kind);
        Assert.Null(call.Filters?.SenderUserId);
        await WaitFor(() => model.SearchResults.Count == 1);
        Assert.Equal("фото", model.SearchResults[0].BodyText);
    }

    [Fact]
    public async Task MessageSearchDateFiltersUseLocalDayBoundaries()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.ToggleMessageSearchCommand.Execute(null);
        var day = new DateTime(2025, 6, 15);
        model.SearchCreatedFrom = day;
        model.SearchCreatedTo = day.AddDays(2);
        model.MessageSearchText = "текст";

        await WaitFor(() => api.MessageSearchFilterCalls.Count >= 1);
        var filters = api.MessageSearchFilterCalls[^1].Filters;
        Assert.NotNull(filters);
        // День переводится в границы локального времени → ISO (web dayBoundary).
        var from = DateTimeOffset.Parse(filters.CreatedFrom!, null, System.Globalization.DateTimeStyles.RoundtripKind);
        var to = DateTimeOffset.Parse(filters.CreatedTo!, null, System.Globalization.DateTimeStyles.RoundtripKind);
        Assert.Equal(new DateTimeOffset(day.Date), from);
        Assert.Equal(new DateTimeOffset(day.Date.AddDays(3).AddMilliseconds(-1)), to);
    }

    [Fact]
    public async Task MessageSearchKindChipTogglesOffAndClears()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.ToggleMessageSearchCommand.Execute(null);
        model.SearchKind = "image";
        Assert.True(model.HasSearchFilters);
        // Повторный клик по чипу снимает фильтр (web onClick toggle).
        model.SearchKind = "image";
        Assert.Null(model.SearchKind);
        Assert.False(model.HasSearchFilters);

        // Закрытие панели сбрасывает все фильтры.
        model.SearchKind = "file";
        model.SearchCreatedFrom = new DateTime(2025, 6, 1);
        model.SearchSenderUserId = 42;
        model.ToggleMessageSearchCommand.Execute(null);
        Assert.Null(model.SearchKind);
        Assert.Null(model.SearchCreatedFrom);
        Assert.Null(model.SearchSenderUserId);
        Assert.False(model.HasSearchFilters);
    }

    [Fact]
    public async Task MessageSearchSenderFilterPassesUserId()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.ToggleMessageSearchCommand.Execute(null);
        model.SearchSenderUserId = 42;
        model.MessageSearchText = "привет";

        await WaitFor(() => api.MessageSearchFilterCalls.Count >= 1);
        var filters = api.MessageSearchFilterCalls[^1].Filters;
        Assert.Equal(42, filters?.SenderUserId);
        // «Все авторы» (0) фильтром не считается.
        model.SearchSenderUserId = 0;
        Assert.False(model.HasSearchFilters || model.SearchSenderUserId is > 0);
    }

    [Fact]
    public async Task MessageSearchLoadMorePagesByBeforeMessageId()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        var now = DateTimeOffset.UtcNow;
        api.MessageSearchResult = new HubChatMessageSearchResult
        {
            Items = [Msg("m2", "c1", "второе", now)],
            HasMore = true,
        };
        model.ToggleMessageSearchCommand.Execute(null);
        model.MessageSearchText = "текст";
        await WaitFor(() => model.SearchResults.Count == 1);
        Assert.True(model.SearchHasMore);

        // Вторая страница: before_message_id = id последнего результата (web).
        api.MessageSearchResult = new HubChatMessageSearchResult
        {
            Items =
            [
                Msg("m2", "c1", "дубль второго", now.AddMinutes(-1)), // сервер не должен присылать — страховка
                Msg("m1", "c1", "первое", now.AddMinutes(-2)),
            ],
            HasMore = false,
        };
        await ((NativeAsyncCommand)model.LoadMoreSearchResultsCommand).ExecuteAsync(null);

        var second = api.MessageSearchFilterCalls[^1];
        Assert.Equal("m2", second.Filters?.BeforeMessageId);
        await WaitFor(() => model.SearchResults.Count == 2);
        Assert.Equal("m1", model.SearchResults[^1].Id); // дубль m2 отфильтрован
        await WaitFor(() => !model.SearchHasMore && !model.IsSearchingMessages);
    }

    [Fact]
    public async Task MessageSearchSenderOptionsLoadedForGroupOnly()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("g1", kind: "group"), Conv("d1")],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationDetailResult = new HubChatConversationDetail
            {
                Id = "g1",
                Kind = "group",
                Members =
                [
                    new HubChatMember { User = new HubChatUser { Id = 3, FullName = "Админ" } },
                    new HubChatMember { User = new HubChatUser { Id = 4, FullName = "Юзер" } },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "g1");
        await WaitFor(() => !model.IsLoadingMessages);

        model.ToggleMessageSearchCommand.Execute(null);
        await WaitFor(() => model.SearchSenderOptions.Count == 3);
        Assert.True(model.IsSearchSenderFilterVisible);
        Assert.Equal(0, model.SearchSenderOptions[0].UserId); // «Все авторы»
        Assert.Equal(3, model.SearchSenderOptions[1].UserId);

        model.ToggleMessageSearchCommand.Execute(null);
        model.SelectedConversation = model.Conversations.First(c => c.Id == "d1");
        await WaitFor(() => !model.IsLoadingMessages);
        model.ToggleMessageSearchCommand.Execute(null);
        Assert.False(model.IsSearchSenderFilterVisible); // direct — пикера нет (web)
    }

    [Fact]
    public async Task ArchivedConversationHiddenUntilArchiveView()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("c1"),
                    new HubChatConversation
                    {
                        Id = "c2",
                        Kind = "direct",
                        Title = "Старый",
                        IsArchived = true,
                    },
                ],
            },
            ConversationSettingsResult = new HubChatConversation
            {
                Id = "c1",
                Kind = "direct",
                Title = "Диалог c1",
                IsArchived = true,
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        Assert.Single(model.Conversations);
        Assert.Equal("c1", model.Conversations[0].Id);

        // Архив c1 через меню — строка пропадает из обычного вида.
        model.Conversations[0].ToggleArchiveCommand.Execute(null);
        await WaitFor(() => api.UpdatedConversationSettings.Count == 1);
        Assert.Equal(("c1", (bool?)null, (bool?)null, (bool?)true, (DateTimeOffset?)null), api.UpdatedConversationSettings[0]);
        Assert.Empty(model.Conversations);

        // Вид «Архив» показывает оба архивных.
        model.ToggleArchivedViewCommand.Execute(null);
        Assert.Equal(2, model.Conversations.Count);
        Assert.Equal("В архиве пусто", model.EmptyTitle);

        // Возврат из архива — диалог снова в обычном списке после выхода из вида.
        var archived = model.Conversations.First(c => c.Id == "c1");
        api.ConversationSettingsResult = new HubChatConversation
        {
            Id = "c1",
            Kind = "direct",
            Title = "Диалог c1",
            IsArchived = false,
        };
        archived.ToggleArchiveCommand.Execute(null);
        await WaitFor(() => api.UpdatedConversationSettings.Count == 2);
        Assert.Equal(("c1", (bool?)null, (bool?)null, (bool?)false, (DateTimeOffset?)null), api.UpdatedConversationSettings[1]);
        Assert.Single(model.Conversations);
        Assert.Equal("c2", model.Conversations[0].Id);
    }

    [Fact]
    public async Task PinnedMessageBarJumpAndToggle()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "первое", DateTimeOffset.UtcNow.AddMinutes(-2))],
            },
            PinnedMessages =
            {
                new HubChatPinnedMessage
                {
                    Id = "m1",
                    SenderName = "Devin",
                    Preview = "первое",
                },
            },
            ThreadBootstrapResult = new HubChatThreadBootstrap
            {
                Items = [Msg("m1", "c1", "первое", DateTimeOffset.UtcNow.AddMinutes(-2))],
                InitialAnchorMessageId = "m1",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await WaitFor(() => model.HasPinnedMessages);

        Assert.Equal("📌 Devin: первое", model.PinnedBarText);
        Assert.True(model.Messages[0].IsPinned);

        // Клик по плашке — bootstrap к якорю.
        await ((NativeAsyncCommand)model.JumpToPinnedCommand).ExecuteAsync(null);
        Assert.Equal(("c1", (string?)"m1", 40), Assert.Single(api.ThreadBootstrapCalls));
        Assert.Equal("m1", model.SelectedMessage?.Id);

        // Открепление через меню — плашка исчезает.
        model.Messages[0].TogglePinCommand.Execute(null);
        await WaitFor(() => api.PinnedCalls.Count == 1);
        Assert.Equal(("c1", "m1", true), api.PinnedCalls[0]);
        await WaitFor(() => !model.HasPinnedMessages);
        Assert.False(model.Messages[0].IsPinned);

        // Повторный закреп — PUT.
        model.Messages[0].TogglePinCommand.Execute(null);
        await WaitFor(() => api.PinnedCalls.Count == 2);
        Assert.Equal(("c1", "m1", false), api.PinnedCalls[1]);
        await WaitFor(() => model.HasPinnedMessages);
    }

    [Fact]
    public async Task PinnedBarCyclesThroughMultiplePins()
    {
        // WEB-20/web PinnedMessageBar: плашка показывает один закреп со счётчиком
        // «· N из M», клик открывает его и переключает на следующий; крестик открепляет.
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m-top", "c1", "новейший", DateTimeOffset.UtcNow),
                    Msg("m-old", "c1", "старший", DateTimeOffset.UtcNow.AddMinutes(-10)),
                ],
            },
            PinnedMessages =
            {
                new HubChatPinnedMessage { Id = "m-top", SenderName = "Devin", Preview = "новейший" },
                new HubChatPinnedMessage { Id = "m-old", SenderName = "Devin", Preview = "старший" },
            },
            ThreadBootstrapResult = new HubChatThreadBootstrap
            {
                Items = [Msg("m-x", "c1", "x", DateTimeOffset.UtcNow)],
                InitialAnchorMessageId = "m-x",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.HasPinnedMessages);

        Assert.Equal("Закреплённое сообщение · 1 из 2", model.PinnedBarTitleText);
        Assert.Contains("новейший", model.PinnedBarPreviewText);

        // Первый клик — к новейшему; плашка переключается на старший.
        await ((NativeAsyncCommand)model.JumpToPinnedCommand).ExecuteAsync(null);
        Assert.Equal(("c1", (string?)"m-top", 40), api.ThreadBootstrapCalls[0]);
        Assert.Equal("Закреплённое сообщение · 2 из 2", model.PinnedBarTitleText);
        Assert.Contains("старший", model.PinnedBarPreviewText);

        // Второй клик — к старшему; круг возвращает на новейший.
        await ((NativeAsyncCommand)model.JumpToPinnedCommand).ExecuteAsync(null);
        Assert.Equal(("c1", (string?)"m-old", 40), api.ThreadBootstrapCalls[1]);
        Assert.Equal("Закреплённое сообщение · 1 из 2", model.PinnedBarTitleText);

        // Крестик плашки — откреп показанного (новейшего после круга).
        await ((NativeAsyncCommand)model.UnpinShownPinnedCommand).ExecuteAsync(null);
        Assert.Equal(("c1", "m-top", true), Assert.Single(api.PinnedCalls));
        await WaitFor(() => model.PinnedBarTitleText == "Закреплённое сообщение");
        Assert.Single(model.PinnedMessages);
    }

    [Fact]
    public async Task AttachDroppedFilesCommandUploadsDroppedPaths()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.png");
        await File.WriteAllBytesAsync(filePath, [137, 80, 78]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
                UploadCompletedMessage = Msg("m-drop", "c1", "файл", DateTimeOffset.UtcNow),
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            // Тот же путь, что у драга на ленту и вставки файла в composer —
            // очередь подтверждения (UI-027), без второго пайплайна.
            await ((NativeAsyncCommand)model.AttachDroppedFilesCommand).ExecuteAsync(
                new[] { filePath });
            Assert.True(model.IsAttachmentConfirmOpen);
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

            Assert.Single(api.UploadSessionRequests);
            Assert.Equal(["upload-1"], api.CompletedSessions);
            Assert.Equal("m-drop", Assert.Single(model.Messages).Id);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    [Fact]
    public async Task FileDropOverlayFollowsViewFlagAndResetsOnSwitch()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.False(model.IsFileDropOverlayOpen);
        model.SetFileDropOverlay(true);
        Assert.True(model.IsFileDropOverlayOpen);
        Assert.Contains(model.SelectedConversation.Title, model.FileDropTargetText);

        // Смена диалога гасит оверлей — view мог потерять DragLeave.
        model.SelectedConversation = model.Conversations[1];
        Assert.False(model.IsFileDropOverlayOpen);
        Assert.Contains(model.SelectedConversation.Title, model.FileDropTargetText);
    }

    [Fact]
    public async Task ReplyQuoteClickSelectsLoadedOriginalAndFlashes()
    {
        var original = Msg("m-orig", "c1", "оригинал", DateTimeOffset.UtcNow.AddMinutes(-3));
        var reply = new HubChatMessage
        {
            Id = "m-reply",
            ConversationId = "c1",
            Kind = "text",
            Body = "ответ",
            CreatedAt = DateTimeOffset.UtcNow,
            Sender = new HubChatUser { Id = 7, Username = "peer", FullName = "Пётр" },
            ReplyPreview = new HubChatReplyPreview
            {
                Id = "m-orig",
                SenderName = "Пётр",
                Body = "оригинал",
                Kind = "text",
            },
        };
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [original, reply] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        var replyItem = model.Messages.Single(m => m.Id == "m-reply");
        Assert.True(replyItem.HasReplyTarget);
        replyItem.OpenReplyTargetCommand.Execute(null);

        var target = model.Messages.Single(m => m.Id == "m-orig");
        Assert.Same(target, model.SelectedMessage);
        Assert.True(target.IsHighlighted);
        // Цель уже в ленте — ни старших страниц, ни bootstrap не нужно.
        Assert.Empty(api.ThreadBootstrapCalls);
        Assert.Null(api.LastBeforeMessageId);

        // Вспышка сама гаснет примерно через секунду.
        await WaitFor(() => !target.IsHighlighted);
    }

    [Fact]
    public async Task ReplyQuoteClickLoadsOlderPageToFindOriginal()
    {
        var original = Msg("m-orig", "c1", "давнее", DateTimeOffset.UtcNow.AddHours(-1));
        var reply = new HubChatMessage
        {
            Id = "m-reply",
            ConversationId = "c1",
            Kind = "text",
            Body = "ответ",
            CreatedAt = DateTimeOffset.UtcNow,
            Sender = new HubChatUser { Id = 7, Username = "peer", FullName = "Пётр" },
            ReplyPreview = new HubChatReplyPreview { Id = "m-orig", SenderName = "Пётр" },
        };
        var olderPageCalls = 0;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [reply],
                HasOlder = true,
                OlderCursorMessageId = "m-reply",
            },
        };
        api.ChatMessagesFactory = before =>
        {
            if (before is null)
            {
                return api.ChatMessages;
            }

            olderPageCalls++;
            return new HubChatMessageList { Items = [original], HasOlder = false };
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        var replyItem = model.Messages.Single(m => m.Id == "m-reply");
        replyItem.OpenReplyTargetCommand.Execute(null);

        // Цель за пределами первой страницы → догрузка «ранее», выбор и вспышка.
        await WaitFor(() => model.SelectedMessage?.Id == "m-orig");
        Assert.Equal(1, olderPageCalls);
        Assert.Equal("m-reply", api.LastBeforeMessageId);
        Assert.True(model.Messages.Single(m => m.Id == "m-orig").IsHighlighted);
        Assert.Empty(api.ThreadBootstrapCalls);
    }

    [Fact]
    public async Task ReplyQuoteClickBoundsOlderLoadsThenBootstraps()
    {
        var original = Msg("m-orig", "c1", "далёкое", DateTimeOffset.UtcNow.AddDays(-3));
        var reply = new HubChatMessage
        {
            Id = "m-reply",
            ConversationId = "c1",
            Kind = "text",
            Body = "ответ",
            CreatedAt = DateTimeOffset.UtcNow,
            Sender = new HubChatUser { Id = 7, Username = "peer", FullName = "Пётр" },
            ReplyPreview = new HubChatReplyPreview { Id = "m-orig", SenderName = "Пётр" },
        };
        var olderPageCalls = 0;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [reply],
                HasOlder = true,
                OlderCursorMessageId = "m-reply",
            },
            ThreadBootstrapResult = new HubChatThreadBootstrap
            {
                Items = [original],
                InitialAnchorMessageId = "m-orig",
            },
        };
        // Старшие страницы цель не содержат и не заканчиваются: лимит — пять.
        api.ChatMessagesFactory = before =>
        {
            if (before is null)
            {
                return api.ChatMessages;
            }

            olderPageCalls++;
            return new HubChatMessageList
            {
                Items = [Msg($"m-x{olderPageCalls}", "c1", "старое", DateTimeOffset.UtcNow.AddMinutes(-10 - olderPageCalls))],
                HasOlder = true,
                OlderCursorMessageId = "m-reply",
            };
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.Messages.Single(m => m.Id == "m-reply").OpenReplyTargetCommand.Execute(null);

        // Лимит подгрузок исчерпан → якорный thread-bootstrap, как у pinned/search.
        await WaitFor(() => api.ThreadBootstrapCalls.Count == 1);
        Assert.Equal(5, olderPageCalls);
        Assert.Equal(("c1", (string?)"m-orig", 40), api.ThreadBootstrapCalls[0]);
        await WaitFor(() => model.SelectedMessage?.Id == "m-orig");
        Assert.True(model.Messages.Single(m => m.Id == "m-orig").IsHighlighted);
    }

    [Fact]
    public async Task ReplyQuoteClickShowsBannerWhenBootstrapDenied()
    {
        // Цитата указывает на недоступный/несуществующий оригинал:
        // bootstrap 403/404 → явный баннер, лента не ломается.
        var reply = new HubChatMessage
        {
            Id = "m-reply",
            ConversationId = "c1",
            Kind = "text",
            Body = "ответ на недоступное",
            CreatedAt = DateTimeOffset.UtcNow,
            Sender = new HubChatUser { Id = 7, Username = "peer", FullName = "Пётр" },
            ReplyPreview = new HubChatReplyPreview { Id = "m-gone", SenderName = "Пётр" },
        };
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [reply] },
            ThreadBootstrapException = new HubApiException(HubApiErrorKind.Http, "404"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.Messages.Single(m => m.Id == "m-reply").OpenReplyTargetCommand.Execute(null);

        await WaitFor(() => api.ThreadBootstrapCalls.Count == 1);
        await WaitFor(() => !string.IsNullOrEmpty(model.BannerErrorText));
        Assert.Single(api.ThreadBootstrapCalls);
    }

    [Fact]
    public async Task ArrowUpEditsLastOwnMessage()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m-own-old", "c1", "старое своё", DateTimeOffset.UtcNow.AddMinutes(-3), own: true),
                    Msg("m-peer", "c1", "чужое", DateTimeOffset.UtcNow.AddMinutes(-2)),
                    Msg("m-own", "c1", "последнее своё", DateTimeOffset.UtcNow.AddMinutes(-1), own: true),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        // tdesktop ↑ в пустом composer: правка ближайшего собственного —
        // чужое сообщение ниже по ленте пропускается.
        model.ComposerText = "черновик";
        model.BeginEditLastOwnMessage();

        Assert.Equal("m-own", model.EditingMessage?.Id);
        Assert.Equal("последнее своё", model.ComposerText);

        // Отмена правки возвращает снапшот черновика (tdesktop draft restore).
        model.CancelComposerContextCommand.Execute(null);
        Assert.Null(model.EditingMessage);
        Assert.Equal("черновик", model.ComposerText);
    }

    [Fact]
    public async Task ArrowUpEditDoesNothingWithoutOwnMessages()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m-peer", "c1", "чужое", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.BeginEditLastOwnMessage();

        Assert.Null(model.EditingMessage);
        Assert.False(model.HasComposerContext);
    }

    [Fact]
    public async Task ComposerWrapTogglesMarkersAroundSelection()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        var capturedStart = -1;
        var capturedLength = -1;
        model.RequestComposerSelection = (start, length) =>
        {
            capturedStart = start;
            capturedLength = length;
        };

        // Ctrl+B на «hello»: обёртка, выделение остаётся на внутреннем тексте.
        model.ComposerText = "hello world";
        model.ToggleComposerWrap("**", 0, 5);
        Assert.Equal("**hello** world", model.ComposerText);
        Assert.Equal((2, 5), (capturedStart, capturedLength));

        // Повтор на том же выделении — маркеры снаружи снимаются.
        model.ToggleComposerWrap("**", 2, 5);
        Assert.Equal("hello world", model.ComposerText);
        Assert.Equal((0, 5), (capturedStart, capturedLength));

        // Выделение включает сами маркеры — тоже снятие (Ctrl+K code).
        model.ComposerText = "a `code` b";
        model.ToggleComposerWrap("`", 2, 6);
        Assert.Equal("a code b", model.ComposerText);
        Assert.Equal((2, 4), (capturedStart, capturedLength));
    }

    [Fact]
    public async Task ComposerWrapEmptyCaretInsertsPair()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        var capturedStart = -1;
        var capturedLength = -1;
        model.RequestComposerSelection = (start, length) =>
        {
            capturedStart = start;
            capturedLength = length;
        };

        model.ToggleComposerWrap("**", 0, 0);

        Assert.Equal("****", model.ComposerText);
        Assert.Equal((2, 0), (capturedStart, capturedLength));
    }

    [Fact]
    public async Task AdjacentConversationNavigationMovesSelection()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                // Список сортируется по LastMessageAt desc → порядок c3,c2,c1.
                Items =
                [
                    Conv("c1", lastAt: now),
                    Conv("c2", lastAt: now.AddMinutes(1)),
                    Conv("c3", lastAt: now.AddMinutes(2)),
                ],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        Assert.Equal(["c3", "c2", "c1"], model.Conversations.Select(c => c.Id));

        model.SelectedConversation = model.Conversations[1];
        // Alt+↓ — к следующему в списке, Alt+↑ — к предыдущему (tdesktop).
        model.SelectAdjacentConversation(1);
        Assert.Equal("c1", model.SelectedConversation?.Id);
        model.SelectAdjacentConversation(-1);
        Assert.Equal("c2", model.SelectedConversation?.Id);
        // За край не выходим: на последнем +1 держит позицию.
        model.SelectAdjacentConversation(1);
        model.SelectAdjacentConversation(1);
        Assert.Equal("c1", model.SelectedConversation?.Id);

        // Без выбора -1 — к последнему, +1 — к первому.
        model.SelectedConversation = null;
        model.SelectAdjacentConversation(-1);
        Assert.Equal("c1", model.SelectedConversation?.Id);
        model.SelectedConversation = null;
        model.SelectAdjacentConversation(1);
        Assert.Equal("c3", model.SelectedConversation?.Id);
    }

    [Fact]
    public async Task MutedWithExpiredUntilStillNotifies()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    new HubChatConversation
                    {
                        Id = "c1",
                        Kind = "direct",
                        Title = "Был тихий",
                        IsMuted = true,
                        MutedUntil = DateTimeOffset.UtcNow.AddMinutes(-5),
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, realtime);
        var notifications = new List<ChatMessageNotification>();
        model.NotificationRequested += (_, n) => notifications.Add(n);
        await model.LoadAsync();

        Assert.False(model.Conversations[0].IsEffectivelyMuted);
        Assert.Equal(string.Empty, model.Conversations[0].MuteBadgeText);

        realtime.RaiseEvent("chat.message_received",
            "{\"id\":\"m1\",\"conversation_id\":\"c1\",\"kind\":\"text\",\"body\":\"снова слышно\"}");
        await WaitFor(() => notifications.Count == 1);
    }

    // ---- Вложения ----

    [Fact]
    public async Task AttachFilesUploadsChunksAndCompletesMessage()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, [1, 2, 3, 4, 5, 6, 7]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
                UploadChunkSize = 4,
                UploadCompletedMessage = Msg("m-up", "c1", "с файлом", DateTimeOffset.UtcNow),
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            Assert.True(model.IsAttachmentConfirmOpen);
            model.AttachmentCaption = "подпись к файлу";
            model.ComposerText = "черновик не расходуется";
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

            // Сессия: body — подпись из модала, черновик composer не тронут.
            var request = Assert.Single(api.UploadSessionRequests);
            Assert.Equal("c1", request.ConversationId);
            Assert.Equal("подпись к файлу", request.Body);
            var fileMeta = Assert.Single(request.Files);
            Assert.Equal(7, fileMeta.Size);
            Assert.Equal(7, fileMeta.OriginalSize);
            Assert.Equal("text/plain", fileMeta.MimeType);

            // Чанки: 7 байт по 4 → два чанка с офсетами 0 и 4.
            Assert.Equal(2, api.UploadedChunks.Count);
            Assert.Equal(0, api.UploadedChunks[0].Offset);
            Assert.Equal(4, api.UploadedChunks[1].Offset);
            Assert.Equal([1, 2, 3, 4], api.UploadedChunks[0].Data);
            Assert.Equal([5, 6, 7], api.UploadedChunks[1].Data);
            Assert.All(api.UploadedChunks, c => Assert.Equal("upload-1", c.SessionId));

            // Complete → сообщение в ленте; черновик и подпись модала —
            // разные поля, composer остаётся нетронутым (UI-027).
            Assert.Equal(["upload-1"], api.CompletedSessions);
            Assert.Equal("m-up", Assert.Single(model.Messages).Id);
            Assert.Equal("черновик не расходуется", model.ComposerText);
            Assert.False(model.IsAttachmentConfirmOpen);
            Assert.False(model.IsUploading);
            Assert.False(model.HasUploadStatus);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    [Fact]
    public async Task SendMediaAsFilesToggleSendsFileMediaKindForMedia()
    {
        // Web sendMediaAsFiles: медиа → media_kind=file (оригинал-документ);
        // без тоггла image/video уходят со своим kind. Тоггл есть только
        // при медиа-очереди и сбрасывается после отправки/очистки.
        var png = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.png");
        var txt = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(png, [137, 80, 78]);
        await File.WriteAllBytesAsync(txt, [65]);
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
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            // Медиа по умолчанию: media_kind=image, тоггл виден.
            await model.AttachFilesAsync([png], CancellationToken.None);
            Assert.True(model.HasPendingMediaItems);
            Assert.False(model.SendMediaAsFiles);
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);
            Assert.Equal("image",
                Assert.Single(api.UploadSessionRequests[^1].Files).MediaKind);
            Assert.False(model.SendMediaAsFiles);

            // Тоггл «Отправить как файл»: и медиа, и немедиа → file.
            await model.AttachFilesAsync([png, txt], CancellationToken.None);
            Assert.True(model.HasPendingMediaItems);
            model.SendMediaAsFiles = true;
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);
            var files = api.UploadSessionRequests[^1].Files;
            Assert.Equal(["file", "file"], files.Select(f => f.MediaKind));
            Assert.False(model.SendMediaAsFiles);

            // Без медиа тоггла нет.
            await model.AttachFilesAsync([txt], CancellationToken.None);
            Assert.False(model.HasPendingMediaItems);
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);
            Assert.Equal("file",
                Assert.Single(api.UploadSessionRequests[^1].Files).MediaKind);
        }
        finally
        {
            File.Delete(png);
            File.Delete(txt);
        }
    }

    [Fact]
    public void AttachmentFileMediaKindRendersAsDocumentNotImage()
    {
        // Web resolveAttachmentKind: явный media_kind выигрывает у mime/расширения —
        // фото «как файл» (media_kind=file) показывается чипом документа,
        // а не превью-плиткой с просмотрщиком.
        var asFile = new ChatAttachmentItemViewModel(new HubChatAttachment
        {
            Id = "a1",
            FileName = "photo.png",
            MimeType = "image/png",
            MediaKind = "file",
        }, null);
        Assert.False(asFile.IsImage);
        Assert.Same(Hub.Desktop.Native.Views.VectorIcons.Document, asFile.IconData);

        var asImage = new ChatAttachmentItemViewModel(new HubChatAttachment
        {
            Id = "a2",
            FileName = "photo.png",
            MimeType = "image/png",
            MediaKind = "image",
        }, null);
        Assert.True(asImage.IsImage);

        // Без явного kind (старые записи) — как раньше по mime.
        var legacy = new ChatAttachmentItemViewModel(new HubChatAttachment
        {
            Id = "a3",
            FileName = "photo.png",
            MimeType = "image/png",
        }, null);
        Assert.True(legacy.IsImage);
    }

    [Fact]
    public async Task MediaAlbumGroupsTilesByWebLayout()
    {
        // Web imageOnlyGallery: 2+ вложения все image/video → альбом-сетка
        // по ROWS_BY_COUNT chatAlbumLayout; порядок сохранён, «+N» >10.
        var images = Enumerable.Range(1, 4)
            .Select(i => new HubChatAttachment
            {
                Id = $"a{i}",
                FileName = $"p{i}.png",
                MimeType = "image/png",
                MediaKind = "image",
            }).ToArray();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    new HubChatMessage
                    {
                        Id = "m-album", ConversationId = "c1", Kind = "text",
                        Body = "подпись альбома",
                        CreatedAt = DateTimeOffset.UtcNow,
                        Attachments = images,
                    },
                    new HubChatMessage
                    {
                        Id = "m-mix", ConversationId = "c1", Kind = "text",
                        CreatedAt = DateTimeOffset.UtcNow.AddMinutes(-1),
                        Attachments =
                        [
                            new HubChatAttachment
                            {
                                Id = "b1", FileName = "p.png",
                                MimeType = "image/png", MediaKind = "image",
                            },
                            new HubChatAttachment
                            {
                                Id = "b2", FileName = "doc.txt",
                                MimeType = "text/plain", MediaKind = "file",
                            },
                        ],
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 2);

        var album = model.Messages.Single(m => m.Id == "m-album");
        Assert.True(album.HasAlbum);
        Assert.False(album.HasNonAlbumAttachmentItems);
        // 4 плитки → раскладка [1,3], порядок вложений сохранён.
        Assert.Equal([1, 3], album.AlbumRows.Select(r => r.Tiles.Count));
        Assert.Equal(
            ["a1", "a2", "a3", "a4"],
            album.AlbumRows.SelectMany(r => r.Tiles).Select(t => t.Item.Id));
        Assert.All(album.AlbumRows.SelectMany(r => r.Tiles), t => Assert.False(t.HasHiddenCount));

        // Смесь image+file — чип-строка, альбома нет.
        var mix = model.Messages.Single(m => m.Id == "m-mix");
        Assert.False(mix.HasAlbum);
        Assert.True(mix.HasNonAlbumAttachmentItems);
    }

    [Fact]
    public async Task AttachFilesChunkFailureRetriesWithSameClientMessageId()
    {
        // WEB-25: отказ чанка → ошибка понятна, модал/очередь/черновик целы;
        // повтор — тот же client_message_id → complete один раз (дедуп бэкенда).
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, [1, 2, 3]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
                UploadChunkSize = 64 * 1024,
                UploadChunkException = new InvalidOperationException("network down"),
                UploadCompletedMessage = Msg("m-ok", "c1", "файл", DateTimeOffset.UtcNow),
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            model.ComposerText = "черновик жив";

            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);
            Assert.NotNull(model.BannerErrorText);
            Assert.True(model.IsAttachmentConfirmOpen);
            Assert.Single(model.PendingAttachments);
            Assert.Equal("черновик жив", model.ComposerText);
            Assert.Empty(api.CompletedSessions);

            api.UploadChunkException = null;
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);
            Assert.Equal(2, api.UploadSessionRequests.Count);
            Assert.Equal(
                api.UploadSessionRequests[0].ClientMessageId,
                api.UploadSessionRequests[1].ClientMessageId);
            Assert.Single(api.CompletedSessions);
            Assert.Single(model.Messages);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    [Fact]
    public async Task AttachFilesCancelDuringUploadAborts()
    {
        // WEB-25: «Отмена» во время живой загрузки прерывает чанки —
        // complete не вызывается, сообщение не приезжает.
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, new byte[1024]);
        try
        {
            var chunkStarted = new TaskCompletionSource();
            var releaseChunk = new TaskCompletionSource();
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
                UploadChunkSize = 512,
                UploadChunkGate = async (_, _, _, ct) =>
                {
                    chunkStarted.TrySetResult();
                    await releaseChunk.Task.WaitAsync(ct);
                },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            var send = ((NativeAsyncCommand)model.ConfirmAttachmentsCommand)
                .ExecuteAsync(null);
            await chunkStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));

            model.CancelAttachmentsCommand.Execute(null);
            Assert.False(model.IsAttachmentConfirmOpen);
            Assert.Empty(model.PendingAttachments);
            releaseChunk.TrySetCanceled();
            await send.WaitAsync(TimeSpan.FromSeconds(10));
            await WaitFor(() => !model.IsUploading);

            Assert.Empty(api.CompletedSessions);
            Assert.Empty(model.Messages);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    [Fact]
    public async Task AttachFilesWithoutSelectionDoesNothing()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await model.AttachFilesAsync([], CancellationToken.None);

        Assert.Empty(api.UploadSessionRequests);
        Assert.Empty(api.CompletedSessions);
        Assert.False(model.IsUploading);
    }

    // ---- UI-027: очередь подтверждения вложений ----

    [Fact]
    public async Task AttachFilesStagesPendingWithoutNetwork()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.png");
        var filePath2 = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, [137, 80, 78]);
        await File.WriteAllBytesAsync(filePath2, [65, 66]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            Assert.True(model.IsAttachmentConfirmOpen);
            // Заголовок — как web getChatUploadDialogTitle: одна картинка
            // «Отправить изображение», смешанный набор — «Отправить файлы».
            Assert.Equal("Отправить изображение", model.PendingAttachmentTitleText);

            // Повторный выбор в том же диалоге дополняет очередь.
            await model.AttachFilesAsync([filePath2], CancellationToken.None);
            Assert.Equal(2, model.PendingAttachments.Count);
            Assert.Equal("Отправить файлы", model.PendingAttachmentTitleText);

            // Главное: сеть не тронута до подтверждения.
            Assert.Empty(api.UploadSessionRequests);
            Assert.Empty(api.UploadedChunks);
            Assert.Empty(api.CompletedSessions);
        }
        finally
        {
            File.Delete(filePath);
            File.Delete(filePath2);
        }
    }

    [Fact]
    public async Task CancelAttachmentsClearsQueueWithoutNetwork()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, [1]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            model.AttachmentCaption = "не отправится";

            model.CancelAttachmentsCommand.Execute(null);

            Assert.False(model.IsAttachmentConfirmOpen);
            Assert.Empty(model.PendingAttachments);
            Assert.Null(model.AttachmentCaption);
            Assert.Empty(api.UploadSessionRequests);
            Assert.Empty(api.CompletedSessions);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    [Fact]
    public async Task RemovePendingAttachmentClosesModalOnLastItem()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, [1]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            Assert.Single(model.PendingAttachments);

            model.RemovePendingAttachmentCommand.Execute(model.PendingAttachments[0]);

            Assert.False(model.IsAttachmentConfirmOpen);
            Assert.Empty(api.UploadSessionRequests);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    [Fact]
    public async Task PendingAttachmentsClearOnConversationSwitch()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, [1]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
                ChatMessages = new HubChatMessageList { Items = [] },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            Assert.True(model.IsAttachmentConfirmOpen);

            // Переключаемся на объект, гарантированно отличный от выбранного —
            // порядок списка не предполагает, кто из c1/c2 окажется первым.
            var other = model.Conversations.First(c => !ReferenceEquals(c, model.SelectedConversation));
            model.SelectedConversation = other;
            await WaitFor(() => !model.IsLoadingMessages);

            Assert.False(model.IsAttachmentConfirmOpen);
            Assert.Empty(model.PendingAttachments);
            Assert.Empty(api.UploadSessionRequests);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    // ---- UI-028: запись/прослушивание/отправка голосовых ----

    [Fact]
    public async Task MicFabShowsOnlyOnEmptyComposerAndRecordNeedsExplicitCommand()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        // Без диалога микрофона нет — записывать некуда.
        Assert.False(model.ShowMicFab);
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.True(model.ShowMicFab);
        Assert.False(model.ShowSendFab);
        Assert.False(model.IsVoiceRecording);

        // Текст в поле — классический ➤, микрофон прячется.
        model.ComposerText = "текст";
        Assert.True(model.ShowSendFab);
        Assert.False(model.ShowMicFab);
    }

    [Fact]
    public async Task VoiceRecordStopCreatesDraftAndPreviewToggle()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var recorder = new FakeNativeVoiceRecorder();
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            VoiceRecorderFactory = () => recorder,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.StartVoiceRecordingCommand).ExecuteAsync(null);
        Assert.True(recorder.Started);
        Assert.True(model.IsVoiceRecording);
        Assert.True(model.VoiceBarVisible);
        Assert.False(model.ShowMicFab);
        Assert.False(model.ShowSendFab);
        Assert.Empty(api.UploadSessionRequests);

        await ((NativeAsyncCommand)model.StopVoiceRecordingCommand).ExecuteAsync(null);
        Assert.True(recorder.Stopped);
        Assert.True(recorder.Disposed);
        Assert.False(model.IsVoiceRecording);
        Assert.True(model.HasVoiceDraft);
        Assert.Equal("Голосовое 0:07", model.VoiceElapsedText);
        Assert.Equal(recorder.LastRecordingPath, model.VoicePreviewSource);
        Assert.True(File.Exists(recorder.LastRecordingPath));
        // Черновик ещё не ушёл — сети не было.
        Assert.Empty(api.UploadSessionRequests);

        // Прослушивание — флагом для view: play/pause и возврат по окончании.
        model.ToggleVoicePreviewCommand.Execute(null);
        Assert.True(model.IsVoicePreviewPlaying);
        model.NotifyVoicePreviewEnded();
        Assert.False(model.IsVoicePreviewPlaying);
    }

    [Fact]
    public async Task VoiceCancelDuringRecordingAbortsWithoutNetwork()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var recorder = new FakeNativeVoiceRecorder();
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            VoiceRecorderFactory = () => recorder,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.StartVoiceRecordingCommand).ExecuteAsync(null);
        Assert.True(model.IsVoiceRecording);

        model.CancelVoiceRecordingCommand.Execute(null);
        Assert.True(recorder.Aborted);
        Assert.True(recorder.Disposed);
        Assert.False(model.IsVoiceRecording);
        Assert.False(model.VoiceBarVisible);
        Assert.True(model.ShowMicFab);
        Assert.Empty(api.UploadSessionRequests);
        Assert.Empty(api.CompletedSessions);
    }

    [Fact]
    public async Task VoiceCancelDraftDeletesTempFileWithoutNetwork()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var recorder = new FakeNativeVoiceRecorder();
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            VoiceRecorderFactory = () => recorder,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.StartVoiceRecordingCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model.StopVoiceRecordingCommand).ExecuteAsync(null);
        var draftPath = recorder.LastRecordingPath!;
        Assert.True(File.Exists(draftPath));

        model.CancelVoiceRecordingCommand.Execute(null);
        Assert.False(model.HasVoiceDraft);
        Assert.False(model.VoiceBarVisible);
        Assert.False(File.Exists(draftPath));
        Assert.Empty(api.UploadSessionRequests);
        Assert.Empty(api.CompletedSessions);
    }

    [Fact]
    public async Task VoiceSendUploadsAudioWithDurationThroughUploadSession()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            UploadChunkSize = 4,
            UploadCompletedMessage = Msg("m-voice", "c1", "голосовое", DateTimeOffset.UtcNow),
        };
        var recorder = new FakeNativeVoiceRecorder();
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            VoiceRecorderFactory = () => recorder,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.StartVoiceRecordingCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model.StopVoiceRecordingCommand).ExecuteAsync(null);
        var draftPath = recorder.LastRecordingPath!;
        await ((NativeAsyncCommand)model.SendVoiceMessageCommand).ExecuteAsync(null);

        // Web-контракт: тот же upload-session, файл media_kind=audio с
        // duration_seconds и mime рекордера (UI-028).
        var request = Assert.Single(api.UploadSessionRequests);
        Assert.Equal("c1", request.ConversationId);
        var fileMeta = Assert.Single(request.Files);
        Assert.Equal("audio", fileMeta.MediaKind);
        Assert.Equal("audio/mp4", fileMeta.MimeType);
        Assert.Equal(7, fileMeta.DurationSeconds);
        Assert.EndsWith(".m4a", fileMeta.FileName);
        Assert.Equal(5, fileMeta.Size);
        Assert.Equal(5, fileMeta.OriginalSize);

        // 5 байт по 4 → два чанка, офсеты 0 и 4.
        Assert.Equal(2, api.UploadedChunks.Count);
        Assert.Equal(0, api.UploadedChunks[0].Offset);
        Assert.Equal(4, api.UploadedChunks[1].Offset);
        Assert.Equal([9, 8, 7, 6], api.UploadedChunks[0].Data);
        Assert.Equal([5], api.UploadedChunks[1].Data);
        Assert.Equal(["upload-1"], api.CompletedSessions);

        // Сообщение в ленте, черновик и temp-файл расходованы, FAB вернулся.
        Assert.Equal("m-voice", Assert.Single(model.Messages).Id);
        Assert.False(model.HasVoiceDraft);
        Assert.False(model.VoiceBarVisible);
        Assert.False(File.Exists(draftPath));
        Assert.False(model.IsUploading);
        Assert.True(model.ShowMicFab);
    }

    [Fact]
    public async Task VoiceRecordingAbortsOnConversationSwitch()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var recorder = new FakeNativeVoiceRecorder();
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            VoiceRecorderFactory = () => recorder,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.StartVoiceRecordingCommand).ExecuteAsync(null);
        Assert.True(model.IsVoiceRecording);

        var other = model.Conversations.First(c => !ReferenceEquals(c, model.SelectedConversation));
        model.SelectedConversation = other;
        await WaitFor(() => !model.IsLoadingMessages);

        // Запись оборвана без сети: черновик не может уйти в чужой диалог.
        Assert.True(recorder.Aborted);
        Assert.False(model.IsVoiceRecording);
        Assert.False(model.VoiceBarVisible);
        Assert.Empty(api.UploadSessionRequests);
    }

    [Fact]
    public async Task VoiceDraftAbortsOnConversationSwitchAndDeletesFile()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var recorder = new FakeNativeVoiceRecorder();
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            VoiceRecorderFactory = () => recorder,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.StartVoiceRecordingCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model.StopVoiceRecordingCommand).ExecuteAsync(null);
        var draftPath = recorder.LastRecordingPath!;

        var other = model.Conversations.First(c => !ReferenceEquals(c, model.SelectedConversation));
        model.SelectedConversation = other;
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.False(model.HasVoiceDraft);
        Assert.False(File.Exists(draftPath));
        Assert.Empty(api.UploadSessionRequests);
    }

    [Theory]
    [InlineData(NativeVoiceStartError.NoDevice, "Микрофон не найден")]
    [InlineData(NativeVoiceStartError.PermissionDenied, "Нет доступа к микрофону")]
    [InlineData(NativeVoiceStartError.Unavailable, "недоступна")]
    public async Task VoiceStartFailureShowsActionableBanner(
        NativeVoiceStartError kind, string bannerPart)
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var recorder = new FakeNativeVoiceRecorder
        {
            StartException = new NativeVoiceStartException(kind, new InvalidOperationException("hr")),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            VoiceRecorderFactory = () => recorder,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.StartVoiceRecordingCommand).ExecuteAsync(null);

        Assert.False(recorder.Started);
        Assert.True(recorder.Disposed);
        Assert.False(model.IsVoiceRecording);
        Assert.False(model.VoiceBarVisible);
        Assert.Contains(bannerPart, model.BannerErrorText);
        Assert.True(model.ShowMicFab);
        Assert.Empty(api.UploadSessionRequests);
    }

    [Fact]
    public async Task VoiceSendFailureKeepsDraftForRetry()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            UploadException = new InvalidOperationException("сеть упала"),
        };
        var recorder = new FakeNativeVoiceRecorder();
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            VoiceRecorderFactory = () => recorder,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.StartVoiceRecordingCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model.StopVoiceRecordingCommand).ExecuteAsync(null);
        var draftPath = recorder.LastRecordingPath!;
        await ((NativeAsyncCommand)model.SendVoiceMessageCommand).ExecuteAsync(null);

        // Ошибка загрузки — черновик и файл живут, можно повторить или удалить.
        Assert.True(model.HasVoiceDraft);
        Assert.True(File.Exists(draftPath));
        Assert.NotNull(model.BannerErrorText);
        Assert.False(model.IsUploading);

        model.CancelVoiceRecordingCommand.Execute(null);
        Assert.False(File.Exists(draftPath));
    }

    [Fact]
    public async Task ComposerTargetsEnableOnFirstConversationSelection()
    {
        // UI-014: из состояния «диалог не выбран» скрепка, эмодзи и
        // «Поделиться задачей» обязаны включаться. Раньше уведомления не
        // доходили: IsEnabled скрепки не переопрашивал CanAttach, а
        // CanExecute эмодзи/задачи не пересчитывался.
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        Assert.False(model.CanAttach);
        Assert.False(model.AttachCommand.CanExecute(null));
        Assert.False(model.ToggleStickerPanelCommand.CanExecute(null));
        Assert.False(model.OpenTaskShareCommand.CanExecute(null));

        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.True(model.CanAttach);
        Assert.True(model.AttachCommand.CanExecute(null));
        Assert.True(model.ToggleStickerPanelCommand.CanExecute(null));
        Assert.True(model.OpenTaskShareCommand.CanExecute(null));
    }

    [Fact]
    public async Task AttachFilesMissingFileShowsBanner()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await model.AttachFilesAsync(
            [Path.Combine(Path.GetTempPath(), $"hub-test-missing-{Guid.NewGuid():N}.bin")],
            CancellationToken.None);

        Assert.Empty(api.UploadSessionRequests);
        Assert.True(model.HasBannerError);
    }

    [Fact]
    public async Task AttachFilesChunkFailureDoesNotComplete()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.bin");
        await File.WriteAllBytesAsync(filePath, [9, 8, 7]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
                UploadChunkException = new InvalidOperationException("chunk lost"),
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

            Assert.Single(api.UploadSessionRequests);
            Assert.Empty(api.CompletedSessions);
            Assert.True(model.HasBannerError);
            Assert.False(model.IsUploading);
            Assert.False(model.HasUploadStatus);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    [Fact]
    public async Task AttachFilesCarriesReplyContext()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, [1]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList
                {
                    Items = [Msg("m1", "c1", "оригинал", DateTimeOffset.UtcNow)],
                },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => model.Messages.Count == 1);

            model.BeginReplyCommand.Execute(model.Messages[0]);
            await model.AttachFilesAsync([filePath], CancellationToken.None);
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

            Assert.Equal("m1", Assert.Single(api.UploadSessionRequests).ReplyId);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    [Fact]
    public async Task MessageAttachmentsRenderChipsAndOpenHandler()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    new HubChatMessage
                    {
                        Id = "m1",
                        ConversationId = "c1",
                        Kind = "text",
                        CreatedAt = DateTimeOffset.UtcNow,
                        Attachments =
                        [
                            new HubChatAttachment
                            {
                                Id = "a1",
                                FileName = "отчёт.pdf",
                                MimeType = "application/pdf",
                                FileSize = 1536,
                            },
                            new HubChatAttachment
                            {
                                Id = "a2",
                                FileName = "фото.png",
                                MimeType = "image/png",
                                MediaKind = "image",
                                FileSize = 2 * 1024 * 1024,
                            },
                        ],
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var bubble = model.Messages[0];
        Assert.True(bubble.HasAttachmentItems);
        Assert.Equal(2, bubble.AttachmentItems.Count);
        Assert.Equal("отчёт.pdf", bubble.AttachmentItems[0].FileName);
        Assert.Equal($"{1536 / 1024.0:0.#} КБ", bubble.AttachmentItems[0].SizeText);
        Assert.Equal("🖼", bubble.AttachmentItems[1].Icon);
        Assert.Same(Hub.Desktop.Native.Views.VectorIcons.Photo, bubble.AttachmentItems[1].IconData);
        Assert.Equal($"{2.0:0.#} МБ", bubble.AttachmentItems[1].SizeText);

        // Открытие идёт через AttachmentSaver — в тестах без Process.Start.
        (HubChatAttachment Attachment, string? MessageId)? saved = null;
        model.AttachmentSaver = (attachment, messageId) =>
        {
            saved = (attachment, messageId);
            return Task.CompletedTask;
        };
        bubble.AttachmentItems[0].OpenCommand.Execute(null);
        await WaitFor(() => saved is not null);
        Assert.Equal("a1", saved!.Value.Attachment.Id);
        Assert.Equal("m1", saved.Value.MessageId);
    }

    // ---- Realtime: read-галочки, удаление диалога, room-подписка ----

    [Fact]
    public async Task MessageReadEventShowsDoubleCheckmark()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "моё", DateTimeOffset.UtcNow, own: true)],
            },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        Assert.Equal("✓", model.Messages[0].StatusText);

        realtime.RaiseEvent("chat.message.read",
            "{\"message_id\":\"m1\",\"conversation_id\":\"c1\",\"read_by_count\":1,\"delivery_status\":\"read\",\"reader_user_id\":9}");
        await WaitFor(() => model.Messages[0].StatusText == "✓✓");
    }

    [Fact]
    public async Task ConversationRemovedEventDropsDialogAndClearsSelection()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);

        realtime.RaiseEvent("chat.conversation.removed", "{\"conversation_id\":\"c1\"}");
        await WaitFor(() => model.Conversations.Count == 1);

        Assert.Equal("c2", Assert.Single(model.Conversations).Id);
        Assert.Null(model.SelectedConversation);
    }

    [Fact]
    public async Task SelectingConversationSubscribesRoom()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        await WaitFor(() => realtime.StartCalls > 0);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => realtime.WatchedConversationId == "c1");
        Assert.Equal("c1", realtime.WatchedConversationId);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => realtime.WatchedConversationId == "c2");
        Assert.Equal("c2", realtime.WatchedConversationId);
    }

    // ---- Realtime: индикатор «печатает…» ----

    [Fact]
    public async Task TypingStartedShowsIndicatorAndStoppedHides()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        Assert.Null(model.TypingText);

        // conversation_id приезжает на уровне конверта — в payload его нет.
        realtime.RaiseEvent(
            "chat.typing.started",
            "{\"user_id\":9,\"sender_name\":\"Пётр\",\"is_typing\":true,\"expires_in_ms\":5000}",
            conversationId: "c1");
        Assert.Equal("Пётр печатает…", model.TypingText);
        Assert.True(model.HasTypingText);

        realtime.RaiseEvent(
            "chat.typing.stopped",
            "{\"user_id\":9,\"sender_name\":\"Пётр\",\"is_typing\":false,\"expires_in_ms\":0}",
            conversationId: "c1");
        Assert.Null(model.TypingText);
        Assert.False(model.HasTypingText);
    }

    [Fact]
    public async Task TypingStartedForOtherConversationIsIgnored()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);

        realtime.RaiseEvent(
            "chat.typing.started",
            "{\"user_id\":9,\"sender_name\":\"Пётр\",\"is_typing\":true,\"expires_in_ms\":5000}",
            conversationId: "c2");

        Assert.Null(model.TypingText);
        Assert.False(model.HasTypingText);
    }

    [Fact]
    public async Task TypingStartedExpiresAfterTimeout()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        realtime.RaiseEvent(
            "chat.typing.started",
            "{\"user_id\":9,\"sender_name\":\"Пётр\",\"is_typing\":true,\"expires_in_ms\":80}",
            conversationId: "c1");
        Assert.Equal("Пётр печатает…", model.TypingText);

        await WaitFor(() => model.TypingText is null);
        Assert.False(model.HasTypingText);
    }

    [Fact]
    public async Task ComposerTextSendsTypingStartedThrottledAndStoppedOnClear()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.ComposerText = "т";
        Assert.Contains(("c1", true), realtime.TypingCalls);
        Assert.True(realtime.LastTypingState);

        // Троттлинг: правки в пределах 3 секунд новый started не шлют.
        var sentCount = realtime.TypingCalls.Count;
        model.ComposerText = "текст";
        Assert.Equal(sentCount, realtime.TypingCalls.Count);

        model.ComposerText = string.Empty;
        Assert.Contains(("c1", false), realtime.TypingCalls);
        Assert.False(realtime.LastTypingState);
    }

    [Fact]
    public async Task ConversationSwitchSendsTypingStoppedToPrevious()
    {
        var realtime = new FakeChatRealtime();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);

        model.ComposerText = "черновик";
        Assert.Contains(("c1", true), realtime.TypingCalls);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        Assert.Contains(("c1", false), realtime.TypingCalls);
        Assert.False(realtime.LastTypingState);
    }

    [Fact]
    public async Task AttachFilesUploadMismatchedSessionFilesAborts()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.bin");
        await File.WriteAllBytesAsync(filePath, [1, 2, 3]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
                // Сервер вернул меньше file_id, чем заявлено — сломанный ответ.
                UploadSession = new HubChatUploadSession
                {
                    SessionId = "broken-1",
                    ChunkSizeBytes = 4,
                    Files = [],
                },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

            Assert.Empty(api.UploadedChunks);
            Assert.Empty(api.CompletedSessions);
            Assert.True(model.HasBannerError);
            Assert.False(model.IsUploading);
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    [Fact]
    public async Task AttachFilesPassesClientMessageId()
    {
        var filePath = Path.Combine(Path.GetTempPath(), $"hub-test-{Guid.NewGuid():N}.txt");
        await File.WriteAllBytesAsync(filePath, [1]);
        try
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = [] },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => !model.IsLoadingMessages);

            await model.AttachFilesAsync([filePath], CancellationToken.None);
            await ((NativeAsyncCommand)model.ConfirmAttachmentsCommand).ExecuteAsync(null);

            Assert.False(string.IsNullOrEmpty(Assert.Single(api.UploadSessionRequests).ClientMessageId));
        }
        finally
        {
            File.Delete(filePath);
        }
    }

    // ---- Опросы: голос / закрытие ----

    [Fact]
    public async Task PollVoteCallsApiAndAppliesAggregatedPoll()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [PollMsg("m1", "c1")],
            },
            PollResult = new HubChatPollVoteResult
            {
                MessageId = "m1",
                Action = "voted",
                Poll = new HubChatPoll
                {
                    Question = "Куда идём?",
                    Options =
                    [
                        new HubChatPollOption { Text = "Кино", Votes = 1 },
                        new HubChatPollOption { Text = "Кафе", Votes = 2 },
                    ],
                    TotalVoters = 3,
                    MyOptionIndex = 1,
                },
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var bubble = model.Messages[0];
        // JSON-тело опроса текстом не показываем — вопрос из poll-payload.
        Assert.True(bubble.HasPoll);
        Assert.Equal("Куда идём?", bubble.BodyText);
        Assert.Equal(2, bubble.PollOptions.Count);
        Assert.False(bubble.PollOptions[1].IsMine);

        bubble.PollOptions[1].VoteCommand.Execute(null);

        await WaitFor(() => api.PollVoteCalls.Count == 1);
        Assert.Equal(("c1", "m1", 1), api.PollVoteCalls[0]);
        await WaitFor(() => bubble.PollOptions[1].IsMine);
        Assert.Equal("Кафе", bubble.PollOptions[1].Text);
        Assert.Equal(2, bubble.PollOptions[1].Votes);
        Assert.Contains("3", bubble.PollSummaryText);
    }

    [Fact]
    public async Task ClosePollMarksClosedAndHidesCloseAction()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [PollMsg("m1", "c1", own: true)],
            },
            PollResult = new HubChatPollVoteResult
            {
                MessageId = "m1",
                Action = "closed",
                Poll = new HubChatPoll
                {
                    Question = "Куда идём?",
                    Options =
                    [
                        new HubChatPollOption { Text = "Кино", Votes = 1 },
                        new HubChatPollOption { Text = "Кафе", Votes = 2 },
                    ],
                    TotalVoters = 3,
                    Closed = true,
                },
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var bubble = model.Messages[0];
        Assert.True(bubble.CanClosePoll);

        // Web: «Остановить опрос» спрашивает «Остановить опрос?» — без API до подтверждения.
        bubble.ClosePollCommand.Execute(null);
        Assert.True(model.IsPollCloseConfirmOpen);
        Assert.Empty(api.PollCloseCalls);

        // Отмена закрывает модал без запроса.
        model.CancelPollCloseCommand.Execute(null);
        Assert.False(model.IsPollCloseConfirmOpen);
        Assert.Empty(api.PollCloseCalls);

        bubble.ClosePollCommand.Execute(null);
        await ((NativeAsyncCommand)model.ConfirmPollCloseCommand).ExecuteAsync(null);

        await WaitFor(() => api.PollCloseCalls.Count == 1);
        Assert.Equal(("c1", "m1"), api.PollCloseCalls[0]);
        await WaitFor(() => bubble.IsPollClosed);
        Assert.False(model.IsPollCloseConfirmOpen);
        Assert.False(bubble.CanClosePoll);
        Assert.True(bubble.PollOptions.All(option => option.IsClosed));
    }

    [Fact]
    public async Task CancelPollVoteRepostsMyOptionIndex()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                // Web: «Отменить голос» — тот же poll-vote с моим индексом (toggle на backend).
                Items = [PollMsg("m1", "c1") with
                {
                    Poll = new HubChatPoll
                    {
                        Question = "Куда идём?",
                        Options =
                        [
                            new HubChatPollOption { Text = "Кино", Votes = 1 },
                            new HubChatPollOption { Text = "Кафе", Votes = 2 },
                        ],
                        TotalVoters = 3,
                        MyOptionIndex = 1,
                    },
                }],
            },
            PollResult = new HubChatPollVoteResult
            {
                MessageId = "m1",
                Action = "unvoted",
                Poll = new HubChatPoll
                {
                    Question = "Куда идём?",
                    Options =
                    [
                        new HubChatPollOption { Text = "Кино", Votes = 1 },
                        new HubChatPollOption { Text = "Кафе", Votes = 1 },
                    ],
                    TotalVoters = 2,
                },
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var bubble = model.Messages[0];
        Assert.True(bubble.CanCancelPollVote);
        Assert.Equal(1, bubble.PollMyOptionIndex);

        bubble.CancelPollVoteCommand.Execute(null);

        await WaitFor(() => api.PollVoteCalls.Count == 1);
        Assert.Equal(("c1", "m1", 1), api.PollVoteCalls[0]);
        await WaitFor(() => !bubble.CanCancelPollVote);
        Assert.Null(bubble.PollMyOptionIndex);
    }

    // ---- Создание опроса из меню «+» (web ChatPollCreateDialog, kind="poll") ----

    [Fact]
    public async Task PollCreateDialogOpensWithWebDefaultsAndValidatesInput()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];

        model.OpenPollCreateCommand.Execute(null);

        // Web reset(): пустой вопрос, два пустых варианта, анонимность включена.
        Assert.True(model.IsPollCreateOpen);
        Assert.Equal(string.Empty, model.PollQuestion);
        Assert.Equal(2, model.PollOptions.Count);
        Assert.True(model.PollAnonymous);
        Assert.False(model.CanSendPoll);
        Assert.False(((NativeAsyncCommand)model.ConfirmPollCreateCommand).CanExecute(null));

        model.PollQuestion = "Куда идём?";
        Assert.False(model.CanSendPoll);

        model.PollOptions[0].Text = "Кино";
        Assert.False(model.CanSendPoll);

        model.PollOptions[1].Text = "Кафе";
        Assert.True(model.CanSendPoll);
        Assert.True(((NativeAsyncCommand)model.ConfirmPollCreateCommand).CanExecute(null));
    }

    [Fact]
    public async Task PollCreateOptionListRespectsMinMaxBounds()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        model.OpenPollCreateCommand.Execute(null);

        // Web: крестик удаления виден только при options.length > min.
        Assert.All(model.PollOptions, option => Assert.False(option.CanRemove));

        model.AddPollOptionCommand.Execute(null);
        Assert.Equal(3, model.PollOptions.Count);
        Assert.All(model.PollOptions, option => Assert.True(option.CanRemove));
        Assert.Equal("Вариант 3", model.PollOptions[2].AutomationName);

        // Веб-максимум: «Вариант» перестаёт добавлять.
        while (model.PollOptions.Count < ChatViewModel.PollMaxOptions)
        {
            model.AddPollOptionCommand.Execute(null);
        }

        Assert.Equal(ChatViewModel.PollMaxOptions, model.PollOptions.Count);
        Assert.False(model.CanAddPollOption);
        model.AddPollOptionCommand.Execute(null);
        Assert.Equal(ChatViewModel.PollMaxOptions, model.PollOptions.Count);

        // До минимума — дальше удалять нельзя.
        while (model.PollOptions.Count > ChatViewModel.PollMinOptions)
        {
            model.RemovePollOptionCommand.Execute(model.PollOptions[0]);
        }

        Assert.Equal(ChatViewModel.PollMinOptions, model.PollOptions.Count);
        Assert.All(model.PollOptions, option => Assert.False(option.CanRemove));
        model.RemovePollOptionCommand.Execute(model.PollOptions[0]);
        Assert.Equal(ChatViewModel.PollMinOptions, model.PollOptions.Count);
    }

    [Fact]
    public async Task PollCreateSendPostsCanonicalJsonWithKindPoll()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            // Бэкенд возвращает сообщение с poll-payload — как живой POST /messages.
            SendMessageFactory = () => PollMsg("m-poll", "c1", own: true),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];

        model.OpenPollCreateCommand.Execute(null);
        model.PollQuestion = "  Куда идём? ";
        model.PollOptions[0].Text = " Кино ";
        model.PollOptions[1].Text = "Кафе";
        model.AddPollOptionCommand.Execute(null);
        model.PollOptions[2].Text = "   ";
        model.PollAnonymous = false;

        await ((NativeAsyncCommand)model.ConfirmPollCreateCommand).ExecuteAsync(null);
        await WaitFor(() => api.SentMessageKinds.Count == 1);

        // Structured send как у web: kind="poll", тело — canonical JSON
        // {question, options, anonymous}, client_message_id сгенерирован.
        Assert.Equal("poll", api.SentMessageKinds[0]);
        Assert.Single(api.SentMessages);
        var sent = api.SentMessages[0];
        Assert.Equal("c1", sent.ConversationId);
        Assert.False(string.IsNullOrEmpty(api.SentClientMessageIds[0]));

        using var doc = JsonDocument.Parse(sent.Body);
        var root = doc.RootElement;
        Assert.Equal("Куда идём?", root.GetProperty("question").GetString());
        var options = root.GetProperty("options")
            .EnumerateArray()
            .Select(option => option.GetString())
            .ToArray();
        // Пустой вариант отфильтрован, значения обрезаны (web trim+filter).
        Assert.Equal(new[] { "Кино", "Кафе" }, options);
        Assert.False(root.GetProperty("anonymous").GetBoolean());

        // Web reset() после успешной отправки: диалог закрыт, состояние по умолчанию.
        Assert.False(model.IsPollCreateOpen);
        Assert.Equal(string.Empty, model.PollQuestion);
        Assert.Equal(2, model.PollOptions.Count);
        Assert.True(model.PollAnonymous);

        // Сообщение вставлено в ленту снизу (applyOutgoingThreadMessage).
        await WaitFor(() => model.Messages.Count == 1);
        Assert.True(model.Messages[0].HasPoll);
        Assert.Equal("Куда идём?", model.Messages[0].BodyText);
    }

    [Fact]
    public async Task PollCreateSendFailureKeepsDialogOpenWithInput()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatSendException = new InvalidOperationException("сеть недоступна"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];

        model.OpenPollCreateCommand.Execute(null);
        model.PollQuestion = "Куда идём?";
        model.PollOptions[0].Text = "Кино";
        model.PollOptions[1].Text = "Кафе";

        await ((NativeAsyncCommand)model.ConfirmPollCreateCommand).ExecuteAsync(null);
        await WaitFor(() => api.SentMessageKinds.Count == 1);

        // Web: ошибка — уведомление, диалог остаётся с введёнными данными.
        Assert.True(model.IsPollCreateOpen);
        Assert.Equal("Куда идём?", model.PollQuestion);
        Assert.False(model.IsPollSending);
        Assert.False(string.IsNullOrEmpty(model.BannerErrorText));
        Assert.Empty(model.Messages);
    }

    [Fact]
    public async Task PollCreateCancelResetsStateWithoutSending()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];

        model.OpenPollCreateCommand.Execute(null);
        model.PollQuestion = "Черновик вопроса";
        model.AddPollOptionCommand.Execute(null);
        model.PollAnonymous = false;

        model.CancelPollCreateCommand.Execute(null);

        Assert.False(model.IsPollCreateOpen);
        Assert.Empty(api.SentMessages);

        // Web reset при закрытии: повторное открытие — чистая форма.
        model.OpenPollCreateCommand.Execute(null);
        Assert.Equal(string.Empty, model.PollQuestion);
        Assert.Equal(2, model.PollOptions.Count);
        Assert.True(model.PollAnonymous);
    }

    // ---- Меню сообщения: права по роли в группе (web canDeleteChatMessage/canTogglePinMessage) ----

    [Fact]
    public async Task GroupModeratorSeesDeleteAndPinOnOthersMessage()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("g1", kind: "group", title: "Команда") with { ViewerMemberRole = "moderator" }],
            },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "g1", "чужое", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var message = model.Messages[0];
        Assert.False(message.IsOwn);
        Assert.True(message.CanDelete);
        Assert.True(message.CanTogglePin);
        Assert.True(message.CanReport);
        Assert.False(message.CanEdit);
    }

    [Fact]
    public async Task GroupMemberSeesNoDeleteOrPinOnOthersMessage()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("g1", kind: "group", title: "Команда") with { ViewerMemberRole = "member" }],
            },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "g1", "чужое", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var message = model.Messages[0];
        Assert.False(message.CanDelete);
        Assert.False(message.CanTogglePin);
        // Свои действия (ответить/переслать/пожаловаться) остаются.
        Assert.True(message.CanReply);
        Assert.True(message.CanReport);
    }

    [Fact]
    public async Task OwnFileMessageShowsDeleteButNotEdit()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                // Web canEditChatMessage: kind="file" и вложения правке не подлежат.
                Items = [Msg("m1", "c1", "подпись", DateTimeOffset.UtcNow, own: true) with
                {
                    Kind = "file",
                    Attachments =
                    [
                        new HubChatAttachment
                        {
                            Id = "a1",
                            FileName = "док.pdf",
                            SizeBytes = 1024,
                        },
                    ],
                }],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var message = model.Messages[0];
        Assert.True(message.CanDelete);
        Assert.False(message.CanEdit);
    }

    // ---- Пересылка ----

    [Fact]
    public async Task ForwardSendsRequestAndClosesPanel()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "перешли меня", DateTimeOffset.UtcNow)],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 1);

        model.BeginForwardCommand.Execute(model.Messages[0]);
        Assert.True(model.IsForwardPanelOpen);
        Assert.Same(model.Messages[0], model.ForwardingMessage);

        var target = model.Conversations.First(c => c.Id == "c2");
        Assert.True(model.PickForwardTargetCommand.CanExecute(target));
        await ((NativeAsyncCommand)model.PickForwardTargetCommand).ExecuteAsync(target);

        var call = Assert.Single(api.ForwardCalls);
        Assert.Equal("c2", call.ConversationId);
        Assert.Equal("m1", call.SourceMessageId);
        Assert.False(string.IsNullOrEmpty(call.ClientMessageId));
        Assert.False(model.IsForwardPanelOpen);
        Assert.Null(model.ForwardingMessage);
        // Как в web — после пересылки переходим в целевой диалог.
        Assert.Equal("c2", model.SelectedConversation?.Id);
    }

    [Fact]
    public async Task ForwardSelectedBatchPreservesOrderAndTarget()
    {
        // WEB-19: пакетная пересылка шлёт сообщения в хронологическом
        // порядке тому же получателю — как веб forward-модал.
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m-old", "c1", "старое", now.AddMinutes(-10)),
                    Msg("m-mid", "c1", "среднее", now.AddMinutes(-5)),
                    Msg("m-new", "c1", "новое", now),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 3);

        // «Выделить» на среднем + добор нового и старого — порядок в пакете
        // всё равно хронологический, не порядок кликов.
        model.BeginSelectCommand.Execute(model.Messages[1]);
        model.ToggleMessageSelectionCommand.Execute(model.Messages[2]);
        model.ToggleMessageSelectionCommand.Execute(model.Messages[0]);
        Assert.True(model.IsSelectionMode);

        model.ForwardSelectedCommand.Execute(null);
        Assert.False(model.IsSelectionMode); // режим снят при открытии панели
        Assert.True(model.IsForwardPanelOpen);
        Assert.Null(model.ForwardingMessage);

        var target = model.Conversations.First(c => c.Id == "c2");
        await ((NativeAsyncCommand)model.PickForwardTargetCommand).ExecuteAsync(target);

        await WaitFor(() => api.ForwardCalls.Count == 3);
        Assert.Equal(
            ["m-old", "m-mid", "m-new"],
            api.ForwardCalls.Select(call => call.SourceMessageId).ToArray());
        Assert.True(api.ForwardCalls.All(call => call.ConversationId == "c2"));
        Assert.False(model.IsForwardPanelOpen);
        Assert.Equal("c2", model.SelectedConversation?.Id);
    }

    [Fact]
    public async Task ExitSelectionCancelsWithoutAction()
    {
        // WEB-19: Esc → ExitSelectionCommand снимает выбор, не выполняя
        // ни пересылки, ни удаления (resolveChatEscapeAction в вебе).
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "c1", "первое", DateTimeOffset.UtcNow.AddMinutes(-2)),
                    Msg("m2", "c1", "второе", DateTimeOffset.UtcNow),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 2);

        model.BeginSelectCommand.Execute(model.Messages[0]);
        model.ToggleMessageSelectionCommand.Execute(model.Messages[1]);
        Assert.True(model.IsSelectionMode);
        Assert.Equal(2, model.SelectedCount);

        model.ExitSelectionCommand.Execute(null);

        Assert.False(model.IsSelectionMode);
        Assert.Equal(0, model.SelectedCount);
        Assert.False(model.IsForwardPanelOpen);
        Assert.False(model.IsDeleteConfirmOpen);
        Assert.Empty(api.ForwardCalls);
        Assert.Empty(api.DeletedMessages);
    }

    /// WEB-59: пакетное удаление при частичном отказе — подтверждённые
    /// сервером применяются, отказавшие остаются с понятным итогом.
    [Fact]
    public async Task BatchDeleteKeepsFailedAndSummarizes()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "c1", "первое", now.AddMinutes(-2), own: true),
                    Msg("m2", "c1", "второе", now.AddMinutes(-1), own: true),
                    Msg("m3", "c1", "третье", now, own: true),
                ],
            },
            DeleteExceptionFor = id => id == "m2"
                ? new HubApiException(HubApiErrorKind.Http, "Нельзя удалить чужое сообщение", System.Net.HttpStatusCode.Forbidden)
                : null,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.Messages.Count == 3);

        model.BeginSelectCommand.Execute(model.Messages[0]);
        model.ToggleMessageSelectionCommand.Execute(model.Messages[1]);
        model.ToggleMessageSelectionCommand.Execute(model.Messages[2]);
        model.DeleteSelectedCommand.Execute(null);
        await ((NativeAsyncCommand)model.ConfirmDeleteCommand).ExecuteAsync(null);

        // Удалены только подтверждённые сервером; m2 остался живым.
        Assert.Equal(2, api.DeletedMessages.Count);
        Assert.DoesNotContain(api.DeletedMessages, call => call.MessageId == "m2");
        var failedMessage = model.Messages.First(message => message.Id == "m2");
        Assert.False(failedMessage.IsDeleted);
        Assert.True(model.Messages.First(message => message.Id == "m1").IsDeleted);
        Assert.True(model.Messages.First(message => message.Id == "m3").IsDeleted);
        Assert.False(model.IsDeleteConfirmOpen);
        Assert.False(model.IsSelectionMode);
        Assert.Contains("2 из 3", model.BannerErrorText);
    }

    // ---- Глобальный поиск по сообщениям ----

    [Fact]
    public async Task GlobalSearchShowsHitsAndPickJumpsToAnchor()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
            GlobalSearchResult = new HubChatGlobalSearchResult
            {
                Items =
                [
                    new HubChatGlobalSearchHit
                    {
                        ConversationId = "c2",
                        ConversationTitle = "Диалог c2",
                        MessageId = "m-9",
                        SenderName = "Пётр",
                        Preview = "найденное сообщение",
                        CreatedAt = now,
                    },
                ],
            },
            ThreadBootstrapResult = new HubChatThreadBootstrap
            {
                Items = [Msg("m-9", "c2", "найденное сообщение", now)],
                InitialAnchorMessageId = "m-9",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        model.ToggleGlobalSearchCommand.Execute(null);
        Assert.True(model.IsGlobalSearchOpen);

        model.GlobalSearchText = "найденное";
        await WaitFor(() => api.GlobalSearchQueries.Count == 1);
        Assert.Equal(("найденное", 20), api.GlobalSearchQueries[0]);
        await WaitFor(() => model.GlobalSearchResults.Count == 1);

        var hit = model.GlobalSearchResults[0];
        Assert.Equal("Диалог c2", hit.ConversationTitle);
        Assert.Equal("Пётр", hit.SenderName);

        await ((NativeAsyncCommand)model.PickGlobalSearchResultCommand).ExecuteAsync(hit);

        Assert.Equal("c2", model.SelectedConversation?.Id);
        Assert.Equal(("c2", (string?)"m-9", 40), Assert.Single(api.ThreadBootstrapCalls));
        await WaitFor(() => model.Messages.Count == 1 && model.SelectedMessage?.Id == "m-9");
        Assert.Equal("m-9", model.SelectedMessage?.Id);
    }

    [Fact]
    public async Task ManualSelectionClearsOrphanedGlobalSearchAnchor()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            GlobalSearchResult = new HubChatGlobalSearchResult
            {
                Items =
                [
                    new HubChatGlobalSearchHit
                    {
                        ConversationId = "c9",
                        ConversationTitle = "Незагруженный",
                        MessageId = "m-x",
                        Preview = "hit",
                        CreatedAt = now,
                    },
                ],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();

        model.ToggleGlobalSearchCommand.Execute(null);
        model.GlobalSearchText = "hit";
        await WaitFor(() => model.GlobalSearchResults.Count == 1);
        await ((NativeAsyncCommand)model.PickGlobalSearchResultCommand).ExecuteAsync(model.GlobalSearchResults[0]);
        Assert.Null(model.SelectedConversation);

        // Ручной выбор отменяет и pending-диалог, и его якорь.
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);

        // Поздний deep link в другой незагруженный диалог не должен унаследовать чужой якорь.
        api.ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c3")] };
        await model.SelectConversationByIdAsync("c3");
        realtime.RaiseEvent("chat.conversation.updated", "{}");
        await WaitFor(() => model.SelectedConversation?.Id == "c3");

        Assert.Empty(api.ThreadBootstrapCalls);
    }

    // ---- «Кто прочитал» ----

    [Fact]
    public async Task ShowReadersListsNamesFromApi()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "моё", DateTimeOffset.UtcNow, own: true)],
            },
            MessageReads = new HubChatMessageReads
            {
                Items =
                [
                    new HubChatReadReceipt
                    {
                        User = new HubChatUser { Id = 9, FullName = "Иван Иванов" },
                        ReadAt = DateTimeOffset.UtcNow,
                    },
                    new HubChatReadReceipt
                    {
                        User = new HubChatUser { Id = 10, Username = "anna" },
                        ReadAt = DateTimeOffset.UtcNow,
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        await ((NativeAsyncCommand)model.ShowMessageReadersCommand).ExecuteAsync(model.Messages[0]);

        Assert.Equal("m1", Assert.Single(api.ReadsCalls));
        Assert.True(model.IsReadersPanelOpen);
        Assert.Equal("Прочитали: 2", model.ReadersTitleText);
        Assert.Equal(
            ["Иван Иванов", "anna"],
            model.MessageReaders.Select(r => r.DisplayName).ToArray());
    }

    // ---- «Заметки себе» ----

    [Fact]
    public async Task OpenNotesCreatesAndSelectsNotesConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            NotesConversation = new HubChatConversation
            {
                Id = "notes-1",
                Kind = "notes",
                Title = "Заметки",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        Assert.Single(model.Conversations);

        await ((NativeAsyncCommand)model.OpenNotesCommand).ExecuteAsync(null);

        Assert.Equal(1, api.NotesCalls);
        var notes = model.Conversations.FirstOrDefault(c => c.Id == "notes-1");
        Assert.NotNull(notes);
        Assert.Same(notes, model.SelectedConversation);
    }

    // ---- Presence (онлайн-статусы собеседников) ----

    [Fact]
    public async Task LoadWatchesPresenceForDirectPeers()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("c1"), // direct, peer 9
                    new HubChatConversation
                    {
                        Id = "c2",
                        Kind = "direct",
                        DirectPeer = new HubChatUser { Id = 11, FullName = "Анна" },
                    },
                    Conv("g1", kind: "group", title: "Группа"), // без peer — не watch'им
                ],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);

        await model.LoadAsync();

        Assert.NotEmpty(realtime.WatchPresenceCalls);
        Assert.Equal(
            [9L, 11L],
            realtime.WatchedPresenceUserIds!.OrderBy(id => id).ToArray());
    }

    [Fact]
    public async Task PresenceUpdatedSetsOnlineOnItemAndHeader()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        var item = model.SelectedConversation;
        Assert.False(item!.IsOnline);

        realtime.RaiseEvent(
            "chat.presence.updated",
            "{\"user_id\":9,\"presence\":{\"is_online\":true," +
            "\"last_seen_at\":\"2025-01-05T12:00:00+00:00\",\"status_text\":\"В сети\"}}");

        // Точка в списке и строка в шапке — одно свойство item-VM.
        Assert.True(item.IsOnline);
        Assert.Equal("В сети", item.PresenceText);
        Assert.Equal("В сети", model.SelectedConversation!.PresenceText);
    }

    [Fact]
    public async Task PresenceOfflineShowsLastSeenTextAndFallsBackToSeenTime()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        var item = model.SelectedConversation;

        realtime.RaiseEvent(
            "chat.presence.updated",
            "{\"user_id\":9,\"presence\":{\"is_online\":false," +
            "\"last_seen_at\":\"2025-01-04T10:15:00+00:00\",\"status_text\":\"Вчера в 10:15\"}}");

        Assert.False(item!.IsOnline);
        Assert.Equal("Вчера в 10:15", item.PresenceText);

        // Без status_text — локальный fallback «Был(а) HH:mm» по last_seen_at.
        var seen = DateTimeOffset.UtcNow.AddHours(-1);
        realtime.RaiseEvent(
            "chat.presence.updated",
            "{\"user_id\":9,\"presence\":{\"is_online\":false," +
            "\"last_seen_at\":\"" + seen.ToString("o") + "\"}}");

        Assert.Equal($"Был(а) {seen.LocalDateTime:HH:mm}", item.PresenceText);
    }

    [Fact]
    public async Task DirectPeerPresenceFromDtoAppliesOnLoad()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    new HubChatConversation
                    {
                        Id = "c1",
                        Kind = "direct",
                        DirectPeer = new HubChatUser
                        {
                            Id = 9,
                            FullName = "Пётр",
                            Presence = new HubChatPresence
                            {
                                IsOnline = true,
                                StatusText = "В сети",
                            },
                        },
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        Assert.True(model.Conversations[0].IsOnline);
        Assert.Equal("В сети", model.Conversations[0].PresenceText);
    }

    [Fact]
    public async Task ConversationListChangeRewatchesPresence()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        Assert.Equal([9L], realtime.WatchedPresenceUserIds!.OrderBy(id => id).ToArray());

        // На сервере появился ещё один direct-диалог — набор watch обновляется.
        api.ChatConversations = new HubChatConversationList
        {
            Items =
            [
                Conv("c1"),
                new HubChatConversation
                {
                    Id = "c3",
                    Kind = "direct",
                    DirectPeer = new HubChatUser { Id = 12, FullName = "Новый" },
                },
            ],
        };
        realtime.RaiseEvent("chat.conversation.updated", "{}");

        await WaitFor(
            () => realtime.WatchedPresenceUserIds?.Contains(12L) == true,
            TimeSpan.FromSeconds(5));
        Assert.Equal(
            [9L, 12L],
            realtime.WatchedPresenceUserIds!.OrderBy(id => id).ToArray());
    }

    [Fact]
    public async Task NewDirectConversationAddsPeerToPresenceWatch()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ChatUsers = new HubChatUserList
            {
                Items = [new HubChatUser { Id = 42, FullName = "Иван" }],
            },
            DirectConversationResult = new HubChatConversation
            {
                Id = "direct-42",
                Kind = "direct",
                DirectPeer = new HubChatUser { Id = 42, FullName = "Иван" },
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.ToggleNewConversationCommand.Execute(null);
        await WaitFor(() => model.FoundUsers.Count == 1);

        await ((NativeAsyncCommand)model.PickUserCommand).ExecuteAsync(model.FoundUsers[0]);

        Assert.Equal(
            [9L, 42L],
            realtime.WatchedPresenceUserIds!.OrderBy(id => id).ToArray());
    }

    // ---- Превью ссылок в сообщениях ----

    [Fact]
    public async Task LinkPreviewRendersCardForFirstUrlInMessage()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "смотри https://example.com/page и ещё текст", DateTimeOffset.UtcNow)],
            },
            LinkPreviewResult = new HubChatLinkPreview
            {
                Url = "https://example.com/page",
                Title = "Заголовок страницы",
                Description = "Описание страницы",
                SiteName = "Example",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);
        var bubble = model.Messages[0];

        await WaitFor(() =>
            bubble.LinkPreviewItems.Count == 1 && !bubble.LinkPreviewItems[0].IsLoading);

        var card = bubble.LinkPreviewItems[0];
        Assert.True(bubble.HasLinkPreviews);
        // Вырезана первая ссылка из текста; запрос ушёл ровно на неё.
        Assert.Equal("https://example.com/page", Assert.Single(api.LinkPreviewRequests));
        Assert.Equal("Example", card.HeaderText); // site_name предпочтительнее хоста
        Assert.Equal("Заголовок страницы", card.Title);
        Assert.Equal("Описание страницы", card.Description);
    }

    [Fact]
    public async Task LinkPreviewShowsCompactCardWhileLoading()
    {
        var gate = new TaskCompletionSource<HubChatLinkPreview>();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "линк https://www.example.org/a", DateTimeOffset.UtcNow)],
            },
            LinkPreviewFactory = _ => gate.Task,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1 && model.Messages[0].LinkPreviewItems.Count == 1);

        // Пока ответ в пути — компактная карточка с хостом без «www.».
        var loading = model.Messages[0].LinkPreviewItems[0];
        Assert.True(loading.IsLoading);
        Assert.Equal("example.org", loading.HostText);
        Assert.Equal("example.org", loading.HeaderText);
        Assert.Null(loading.Title);

        gate.SetResult(new HubChatLinkPreview { Title = "Поздний заголовок" });
        await WaitFor(() => !model.Messages[0].LinkPreviewItems[0].IsLoading);
        Assert.Equal("Поздний заголовок", model.Messages[0].LinkPreviewItems[0].Title);
    }

    [Fact]
    public async Task LinkPreviewDeduplicatesRequestsForSameUrl()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "c1", "раз https://dup.test/x", DateTimeOffset.UtcNow.AddMinutes(-1)),
                    Msg("m2", "c1", "два https://dup.test/x", DateTimeOffset.UtcNow),
                ],
            },
            LinkPreviewResult = new HubChatLinkPreview { Title = "Общее превью" },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 2);

        await WaitFor(() =>
            model.Messages.All(m => m.LinkPreviewItems.Count == 1 && !m.LinkPreviewItems[0].IsLoading));

        // Кэш на уровне ленты: один url — один запрос (как _inflight в web).
        Assert.Equal("https://dup.test/x", Assert.Single(api.LinkPreviewRequests));
        Assert.All(model.Messages, m => Assert.Equal("Общее превью", m.LinkPreviewItems[0].Title));
    }

    [Fact]
    public async Task LinkPreviewFailureLeavesCompactCardWithoutBanner()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "https://dead-site.test/x", DateTimeOffset.UtcNow)],
            },
            LinkPreviewException = new InvalidOperationException("fetch failed"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);
        var bubble = model.Messages[0];

        await WaitFor(() => api.LinkPreviewRequests.Count > 0);
        await WaitFor(() =>
            bubble.LinkPreviewItems.Count == 1 && !bubble.LinkPreviewItems[0].IsLoading);

        // Превью необязательно: карточка остаётся компактной, баннер не поднимаем.
        var card = bubble.LinkPreviewItems[0];
        Assert.True(bubble.HasLinkPreviews);
        Assert.Null(card.Title);
        Assert.Equal("dead-site.test", card.HeaderText);
        Assert.False(model.HasBannerError);
    }

    [Fact]
    public async Task MessageWithoutHttpUrlHasNoLinkPreview()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "c1", "просто текст", DateTimeOffset.UtcNow.AddMinutes(-2)),
                    Msg("m2", "c1", "ftp://files.local/x", DateTimeOffset.UtcNow.AddMinutes(-1)),
                    Msg("m3", "c1", "www.no-scheme.ru", DateTimeOffset.UtcNow),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 3);
        await Task.Delay(200);

        // Только http/https — превью для других схем и голых хостов не строим.
        Assert.All(model.Messages, m => Assert.False(m.HasLinkPreviews));
        Assert.Empty(api.LinkPreviewRequests);
        Assert.Null(ChatMessageViewModel.ExtractFirstChatUrl("javascript:alert(1)"));
        Assert.Equal("https://a.ru/", ChatMessageViewModel.ExtractFirstChatUrl("см. https://a.ru/"));
    }

    [Fact]
    public async Task LinkPreviewCardOpensUrlThroughLinkOpener()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "https://example.com/page", DateTimeOffset.UtcNow)],
            },
            LinkPreviewResult = new HubChatLinkPreview { Title = "T" },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        string? opened = null;
        model.LinkOpener = url =>
        {
            opened = url;
            return Task.CompletedTask;
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() =>
            model.Messages.Count == 1 && model.Messages[0].LinkPreviewItems.Count == 1);

        model.Messages[0].LinkPreviewItems[0].OpenCommand.Execute(null);

        await WaitFor(() => opened is not null);
        Assert.Equal("https://example.com/page", opened);
    }

    // ---- Медиагалерея диалога ----

    [Fact]
    public async Task MediaPanelMergesImageAndVideoStreamsNewestFirst()
    {
        var newer = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationAttachmentsFactory = (_, kind, _) => kind == "image"
                ? new HubChatConversationAttachmentPage
                {
                    Items =
                    [
                        new HubChatConversationAttachmentItem
                        {
                            Id = "a1",
                            MessageId = "m1",
                            Kind = "image",
                            FileName = "фото.png",
                            FileSize = 2048,
                            CreatedAt = newer.AddMinutes(-5),
                        },
                    ],
                }
                : new HubChatConversationAttachmentPage
                {
                    Items =
                    [
                        new HubChatConversationAttachmentItem
                        {
                            Id = "v1",
                            MessageId = "m2",
                            Kind = "video",
                            FileName = "клип.mp4",
                            DurationSeconds = 65,
                            CreatedAt = newer,
                        },
                    ],
                },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        Assert.True(model.IsMediaPanelOpen);
        Assert.False(model.IsLoadingMedia);
        Assert.Equal(2, model.MediaItems.Count);
        // Потоки слились по created_at desc — видео новее.
        Assert.Equal("v1", model.MediaItems[0].Id);
        Assert.Equal("🎬", model.MediaItems[0].Icon);
        Assert.Equal("1:05", model.MediaItems[0].DurationText);
        Assert.Equal("a1", model.MediaItems[1].Id);
        Assert.Equal("🖼", model.MediaItems[1].Icon);
        Assert.Equal($"{2048 / 1024.0:0.#} КБ", model.MediaItems[1].SizeText);
        // Первая загрузка тянет оба вида без курсора.
        Assert.Equal(
            [("c1", "image", (string?)null), ("c1", "video", (string?)null)],
            api.ConversationAttachmentCalls
                .Select(c => (c.ConversationId, c.Kind, c.BeforeAttachmentId)).ToArray());
        Assert.False(model.HasMoreMedia);
        Assert.Null(model.MediaEmptyText);
    }

    [Fact]
    public async Task MediaTileOpenDownloadsAttachmentThroughSaver()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            // Файл-плитка — не просматриваемый kind: UI-026 маршрутизирует
            // только image/video/audio в просмотрщик, файл идёт в saver.
            ConversationAttachments = new HubChatConversationAttachmentPage
            {
                Items =
                [
                    new HubChatConversationAttachmentItem
                    {
                        Id = "a9",
                        MessageId = "m9",
                        Kind = "file",
                        FileName = "отчёт.pdf",
                        MimeType = "application/pdf",
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("file");
        Assert.Single(model.MediaItems);

        // Тот же путь, что у чипа вложения: AttachmentSaver вместо Process.Start.
        (HubChatAttachment Attachment, string? MessageId)? saved = null;
        model.AttachmentSaver = (attachment, messageId) =>
        {
            saved = (attachment, messageId);
            return Task.CompletedTask;
        };
        model.MediaItems[0].OpenCommand.Execute(null);

        await WaitFor(() => saved is not null);
        Assert.Equal("a9", saved!.Value.Attachment.Id);
        Assert.Equal("m9", saved.Value.MessageId);
    }

    [Fact]
    public async Task PeerCardMaterialEntryOpensPanelOnRequestedTab()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationAttachments = new HubChatConversationAttachmentPage
            {
                Items =
                [
                    new HubChatConversationAttachmentItem
                    {
                        Id = "f1",
                        MessageId = "m1",
                        Kind = "file",
                        FileName = "док.pdf",
                        MimeType = "application/pdf",
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        // UI-030: вход «Материалы → Файлы» карточки собеседника открывает
        // галерею сразу на вкладке «Файлы», минуя дефолтную «Медиа».
        await ((NativeAsyncCommand)model.OpenMediaPanelWithTabCommand).ExecuteAsync("file");

        Assert.True(model.IsMediaPanelOpen);
        Assert.False(model.IsLoadingMedia);
        Assert.Equal("file", model.SelectedMediaTab);
        Assert.Single(model.MediaItems);
        Assert.Equal("f1", model.MediaItems[0].Id);
        // Открытие тянет дефолтную вкладку (image+video), затем вход —
        // файловый поток без курсора.
        Assert.Equal(
            [("c1", "image", (string?)null), ("c1", "video", (string?)null), ("c1", "file", (string?)null)],
            api.ConversationAttachmentCalls
                .Select(c => (c.ConversationId, c.Kind, c.BeforeAttachmentId)).ToArray());
    }

    [Fact]
    public async Task MediaImageTileLoadsThumbnailThroughDownloadPath()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationAttachmentsFactory = (_, kind, _) => kind == "image"
                ? new HubChatConversationAttachmentPage
                {
                    Items =
                    [
                        new HubChatConversationAttachmentItem
                        {
                            Id = "a1",
                            MessageId = "m1",
                            Kind = "image",
                            FileName = "фото.png",
                        },
                    ],
                }
                : new HubChatConversationAttachmentPage
                {
                    Items =
                    [
                        new HubChatConversationAttachmentItem
                        {
                            Id = "v1",
                            MessageId = "m2",
                            Kind = "video",
                            FileName = "клип.mp4",
                        },
                    ],
                },
            ImageDownloadBytes = TestImageBytes.Png1X1,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        var image = model.MediaItems.Single(i => i.Id == "a1");
        await WaitFor(() => image.HasThumbnail);

        Assert.NotNull(image.Thumbnail);
        // Превью — тот же авторизованный файл, что качает OpenCommand.
        Assert.Equal("chat/messages/m1/attachments/a1/file", Assert.Single(api.ImageDownloadCalls));
        // Видео остаётся на иконке — превью не грузится.
        var video = model.MediaItems.Single(i => i.Id == "v1");
        Assert.False(video.HasThumbnail);
        Assert.Equal("🎬", video.Icon);
        Assert.Same(Hub.Desktop.Native.Views.VectorIcons.Video, video.IconData);
    }

    [Fact]
    public async Task MediaThumbnailErrorKeepsIconTile()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationAttachments = new HubChatConversationAttachmentPage
            {
                Items =
                [
                    new HubChatConversationAttachmentItem
                    {
                        Id = "a1",
                        MessageId = "m1",
                        Kind = "image",
                        FileName = "фото.png",
                    },
                ],
            },
            ImageDownloadException = new HubApiException(HubApiErrorKind.Http, "404"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        var image = Assert.Single(model.MediaItems);
        await WaitFor(() => api.ImageDownloadCalls.Count == 1);
        await Task.Delay(60); // даём конвейеру загрузки завершиться

        Assert.False(image.HasThumbnail);
        Assert.Null(image.Thumbnail);
        Assert.Equal("🖼", image.Icon); // фолбэк на иконку, плитка цела
        Assert.Same(Hub.Desktop.Native.Views.VectorIcons.Photo, image.IconData);
        Assert.False(model.HasBannerError); // превью — best-effort
    }

    [Fact]
    public async Task MediaPanelLoadMoreAppendsNextPageByKindCursor()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationAttachmentsFactory = (_, kind, cursor) =>
            {
                if (kind == "image")
                {
                    return cursor is null
                        ? new HubChatConversationAttachmentPage
                        {
                            Items =
                            [
                                new HubChatConversationAttachmentItem
                                {
                                    Id = "a2",
                                    MessageId = "m2",
                                    Kind = "image",
                                    FileName = "новое.png",
                                    CreatedAt = DateTimeOffset.UtcNow,
                                },
                            ],
                            HasMore = true,
                            NextBeforeAttachmentId = "cur-img",
                        }
                        : new HubChatConversationAttachmentPage
                        {
                            Items =
                            [
                                new HubChatConversationAttachmentItem
                                {
                                    Id = "a1",
                                    MessageId = "m1",
                                    Kind = "image",
                                    FileName = "старое.png",
                                    CreatedAt = DateTimeOffset.UtcNow.AddDays(-1),
                                },
                            ],
                        };
                }

                // Видео сразу кончается — догружать нечего.
                return new HubChatConversationAttachmentPage { Items = [] };
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        Assert.Single(model.MediaItems);
        Assert.True(model.HasMoreMedia);
        Assert.True(model.LoadMoreMediaCommand.CanExecute(null));

        await ((NativeAsyncCommand)model.LoadMoreMediaCommand).ExecuteAsync(null);

        Assert.Equal(2, model.MediaItems.Count);
        Assert.Equal(["a2", "a1"], model.MediaItems.Select(i => i.Id).ToArray());
        Assert.False(model.HasMoreMedia);
        // Третий вызов — догрузка image по курсору; видео-поток закрыт и не повторяется.
        Assert.Equal(
            [("c1", "image", (string?)null), ("c1", "video", (string?)null), ("c1", "image", (string?)"cur-img")],
            api.ConversationAttachmentCalls
                .Select(c => (c.ConversationId, c.Kind, c.BeforeAttachmentId)).ToArray());
    }

    [Fact]
    public async Task MediaPanelErrorShowsBannerAndStopsLoading()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationAttachmentsException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        // Ошибка показывается во вкладке с «Повторить» (web attachmentsError),
        // а не баннером ленты и не фальшивым «Нет медиа».
        Assert.True(model.IsMediaPanelOpen);
        Assert.False(model.IsLoadingMedia);
        Assert.Equal("Не удалось загрузить материалы", model.MediaErrorText);
        Assert.True(model.ShowMediaRetry);
        Assert.Null(model.MediaEmptyText);
    }

    [Fact]
    public async Task MediaPanelMutuallyExcludesOverlaysAndClearsOnSwitchAndReset()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationAttachments = new HubChatConversationAttachmentPage
            {
                Items =
                [
                    new HubChatConversationAttachmentItem
                    {
                        Id = "a1",
                        MessageId = "m1",
                        Kind = "image",
                        FileName = "pic.png",
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        Assert.True(model.IsMediaPanelOpen);
        Assert.Single(model.MediaItems);

        // Открытие поиска по сообщениям закрывает галерею (и наоборот).
        model.ToggleMessageSearchCommand.Execute(null);
        Assert.False(model.IsMediaPanelOpen);
        Assert.True(model.IsMessageSearchOpen);
        model.ToggleMessageSearchCommand.Execute(null);

        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        Assert.True(model.IsMediaPanelOpen);

        // Смена диалога — панель закрыта, элементы и курсоры очищены.
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        Assert.False(model.IsMediaPanelOpen);
        Assert.Empty(model.MediaItems);

        // Reset — то же самое.
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        Assert.True(model.IsMediaPanelOpen);
        model.Reset();
        Assert.False(model.IsMediaPanelOpen);
        Assert.Empty(model.MediaItems);
    }

    [Fact]
    public async Task MediaPanelTabsLoadOwnKindsWithIndependentCursors()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationAttachmentsFactory = (_, kind, cursor) =>
            {
                if (kind == "file")
                {
                    return cursor is null
                        ? new HubChatConversationAttachmentPage
                        {
                            Items =
                            [
                                new HubChatConversationAttachmentItem
                                {
                                    Id = "f1",
                                    MessageId = "m1",
                                    MediaKind = "file",
                                    FileName = "отчёт.pdf",
                                    FileSize = 4096,
                                    CreatedAt = DateTimeOffset.UtcNow,
                                },
                            ],
                            HasMore = true,
                            NextBeforeAttachmentId = "cur-file",
                        }
                        : new HubChatConversationAttachmentPage
                        {
                            Items =
                            [
                                new HubChatConversationAttachmentItem
                                {
                                    Id = "f0",
                                    MessageId = "m0",
                                    MediaKind = "file",
                                    FileName = "старый.pdf",
                                    CreatedAt = DateTimeOffset.UtcNow.AddDays(-1),
                                },
                            ],
                        };
                }

                if (kind == "audio")
                {
                    return new HubChatConversationAttachmentPage
                    {
                        Items =
                        [
                            new HubChatConversationAttachmentItem
                            {
                                Id = "au1",
                                MessageId = "m3",
                                MediaKind = "audio",
                                FileName = "голос.ogg",
                                DurationSeconds = 65,
                            },
                        ],
                    };
                }

                // image/video — пусто: вкладка «Медиа» в фикстуре без элементов.
                return new HubChatConversationAttachmentPage { Items = [] };
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        Assert.True(model.IsMediaTabSelected);
        Assert.Empty(model.MediaItems);
        Assert.Equal("Нет медиа", model.MediaEmptyText);

        // «Файлы»: запрос с kind=file, плитка с именем/размером.
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("file");

        Assert.True(model.IsFilesTabSelected);
        var file = Assert.Single(model.MediaItems);
        Assert.Equal("f1", file.Id);
        Assert.Equal("отчёт.pdf", file.FileName);
        Assert.Equal("📎", file.Icon);
        Assert.Same(Hub.Desktop.Native.Views.VectorIcons.Document, file.IconData);
        Assert.Equal($"{4096 / 1024.0:0.#} КБ", file.SizeText);
        Assert.True(model.HasMoreMedia);

        // «Показать ещё» на вкладке «Файлы» догружает именно file-поток по его курсору.
        await ((NativeAsyncCommand)model.LoadMoreMediaCommand).ExecuteAsync(null);

        Assert.Equal(["f1", "f0"], model.MediaItems.Select(i => i.Id).ToArray());
        Assert.False(model.HasMoreMedia);

        // «Аудио»: kind=audio, у потока свой (отсутствующий) курсор — догрузки нет.
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("audio");

        Assert.True(model.IsAudioTabSelected);
        var audio = Assert.Single(model.MediaItems);
        Assert.Equal("au1", audio.Id);
        Assert.Equal("🎵", audio.Icon);
        Assert.Same(Hub.Desktop.Native.Views.VectorIcons.Music, audio.IconData);
        Assert.Equal("1:05", audio.DurationText);
        Assert.False(model.HasMoreMedia);
        Assert.Null(model.MediaEmptyText);

        // Возврат на «Файлы» — из кэша, без новых запросов; курсор исчерпан.
        var callsBefore = api.ConversationAttachmentCalls.Count;
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("file");

        Assert.Equal(2, model.MediaItems.Count);
        Assert.Equal(callsBefore, api.ConversationAttachmentCalls.Count);
        Assert.False(model.HasMoreMedia);

        // Порядок запросов: media-вкладка (image+video), file первой страницей,
        // file по курсору, audio первой страницей.
        Assert.Equal(
            [
                ("c1", "image", (string?)null),
                ("c1", "video", (string?)null),
                ("c1", "file", (string?)null),
                ("c1", "file", (string?)"cur-file"),
                ("c1", "audio", (string?)null),
            ],
            api.ConversationAttachmentCalls
                .Select(c => (c.ConversationId, c.Kind, c.BeforeAttachmentId)).ToArray());
    }

    [Fact]
    public async Task MediaPanelSummaryCountsComeFromAssetsSummary()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            AssetsSummary = new HubChatAssetsSummary
            {
                PhotosCount = 3,
                VideosCount = 1,
                FilesCount = 7,
                AudioCount = 2,
                SharedTasksCount = 5,
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        // Бейджи вкладок — только из надёжного источника (assets-summary).
        Assert.Equal("Медиа · 4", model.MediaTabLabel);
        Assert.Equal("Файлы · 7", model.FilesTabLabel);
        Assert.Equal("Голосовые · 2", model.AudioTabLabel);
        Assert.Equal("Задачи · 5", model.TasksTabLabel);
        // Ссылки без серверного счётчика — бейджа нет до полного скана истории.
        Assert.Equal("Ссылки", model.LinksTabLabel);
        Assert.Equal(["c1"], api.AssetsSummaryCalls);
    }

    [Fact]
    public async Task MediaPanelSummaryFailureLeavesTabsWithoutBadges()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            AssetsSummaryException = new InvalidOperationException("boom"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        Assert.Equal("Медиа", model.MediaTabLabel);
        Assert.Equal("Задачи", model.TasksTabLabel);
        Assert.True(model.IsMediaPanelOpen);
    }

    [Fact]
    public async Task MediaPanelLinksTabExtractsAndOpensUrls()
    {
        var opened = new List<string>();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m3", "c1", "смотри https://example.com/page и https://example.com/page",
                        DateTimeOffset.UtcNow),
                    Msg("m2", "c1", "ранее https://other.test/a?b=1",
                        DateTimeOffset.UtcNow.AddHours(-1)),
                    Msg("m1", "c1", "без ссылок", DateTimeOffset.UtcNow.AddHours(-2)),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime()) { LinkOpener = url => { opened.Add(url); return Task.CompletedTask; } };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("link");

        Assert.True(model.IsLinksTabSelected);
        Assert.False(model.ShowMediaGrid);
        // Дедуп по url, свежие сверху.
        Assert.Equal(
            ["https://example.com/page", "https://other.test/a?b=1"],
            model.PanelLinkItems.Select(i => i.Url).ToArray());
        Assert.Null(model.MediaEmptyText);
        Assert.False(model.HasMoreMedia);
        // После полного скана истории бейдж — собранное число.
        Assert.Equal("Ссылки · 2", model.LinksTabLabel);

        // Явный клик → внешнее открытие.
        model.PanelLinkItems[0].OpenCommand.Execute(null);
        Assert.Equal(["https://example.com/page"], opened);
    }

    [Fact]
    public async Task MediaPanelLinksEmptyStateAndHistoryPaging()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("link");

        Assert.Empty(model.PanelLinkItems);
        Assert.Equal("Нет ссылок", model.MediaEmptyText);

        // Первая страница истории с курсором → «Показать ещё» догружает по before_id.
        api.ChatMessagesFactory = before => before is null
            ? new HubChatMessageList
            {
                Items = [Msg("m9", "c1", "https://a.test", DateTimeOffset.UtcNow)],
                HasOlder = true,
                OlderCursorMessageId = "m9",
            }
            : new HubChatMessageList
            {
                Items = [Msg("m5", "c1", "https://b.test", DateTimeOffset.UtcNow.AddDays(-1))],
                HasOlder = false,
            };
        var model2 = new ChatViewModel(api, new FakeChatRealtime());
        await model2.LoadAsync();
        model2.SelectedConversation = model2.Conversations[0];
        await WaitFor(() => !model2.IsLoadingMessages);
        await ((NativeAsyncCommand)model2.ToggleMediaPanelCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model2.SelectMediaTabCommand).ExecuteAsync("link");

        Assert.True(model2.HasMoreMedia);
        Assert.Single(model2.PanelLinkItems);
        await ((NativeAsyncCommand)model2.LoadMoreMediaCommand).ExecuteAsync(null);

        Assert.Equal("m9", api.LastBeforeMessageId);
        Assert.Equal(
            ["https://a.test", "https://b.test"],
            model2.PanelLinkItems.Select(i => i.Url).ToArray());
        Assert.False(model2.HasMoreMedia);
    }

    [Fact]
    public async Task MediaPanelTasksTabCollectsSharesAndJumpsToMessage()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    new HubChatMessage
                    {
                        Id = "m2",
                        ConversationId = "c1",
                        Kind = "task_share",
                        CreatedAt = DateTimeOffset.UtcNow,
                        TaskPreview = new HubChatTaskPreview
                        {
                            Id = "42",
                            Title = "Починить принтер",
                            Status = "in_progress",
                        },
                    },
                    Msg("m1", "c1", "обычное", DateTimeOffset.UtcNow.AddHours(-1)),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("task");

        Assert.True(model.IsTasksTabSelected);
        var task = Assert.Single(model.PanelTaskItems);
        Assert.Equal("Починить принтер", task.Title);
        Assert.Contains("№ 42", task.Meta);
        Assert.Null(model.MediaEmptyText);

        // Клик по строке — переход к сообщению-источнику, панель закрывается.
        task.OpenCommand.Execute(null);
        await WaitFor(() => api.ThreadBootstrapCalls.Count == 1);
        Assert.Equal("m2", api.ThreadBootstrapCalls[0].FocusMessageId);
        Assert.False(model.IsMediaPanelOpen);
    }

    [Fact]
    public async Task MediaPanelTasksEmptyState()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [Msg("m1", "c1", "текст", DateTimeOffset.UtcNow)] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("task");

        Assert.Empty(model.PanelTaskItems);
        Assert.Equal("Нет задач", model.MediaEmptyText);
    }

    [Fact]
    public async Task MediaPanelStreamErrorShowsRetryAndRecovers()
    {
        var failFile = true;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ConversationAttachmentsFactory = (_, kind, _) =>
            {
                if (kind == "file" && failFile)
                {
                    throw new InvalidOperationException("сбой сети");
                }

                return new HubChatConversationAttachmentPage
                {
                    Items = kind == "file"
                        ? [new HubChatConversationAttachmentItem
                        {
                            Id = "f1",
                            MediaKind = "file",
                            FileName = "doc.pdf",
                        }]
                        : [],
                };
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("file");

        // Ошибка — отдельное состояние, не «Нет файлов».
        Assert.Equal("Не удалось загрузить материалы", model.MediaErrorText);
        Assert.True(model.ShowMediaRetry);
        Assert.Null(model.MediaEmptyText);
        Assert.Null(model.BannerErrorText);

        // «Повторить» после восстановления — страница догружается.
        failFile = false;
        await ((NativeAsyncCommand)model.RetryMediaCommand).ExecuteAsync(null);

        Assert.Null(model.MediaErrorText);
        Assert.False(model.ShowMediaRetry);
        var file = Assert.Single(model.MediaItems);
        Assert.Equal("doc.pdf", file.FileName);
    }

    [Fact]
    public async Task MediaPanelHistoryErrorShowsRetryAndRecovers()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);

        api.ChatMessagesException = new InvalidOperationException("история недоступна");
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("link");

        Assert.Equal("Не удалось загрузить материалы", model.MediaErrorText);
        Assert.Null(model.MediaEmptyText);

        api.ChatMessagesException = null;
        api.ChatMessages = new HubChatMessageList
        {
            Items = [Msg("m1", "c1", "https://ok.test", DateTimeOffset.UtcNow)],
        };
        await ((NativeAsyncCommand)model.RetryMediaCommand).ExecuteAsync(null);

        Assert.Null(model.MediaErrorText);
        var link = Assert.Single(model.PanelLinkItems);
        Assert.Equal("https://ok.test", link.Url);
    }

    // ---- Единый просмотрщик медиа (UI-026) ----

    private static HubChatMessage MediaMsg(
        string id,
        string attachmentId,
        string fileName,
        string mediaKind,
        long fileSize = 3)
    {
        return new HubChatMessage
        {
            Id = id,
            ConversationId = "c1",
            Kind = "text",
            CreatedAt = DateTimeOffset.UtcNow,
            Attachments =
            [
                new HubChatAttachment
                {
                    Id = attachmentId,
                    FileName = fileName,
                    MediaKind = mediaKind,
                    FileSize = fileSize,
                },
            ],
        };
    }

    private static async Task<ChatViewModel> LoadedChatAsync(
        FakeHubApiClient api, params HubChatMessage[] messages)
    {
        api.ChatConversations = new HubChatConversationList { Items = [Conv("c1")] };
        api.ChatMessages = new HubChatMessageList { Items = [.. messages] };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == messages.Length);
        return model;
    }

    private static void DeleteTempDownloads(params string[] names)
    {
        var directory = Path.Combine(Path.GetTempPath(), "hub-desktop", "attachments");
        foreach (var name in names)
        {
            try
            {
                var path = Path.Combine(directory, name);
                if (File.Exists(path))
                {
                    File.Delete(path);
                }
            }
            catch (IOException)
            {
            }
        }
    }

    [Fact]
    public async Task VideoAttachmentOpensEmbeddedViewerNotExternalApp()
    {
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        DeleteTempDownloads("m1-v1-кино.mp4");
        try
        {
            var model = await LoadedChatAsync(
                api, MediaMsg("m1", "v1", "кино.mp4", "video"));
            (HubChatAttachment Attachment, string? MessageId)? saved = null;
            model.AttachmentSaver = (attachment, messageId) =>
            {
                saved = (attachment, messageId);
                return Task.CompletedTask;
            };

            model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
            await WaitFor(() => model.MediaViewerIsVideo);

            // Встроенный просмотрщик, не внешнее приложение: файл в temp,
            // AttachmentSaver (оболочка ОС в тестах) не вызывался.
            Assert.True(model.IsMediaViewerOpen);
            Assert.True(model.MediaViewerIsVideo);
            Assert.False(model.MediaViewerIsImage);
            Assert.False(model.MediaViewerIsUnsupported);
            Assert.Equal("кино.mp4", model.MediaViewerTitle);
            var source = Assert.IsType<string>(model.MediaViewerMediaSource);
            Assert.True(File.Exists(source));
            Assert.Null(saved);
            Assert.Equal([("m1", "v1")], api.DownloadCalls.ToArray());
        }
        finally
        {
            DeleteTempDownloads("m1-v1-кино.mp4");
        }
    }

    [Fact]
    public async Task AudioAttachmentOpensPlaybackCardInViewer()
    {
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        DeleteTempDownloads("m1-au1-трек.mp3");
        try
        {
            var model = await LoadedChatAsync(
                api, MediaMsg("m1", "au1", "трек.mp3", "audio"));

            model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
            await WaitFor(() => model.MediaViewerIsAudio);

            Assert.True(model.IsMediaViewerOpen);
            Assert.True(model.MediaViewerIsAudio);
            Assert.False(model.MediaViewerIsVideo);
            Assert.NotNull(model.MediaViewerMediaSource);
            Assert.Equal([("m1", "au1")], api.DownloadCalls.ToArray());
        }
        finally
        {
            DeleteTempDownloads("m1-au1-трек.mp3");
        }
    }

    [Fact]
    public void AudioClassificationHonorsExplicitMediaKind()
    {
        // WEB-28 / web resolveAttachmentKind: явный media_kind выигрывает —
        // аудио «как файл» остаётся чипом документа, а не мини-плеером;
        // без kind старые записи распознаются по mime/расширению.
        var audio = new ChatAttachmentItemViewModel(new HubChatAttachment
        {
            Id = "a1",
            FileName = "voice.ogg",
            MimeType = "audio/ogg",
            MediaKind = "audio",
            DurationSeconds = 65,
        }, null);
        Assert.True(audio.IsAudio);
        Assert.False(audio.IsPlainFile);
        Assert.Equal("1:05", audio.DurationText);

        var asFile = new ChatAttachmentItemViewModel(new HubChatAttachment
        {
            Id = "a2",
            FileName = "voice.ogg",
            MimeType = "audio/ogg",
            MediaKind = "file",
        }, null);
        Assert.False(asFile.IsAudio);
        Assert.True(asFile.IsPlainFile);

        var legacy = new ChatAttachmentItemViewModel(new HubChatAttachment
        {
            Id = "a3",
            FileName = "voice.m4a",
            MimeType = "audio/mp4",
        }, null);
        Assert.True(legacy.IsAudio);
    }

    [Fact]
    public void SingleVideoRendersMediaTileNotFileChip()
    {
        // WEB-28 / web AttachmentCard video: одиночное видео — тёмная плитка
        // с плей-кнопкой и бейджем длительности, клик → просмотрщик.
        var video = new ChatAttachmentItemViewModel(new HubChatAttachment
        {
            Id = "v1",
            FileName = "кино.mp4",
            MimeType = "video/mp4",
            MediaKind = "video",
            DurationSeconds = 83,
        }, null);
        Assert.True(video.IsVideo);
        Assert.True(video.IsMediaTile);
        Assert.False(video.IsPlainFile);
        Assert.True(video.HasDurationBadge);
        Assert.Equal("1:23", video.DurationText);
    }

    [Fact]
    public async Task AudioChipPlaysInlineWithoutOpeningViewer()
    {
        // WEB-28 / web VoiceMessagePlayer: клик по аудио играет инлайн в
        // пузыре (play→pause→play), просмотрщик не открывается, temp-файл
        // переиспользуется без повторной сети.
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        DeleteTempDownloads("m1-au1-трек.mp3");
        try
        {
            var model = await LoadedChatAsync(
                api, MediaMsg("m1", "au1", "трек.mp3", "audio"));
            var item = model.Messages[0].AttachmentItems[0];
            Assert.True(item.IsAudio);

            item.PlayAudioCommand.Execute(null);
            await WaitFor(() => model.IsBubbleAudioPlaying);
            Assert.False(model.IsMediaViewerOpen);
            Assert.True(item.IsAudioPlaying);
            Assert.Same(item, model.BubbleAudioItem);
            Assert.NotNull(model.BubbleAudioSource);
            Assert.True(File.Exists(model.BubbleAudioSource));
            Assert.Equal([("m1", "au1")], api.DownloadCalls.ToArray());

            // Пауза на том же элементе — без новой загрузки.
            item.PlayAudioCommand.Execute(null);
            await WaitFor(() => !model.IsBubbleAudioPlaying);
            Assert.False(item.IsAudioPlaying);
            Assert.Single(api.DownloadCalls);

            // Повторный play — temp-файл уже на диске, сети нет.
            item.PlayAudioCommand.Execute(null);
            await WaitFor(() => model.IsBubbleAudioPlaying);
            Assert.Single(api.DownloadCalls);
        }
        finally
        {
            DeleteTempDownloads("m1-au1-трек.mp3");
        }
    }

    [Fact]
    public async Task SecondAudioStopsFirstPlayback()
    {
        // Один звук за раз (веб держит один audio-элемент на плеер, а фокус
        // второго плеера останавливает первый): старт второго аудио гасит
        // первый — кнопка обратно в play, прогресс сброшен.
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        DeleteTempDownloads("m1-a1-один.mp3", "m2-a2-два.mp3");
        try
        {
            var model = await LoadedChatAsync(
                api,
                MediaMsg("m1", "a1", "один.mp3", "audio"),
                MediaMsg("m2", "a2", "два.mp3", "audio"));
            var first = model.Messages.Single(m => m.Id == "m1").AttachmentItems[0];
            var second = model.Messages.Single(m => m.Id == "m2").AttachmentItems[0];

            first.PlayAudioCommand.Execute(null);
            await WaitFor(() => model.IsBubbleAudioPlaying);
            second.PlayAudioCommand.Execute(null);
            await WaitFor(() =>
                ReferenceEquals(model.BubbleAudioItem, second)
                && model.IsBubbleAudioPlaying);

            Assert.False(first.IsAudioPlaying);
            Assert.Equal(0, first.AudioProgress);
            Assert.True(second.IsAudioPlaying);
        }
        finally
        {
            DeleteTempDownloads("m1-a1-один.mp3", "m2-a2-два.mp3");
        }
    }

    [Fact]
    public async Task BubbleAudioStopsOnConversationSwitch()
    {
        // Играющий мини-плеер не должен звучать из другого диалога —
        // смена SelectedConversation останавливает воспроизведение.
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        DeleteTempDownloads("m1-au1-трек.mp3");
        try
        {
            api.ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            };
            api.ChatMessages = new HubChatMessageList
            {
                Items = [MediaMsg("m1", "au1", "трек.mp3", "audio")],
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            await model.LoadAsync();
            model.SelectedConversation = model.Conversations[0];
            await WaitFor(() => model.Messages.Count == 1);
            var item = model.Messages[0].AttachmentItems[0];

            item.PlayAudioCommand.Execute(null);
            await WaitFor(() => model.IsBubbleAudioPlaying);

            model.SelectedConversation = model.Conversations[1];
            Assert.False(model.IsBubbleAudioPlaying);
            Assert.Null(model.BubbleAudioSource);
            Assert.False(item.IsAudioPlaying);
            Assert.Equal(0, item.AudioProgress);
        }
        finally
        {
            DeleteTempDownloads("m1-au1-трек.mp3");
        }
    }

    [Fact]
    public async Task UnsupportedContainerShowsFallbackWithoutExternalLaunch()
    {
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        var model = await LoadedChatAsync(
            api, MediaMsg("m1", "v1", "кино.mkv", "video"));
        (HubChatAttachment Attachment, string? MessageId)? saved = null;
        model.AttachmentSaver = (attachment, messageId) =>
        {
            saved = (attachment, messageId);
            return Task.CompletedTask;
        };

        model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
        await WaitFor(() => model.MediaViewerIsUnsupported);

        // Контейнер вне списка MediaElement: понятный fallback, без сети и без
        // внешнего запуска — действия остаются у пользователя («Сохранить»/«Открыть»).
        Assert.True(model.IsMediaViewerOpen);
        Assert.False(model.MediaViewerIsVideo);
        Assert.Contains("кино.mkv", model.MediaViewerUnsupportedText);
        Assert.Null(model.MediaViewerMediaSource);
        Assert.Empty(api.DownloadCalls);
        Assert.Null(saved);
    }

    [Fact]
    public async Task DownloadFailureShowsFallbackAndBannerError()
    {
        var api = new FakeHubApiClient
        {
            DownloadException = new InvalidOperationException("сеть недоступна"),
        };
        var model = await LoadedChatAsync(
            api, MediaMsg("m1", "v1", "кино.mp4", "video"));

        model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
        await WaitFor(() => model.MediaViewerIsUnsupported);

        Assert.Contains("недоступен", model.MediaViewerUnsupportedText);
        Assert.NotNull(model.BannerErrorText);
        Assert.Null(model.MediaViewerMediaSource);
    }

    [Fact]
    public async Task MediaViewerNavigatesAcrossFeedAttachments()
    {
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        DeleteTempDownloads("m1-v1-первое.mp4", "m2-au1-второе.mp3");
        try
        {
            var model = await LoadedChatAsync(
                api,
                MediaMsg("m1", "v1", "первое.mp4", "video"),
                MediaMsg("m2", "au1", "второе.mp3", "audio"));

            model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
            await WaitFor(() => model.MediaViewerIsVideo);

            Assert.Equal("1 из 2", model.MediaViewerCounterText);
            Assert.False(model.MediaViewerCanGoBack);
            Assert.True(model.MediaViewerCanGoForward);

            model.MediaViewerNextCommand.Execute(null);
            await WaitFor(() => model.MediaViewerIsAudio);

            Assert.Equal("второе.mp3", model.MediaViewerTitle);
            Assert.Equal("2 из 2", model.MediaViewerCounterText);
            Assert.True(model.MediaViewerCanGoBack);
            Assert.False(model.MediaViewerCanGoForward);

            model.MediaViewerPrevCommand.Execute(null);
            await WaitFor(() => model.MediaViewerIsVideo);
            Assert.Equal("первое.mp4", model.MediaViewerTitle);
        }
        finally
        {
            DeleteTempDownloads("m1-v1-первое.mp4", "m2-au1-второе.mp3");
        }
    }

    [Fact]
    public async Task ClosingViewerStopsPlaybackSourceAndResetsState()
    {
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        try
        {
            var model = await LoadedChatAsync(
                api, MediaMsg("m1", "v1", "кино.mp4", "video"));

            model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
            await WaitFor(() => model.MediaViewerIsVideo);
            Assert.NotNull(model.MediaViewerMediaSource);

            model.CloseMediaViewerCommand.Execute(null);

            // Источник обнуляется: view получает null и останавливает
            // MediaElement — звук не течёт после закрытия (UI-026).
            Assert.False(model.IsMediaViewerOpen);
            Assert.Null(model.MediaViewerMediaSource);
            Assert.False(model.MediaViewerIsVideo);
        }
        finally
        {
            DeleteTempDownloads("m1-v1-кино.mp4");
        }
    }

    [Fact]
    public async Task SaveFromViewerDownloadsFileAndReportsStatus()
    {
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        try
        {
            var model = await LoadedChatAsync(
                api, MediaMsg("m1", "v1", "кино.mp4", "video"));

            model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
            await WaitFor(() => model.MediaViewerIsVideo);
            var callsAfterOpen = api.DownloadCalls.Count;

            model.SaveMediaViewerCommand.Execute(null);
            await WaitFor(() => model.MediaViewerStatusText is not null);

            Assert.StartsWith("Сохранено:", model.MediaViewerStatusText);
            // Файл уже лежит в temp с тем же размером — повторной сети нет.
            Assert.Equal(callsAfterOpen, api.DownloadCalls.Count);
        }
        finally
        {
            DeleteTempDownloads("m1-v1-кино.mp4");
        }
    }

    [Fact]
    public async Task ConcurrentOpensShareSingleDownloadTask()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var api = new FakeHubApiClient
        {
            DownloadBytes = [1, 2, 3],
            DownloadGate = () => gate.Task,
        };
        DeleteTempDownloads("m1-v1-кино.mp4");
        try
        {
            var model = await LoadedChatAsync(
                api, MediaMsg("m1", "v1", "кино.mp4", "video"));

            // Первая загрузка встала на gate; «Сохранить» того же файла
            // делит задачу, а не стартует второй запрос.
            model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
            await WaitFor(() => api.DownloadCalls.Count == 1);
            model.SaveMediaViewerCommand.Execute(null);
            await Task.Delay(50);
            gate.SetResult();

            await WaitFor(() => model.MediaViewerIsVideo);
            await WaitFor(() => model.MediaViewerStatusText is not null);
            Assert.Single(api.DownloadCalls);
        }
        finally
        {
            gate.TrySetResult();
            DeleteTempDownloads("m1-v1-кино.mp4");
        }
    }

    [Fact]
    public async Task GalleryTileOpensSameViewerWithPaging()
    {
        var api = new FakeHubApiClient
        {
            DownloadBytes = [1, 2, 3],
            ConversationAttachmentsFactory = (_, kind, cursor) =>
            {
                if (kind != "video")
                {
                    return new HubChatConversationAttachmentPage { Items = [] };
                }

                return cursor is null
                    ? new HubChatConversationAttachmentPage
                    {
                        Items =
                        [
                            new HubChatConversationAttachmentItem
                            {
                                Id = "v2",
                                MessageId = "m2",
                                MediaKind = "video",
                                FileName = "новое.mp4",
                                FileSize = 3,
                            },
                        ],
                        HasMore = true,
                        NextBeforeAttachmentId = "cur-2",
                    }
                    : new HubChatConversationAttachmentPage
                    {
                        Items =
                        [
                            new HubChatConversationAttachmentItem
                            {
                                Id = "v1",
                                MessageId = "m1",
                                MediaKind = "video",
                                FileName = "старое.mp4",
                                FileSize = 3,
                            },
                        ],
                    };
            },
        };
        DeleteTempDownloads("m2-v2-новое.mp4", "m1-v1-старое.mp4");
        try
        {
            var model = await LoadedChatAsync(api);
            await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
            await WaitFor(() => model.MediaItems.Count == 1);
            var tile = Assert.Single(model.MediaItems);
            (HubChatAttachment Attachment, string? MessageId)? saved = null;
            model.AttachmentSaver = (attachment, messageId) =>
            {
                saved = (attachment, messageId);
                return Task.CompletedTask;
            };

            tile.OpenCommand.Execute(null);
            await WaitFor(() => model.MediaViewerIsVideo);

            // Та же модалка, что у ленты: видео плитки играется встроенно,
            // без скачивания-в-оболочку.
            Assert.True(model.IsMediaViewerOpen);
            Assert.Equal("новое.mp4", model.MediaViewerTitle);
            Assert.Null(saved);

            // Последний загруженный элемент + HasMore: «вперёд» дотягивает
            // следующую страницу галереи, а не глохнет.
            Assert.True(model.MediaViewerCanGoForward);
            model.MediaViewerNextCommand.Execute(null);
            await WaitFor(() => model.MediaViewerTitle == "старое.mp4");
            Assert.Equal("2 из 2", model.MediaViewerCounterText);
            Assert.False(model.MediaViewerCanGoForward);
        }
        finally
        {
            DeleteTempDownloads("m2-v2-новое.mp4", "m1-v1-старое.mp4");
        }
    }

    [Fact]
    public async Task GalleryPhotosPageInViewerAndUnreadablePhotoShowsFallback()
    {
        var api = new FakeHubApiClient
        {
            ImageDownloadBytesFactory = path => path.Contains("/p2/", StringComparison.Ordinal)
                ? TestImageBytes.Png1X1
                : [1, 2, 3],
            ConversationAttachmentsFactory = (_, kind, cursor) => kind != "image"
                ? new HubChatConversationAttachmentPage { Items = [] }
                : new HubChatConversationAttachmentPage
                {
                    Items =
                    [
                        new HubChatConversationAttachmentItem
                        {
                            Id = cursor is null ? "p2" : "p1",
                            MessageId = cursor is null ? "m2" : "m1",
                            MediaKind = "image",
                            FileName = cursor is null ? "новое.png" : "старое.png",
                        },
                    ],
                    HasMore = cursor is null,
                    NextBeforeAttachmentId = cursor is null ? "p2" : null,
                },
        };
        var model = await LoadedChatAsync(api);
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        Assert.Single(model.MediaItems).OpenCommand.Execute(null);
        await WaitFor(() => model.MediaViewerImage is not null);
        Assert.True(model.IsMediaViewerOpen);
        Assert.Equal("новое.png", model.MediaViewerTitle);

        Assert.True(model.MediaViewerCanGoForward);
        model.MediaViewerNextCommand.Execute(null);
        await WaitFor(() => model.MediaViewerTitle == "старое.png" && !model.IsMediaViewerLoading);
        Assert.Equal("2 из 2", model.MediaViewerCounterText);
        Assert.True(model.MediaViewerIsUnsupported);
        Assert.Contains("старое.png", model.MediaViewerUnsupportedText);
        Assert.False(model.MediaViewerCanGoForward);

        model.MediaViewerPrevCommand.Execute(null);
        await WaitFor(() => model.MediaViewerImage is not null);
        Assert.Equal("новое.png", model.MediaViewerTitle);
        Assert.False(model.MediaViewerIsUnsupported);
        Assert.Empty(api.DownloadCalls);
    }

    /// WEB-105: лента миниатюр — прямой выбор непоследовательного кадра,
    /// активная миниатюра синхронизирована со стрелками и счётчиком; при одном
    /// элементе лента скрыта.
    [Fact]
    public async Task MediaViewerFilmstripSelectsFrameDirectly()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    new HubChatMessage
                    {
                        Id = "m1",
                        ConversationId = "c1",
                        Kind = "text",
                        Body = "фото",
                        CreatedAt = DateTimeOffset.UtcNow,
                        Attachments =
                        [
                            new HubChatAttachment
                            {
                                Id = "a1", Kind = "image", FileName = "первое.png",
                                MimeType = "image/png",
                            },
                            new HubChatAttachment
                            {
                                Id = "a2", Kind = "image", FileName = "второе.png",
                                MimeType = "image/png",
                            },
                            new HubChatAttachment
                            {
                                Id = "a3", Kind = "image", FileName = "третье.png",
                                MimeType = "image/png",
                            },
                        ],
                    },
                ],
            },
            ImageDownloadBytesFactory = _ => TestImageBytes.Png1X1,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        // Открываем по второму вложению — лента из трёх, активна вторая.
        model.Messages[0].AttachmentItems[1].OpenCommand.Execute(null);
        await WaitFor(() => model.MediaViewerTitle == "второе.png");
        Assert.True(model.MediaViewerFilmstripVisible);
        Assert.Equal(3, model.MediaViewerFilmstrip.Count);
        Assert.False(model.MediaViewerFilmstrip[0].IsActive);
        Assert.True(model.MediaViewerFilmstrip[1].IsActive);

        // Прямой выбор непоследовательного кадра: 2 → 0.
        model.SelectMediaViewerIndexCommand.Execute(0);
        await WaitFor(() => model.MediaViewerTitle == "первое.png");
        Assert.Equal("1 из 3", model.MediaViewerCounterText);
        Assert.True(model.MediaViewerFilmstrip[0].IsActive);
        Assert.False(model.MediaViewerFilmstrip[1].IsActive);

        // Стрелка двигает и активную миниатюру.
        model.MediaViewerNextCommand.Execute(null);
        await WaitFor(() => model.MediaViewerTitle == "второе.png");
        Assert.True(model.MediaViewerFilmstrip[1].IsActive);
    }

    /// WEB-106: инфо-строки карточки — корпоративная почта/телефон собеседника
    /// копируются по команде; пустые поля строк не дают, чужие данные не
    /// раскрываются (команда без значения молчит).
    [Fact]
    public async Task PeerCardCopiesCorporateEmailAndPhone()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    new HubChatConversation
                    {
                        Id = "c1",
                        Kind = "direct",
                        Title = "Иванов",
                        LastMessageAt = DateTimeOffset.UtcNow,
                        DirectPeer = new HubChatUser
                        {
                            Id = 9,
                            Username = "ivanov",
                            FullName = "Иванов И.И.",
                            CorporateEmail = "ivanov@corp.local",
                            CorporatePhone = "+7 900 111-22-33",
                        },
                    },
                ],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        string? copied = null;
        model.ClipboardSetter = text => copied = text;
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        var peer = model.SelectedConversation!;
        Assert.Equal("ivanov@corp.local", peer.PeerCorporateEmail);
        Assert.Equal("+7 900 111-22-33", peer.PeerCorporatePhone);

        model.CopyPeerInfoCommand.Execute("email");
        Assert.Equal("ivanov@corp.local", copied);
        Assert.Equal("email", model.CopiedPeerInfoField);

        model.CopyPeerInfoCommand.Execute("phone");
        Assert.Equal("+7 900 111-22-33", copied);
        Assert.Equal("phone", model.CopiedPeerInfoField);
    }

    /// WEB-106: без корпоративных полей копировать нечего — команда молчит,
    /// буфер не трогается.
    [Fact]
    public async Task PeerCardCopySilentWithoutCorporateFields()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        var touched = false;
        model.ClipboardSetter = _ => touched = true;
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.Null(model.SelectedConversation!.PeerCorporateEmail);
        Assert.Null(model.SelectedConversation.PeerCorporatePhone);
        model.CopyPeerInfoCommand.Execute("email");
        model.CopyPeerInfoCommand.Execute("phone");
        Assert.False(touched);
        Assert.Null(model.CopiedPeerInfoField);
    }

    /// WEB-76: миниатюра (preview_url) падает, но исходник доступен — плитка
    /// получает картинку через /file; постоянно падающая миниатюра не вызывает
    /// шквал запросов (одна попытка + кэш лоадера).
    [Fact]
    public async Task BrokenThumbnailFallsBackToOriginalWithoutStorm()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    new HubChatMessage
                    {
                        Id = "m1",
                        ConversationId = "c1",
                        Kind = "text",
                        Body = "фото",
                        CreatedAt = DateTimeOffset.UtcNow,
                        Attachments =
                        [
                            new HubChatAttachment
                            {
                                Id = "a1", Kind = "image", FileName = "фото.png",
                                MimeType = "image/png",
                                PreviewUrl = "chat/previews/a1",
                            },
                        ],
                    },
                ],
            },
            // preview_url отдаёт мусор, исходник — валидный PNG.
            ImageDownloadBytesFactory = path => path.Contains("previews", StringComparison.Ordinal)
                ? [1, 2, 3]
                : TestImageBytes.Png1X1,
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var attachment = model.Messages[0].AttachmentItems[0];
        await WaitFor(() => attachment.Preview is not null);

        var calls = api.ImageDownloadCalls;
        Assert.Single(calls, c => c.Contains("previews", StringComparison.Ordinal));
        Assert.Contains(calls, c => c.EndsWith("/file", StringComparison.Ordinal));
        Assert.True(calls.FindIndex(c => c.Contains("previews", StringComparison.Ordinal))
            < calls.FindIndex(c => c.EndsWith("/file", StringComparison.Ordinal)));
    }

    /// WEB-93: удаление вложения другим клиентом — плитка галереи исчезает,
    /// в открытом просмотрщике текущий кадр заменяется соседним, а при опустении
    /// списка просмотрщик закрывается (ничего «живого» из кэша не остаётся).
    [Fact]
    public async Task ExternalDeleteRemovesGalleryTileAndViewerEntry()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    new HubChatMessage
                    {
                        Id = "m1", ConversationId = "c1", Kind = "text",
                        CreatedAt = DateTimeOffset.UtcNow,
                        Attachments =
                        [
                            new HubChatAttachment
                            {
                                Id = "a1", Kind = "image", FileName = "один.png",
                                MimeType = "image/png",
                            },
                        ],
                    },
                    new HubChatMessage
                    {
                        Id = "m2", ConversationId = "c1", Kind = "text",
                        CreatedAt = DateTimeOffset.UtcNow.AddMinutes(1),
                        Attachments =
                        [
                            new HubChatAttachment
                            {
                                Id = "a2", Kind = "image", FileName = "два.png",
                                MimeType = "image/png",
                            },
                        ],
                    },
                ],
            },
            ImageDownloadBytesFactory = _ => TestImageBytes.Png1X1,
            ConversationAttachmentsFactory = (_, kind, _) => kind != "image"
                ? new HubChatConversationAttachmentPage { Items = [] }
                : new HubChatConversationAttachmentPage
                {
                    Items =
                    [
                        new HubChatConversationAttachmentItem
                        {
                            Id = "a2", MessageId = "m2", MediaKind = "image",
                            FileName = "два.png",
                        },
                        new HubChatConversationAttachmentItem
                        {
                            Id = "a1", MessageId = "m1", MediaKind = "image",
                            FileName = "один.png",
                        },
                    ],
                },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 2);

        // Галерея открыта — обе плитки; просмотрщик открыт на втором кадре.
        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        await WaitFor(() => model.MediaItems.Count == 2);
        model.Messages[1].AttachmentItems[0].OpenCommand.Execute(null);
        await WaitFor(() => model.MediaViewerTitle == "два.png");
        Assert.Equal("2 из 2", model.MediaViewerCounterText);

        // Чужое удаление не-текущего кадра: кадр тот же, счётчик скрыт
        // (виден только при >1 элементов), лента пересчитана.
        realtime.RaiseEvent("chat.message.deleted", """{"message_id":"m1","conversation_id":"c1"}""");
        await WaitFor(() => model.MediaViewerFilmstrip.Count == 1);
        Assert.Equal("два.png", model.MediaViewerTitle);
        Assert.Null(model.MediaViewerCounterText);
        Assert.Single(model.MediaItems);

        // Чужое удаление текущего — список опустел → просмотрщик закрывается.
        realtime.RaiseEvent("chat.message.deleted", """{"message_id":"m2","conversation_id":"c1"}""");
        await WaitFor(() => !model.IsMediaViewerOpen);
        Assert.Empty(model.MediaViewerFilmstrip);
        Assert.Empty(model.MediaItems);
    }

    /// WEB-94: кэш вкладок чистится по удалённому сообщению — плитка не
    /// возвращается при смене вкладки, строки «Ссылок» исчезают, потоки
    /// остальных вкладок не перезагружаются.
    [Fact]
    public async Task ExternalDeletePurgesPanelCachesAcrossTabs()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    new HubChatMessage
                    {
                        Id = "m1", ConversationId = "c1", Kind = "text",
                        Body = "смотри https://example.com/doc",
                        CreatedAt = DateTimeOffset.UtcNow,
                        Attachments =
                        [
                            new HubChatAttachment
                            {
                                Id = "a1", Kind = "image", FileName = "один.png",
                                MimeType = "image/png",
                            },
                        ],
                    },
                    new HubChatMessage
                    {
                        Id = "m2", ConversationId = "c1", Kind = "text",
                        CreatedAt = DateTimeOffset.UtcNow.AddMinutes(1),
                        Attachments =
                        [
                            new HubChatAttachment
                            {
                                Id = "a2", Kind = "image", FileName = "два.png",
                                MimeType = "image/png",
                            },
                            new HubChatAttachment
                            {
                                Id = "f1", Kind = "file", FileName = "отчёт.pdf",
                                MimeType = "application/pdf",
                            },
                        ],
                    },
                ],
            },
            ConversationAttachmentsFactory = (_, kind, _) => kind switch
            {
                "image" => new HubChatConversationAttachmentPage
                {
                    Items =
                    [
                        new HubChatConversationAttachmentItem
                        {
                            Id = "a2", MessageId = "m2", MediaKind = "image",
                            FileName = "два.png",
                        },
                        new HubChatConversationAttachmentItem
                        {
                            Id = "a1", MessageId = "m1", MediaKind = "image",
                            FileName = "один.png",
                        },
                    ],
                },
                "file" => new HubChatConversationAttachmentPage
                {
                    Items =
                    [
                        new HubChatConversationAttachmentItem
                        {
                            Id = "f1", MessageId = "m2", Kind = "file",
                            FileName = "отчёт.pdf",
                        },
                    ],
                },
                _ => new HubChatConversationAttachmentPage { Items = [] },
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 2);

        await ((NativeAsyncCommand)model.ToggleMediaPanelCommand).ExecuteAsync(null);
        await WaitFor(() => model.MediaItems.Count == 2);
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("link");
        await WaitFor(() => model.PanelLinkItems.Count == 1);
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("file");
        await WaitFor(() => model.MediaItems.Count == 1);
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("media");
        await WaitFor(() => model.MediaItems.Count == 2);
        var imageCalls = api.ConversationAttachmentCalls.Count(c => c.Kind == "image");

        realtime.RaiseEvent("chat.message.deleted", """{"message_id":"m1","conversation_id":"c1"}""");
        await WaitFor(() => model.MediaItems.Count == 1);
        Assert.Equal("m2", model.MediaItems[0].MessageId);
        Assert.Empty(model.PanelLinkItems);

        // Смена вкладки не воскрешает удалённую плитку и не перезагружает потоки.
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("file");
        await WaitFor(() => model.MediaItems.Count == 1);
        await ((NativeAsyncCommand)model.SelectMediaTabCommand).ExecuteAsync("media");
        Assert.Single(model.MediaItems);
        Assert.Equal(imageCalls, api.ConversationAttachmentCalls.Count(c => c.Kind == "image"));
    }

    /// WEB-73: два вложения с одинаковым именем из разных сообщений не
    /// смешиваются — запросы идут по своим (message, attachment) id, а
    /// temp-пути различны; Unicode-имя сохраняется в имени temp-файла.
    [Fact]
    public async Task SameNamedAttachmentsKeepDistinctIdsAndTempPaths()
    {
        var api = new FakeHubApiClient { DownloadBytes = [1, 2, 3] };
        DeleteTempDownloads("m1-v1-кино.mp4", "m2-v2-кино.mp4");
        try
        {
            var model = await LoadedChatAsync(
                api,
                new HubChatMessage
                {
                    Id = "m1", ConversationId = "c1", Kind = "text",
                    CreatedAt = DateTimeOffset.UtcNow,
                    Attachments =
                    [
                        new HubChatAttachment
                        {
                            Id = "a1", Kind = "file", FileName = "отчёт.pdf",
                            MimeType = "application/pdf",
                        },
                        new HubChatAttachment
                        {
                            Id = "v1", Kind = "video", MediaKind = "video",
                            FileName = "кино.mp4", MimeType = "video/mp4",
                        },
                    ],
                },
                new HubChatMessage
                {
                    Id = "m2", ConversationId = "c1", Kind = "text",
                    CreatedAt = DateTimeOffset.UtcNow.AddMinutes(1),
                    Attachments =
                    [
                        new HubChatAttachment
                        {
                            Id = "a2", Kind = "file", FileName = "отчёт.pdf",
                            MimeType = "application/pdf",
                        },
                        new HubChatAttachment
                        {
                            Id = "v2", Kind = "video", MediaKind = "video",
                            FileName = "кино.mp4", MimeType = "video/mp4",
                        },
                    ],
                });
            var saved = new List<(HubChatAttachment Attachment, string? MessageId)>();
            model.AttachmentSaver = (attachment, messageId) =>
            {
                saved.Add((attachment, messageId));
                return Task.CompletedTask;
            };

            // Одинаковые имена файловых чипов — сейвер получает свои id.
            model.Messages[0].AttachmentItems[0].OpenCommand.Execute(null);
            model.Messages[1].AttachmentItems[0].OpenCommand.Execute(null);
            Assert.Equal([("a1", "m1"), ("a2", "m2")],
                saved.Select(s => (s.Attachment.Id, s.MessageId)).ToArray());

            // Одноимённые видео — temp-пути различны по (message, attachment) id.
            model.Messages[0].AttachmentItems[1].OpenCommand.Execute(null);
            await WaitFor(() => model.MediaViewerIsVideo && model.MediaViewerTitle == "кино.mp4");
            model.Messages[1].AttachmentItems[1].OpenCommand.Execute(null);
            await WaitFor(() => api.DownloadCalls.Count == 2);

            Assert.Equal([("m1", "v1"), ("m2", "v2")], api.DownloadCalls.ToArray());
            var directory = Path.Combine(Path.GetTempPath(), "hub-desktop", "attachments");
            Assert.True(File.Exists(Path.Combine(directory, "m1-v1-кино.mp4")));
            Assert.True(File.Exists(Path.Combine(directory, "m2-v2-кино.mp4")));
        }
        finally
        {
            DeleteTempDownloads("m1-v1-кино.mp4", "m2-v2-кино.mp4");
        }
    }

    // ---- Экспорт истории диалога ----

    [Fact]
    public async Task ExportConversationStreamsBodyToPickedFile()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ExportBytes = "История диалога"u8.ToArray(),
            ExportResult = new HubChatExportResult { FileName = "chat.json", MessagesCount = 3 },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        var path = Path.Combine(
            Path.GetTempPath(), "hub-export-" + Guid.NewGuid().ToString("N") + ".json");
        model.ExportTargetPicker = _ => new ChatExportTarget(path, "json");
        try
        {
            var item = model.Conversations[0];
            Assert.True(item.CanExportHistory);

            item.ExportHistoryCommand.Execute(null);
            await WaitFor(() => api.ExportCalls.Count == 1);
            await WaitFor(() => model.UploadStatusText == "Экспортировано 3 сообщений.");

            Assert.Equal(("c1", "json"), api.ExportCalls[0]);
            Assert.Equal("История диалога"u8.ToArray(), await File.ReadAllBytesAsync(path));
            Assert.Null(model.BannerErrorText);
        }
        finally
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
    }

    [Fact]
    public async Task ExportCancelledPickerDoesNotCallApi()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.ExportTargetPicker = _ => null; // Отмена SaveFileDialog.

        model.Conversations[0].ExportHistoryCommand.Execute(null);
        await Task.Delay(100);

        Assert.Empty(api.ExportCalls);
        Assert.Null(model.UploadStatusText);
    }

    /// WEB-97: сбой стрима не оставляет «готового» неполного файла — пишется
    /// .part и удаляется; целевой путь (в т.ч. Unicode) не трогается.
    [Fact]
    public async Task ExportFailureLeavesNoPartialFileAtTarget()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ExportException = new IOException("сбой стрима на середине"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        var path = Path.Combine(
            Path.GetTempPath(), "hub-export-отчёт-" + Guid.NewGuid().ToString("N") + ".txt");
        var partial = path + ".part";
        // Занятый целевой файл имитирует уже существующий: сбой не должен
        // его испортить — запись идёт в .part.
        await File.WriteAllTextAsync(path, "старое содержимое");
        model.ExportTargetPicker = _ => new ChatExportTarget(path, "txt");
        try
        {
            model.Conversations[0].ExportHistoryCommand.Execute(null);
            await WaitFor(() => model.BannerErrorText is not null);

            Assert.Equal("старое содержимое", await File.ReadAllTextAsync(path));
            Assert.False(File.Exists(partial));
            Assert.Null(model.UploadStatusText);
        }
        finally
        {
            File.Delete(path);
            File.Delete(partial);
        }
    }

    [Fact]
    public async Task ExportMenuRespectsGroupRole()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("c1"), // direct — экспорт доступен любому участнику
                    Conv("g1", kind: "group") with { ViewerMemberRole = "member" },
                    Conv("g2", kind: "group") with { ViewerMemberRole = "moderator" },
                ],
            },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        // Группы живут на вкладке «Беседы», direct — в «Личные».
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        Assert.False(model.Conversations.First(c => c.Id == "g1").CanExportHistory);
        Assert.True(model.Conversations.First(c => c.Id == "g2").CanExportHistory);

        model.ActiveFolderKey = ChatViewModel.PersonalFolderKey;
        Assert.True(model.Conversations.First(c => c.Id == "c1").CanExportHistory);
    }

    // ---- Передача владения группой ----

    [Fact]
    public async Task TransferOwnershipCallsApiAndUnlocksLeaveForFormerOwner()
    {
        var api = MembersApiFixture("owner");
        // Ответ ownership: viewer перестал быть владельцем, Иван — новый owner.
        api.TransferOwnershipResult = api.ConversationDetailResult! with
        {
            ViewerMemberRole = "moderator",
            Members =
            [
                new HubChatMember
                {
                    User = new HubChatUser { Id = 7, FullName = "Я" },
                    MemberRole = "moderator",
                },
                new HubChatMember
                {
                    User = new HubChatUser { Id = 42, FullName = "Иван Иванов" },
                    MemberRole = "owner",
                },
                new HubChatMember
                {
                    User = new HubChatUser { Id = 43, FullName = "Анна Петрова" },
                    MemberRole = "moderator",
                },
            ],
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        var group = model.Conversations[0];
        Assert.False(group.CanLeaveGroup); // владельцу сначала нужен приёмник
        var ivan = Assert.Single(model.GroupMembers, m => m.UserId == 42);
        var anna = Assert.Single(model.GroupMembers, m => m.UserId == 43);
        var me = Assert.Single(model.GroupMembers, m => m.UserId == 7);
        Assert.True(ivan.CanTransferOwnership);
        Assert.True(anna.CanTransferOwnership); // moderator — тоже приёмник
        Assert.False(me.CanTransferOwnership); // себе передать нельзя

        ivan.TransferOwnershipCommand.Execute(null);
        await WaitFor(() => api.TransferOwnershipCalls.Count == 1);
        await WaitFor(() => group.CanLeaveGroup);

        // POST /conversations/g1/ownership {owner_user_id: 42}.
        Assert.Equal(("g1", 42), api.TransferOwnershipCalls[0]);
        // Свежий detail применён к строке списка: роль viewer сменилась → «Покинуть» открыт.
        Assert.Equal("moderator", group.ViewerMemberRole);
        Assert.True(group.CanLeaveGroup);
        // Панель перерисована из ответа: Иван — владелец, передача закрыта для всех.
        Assert.Equal("Владелец", Assert.Single(model.GroupMembers, m => m.UserId == 42).RoleText);
        Assert.DoesNotContain(model.GroupMembers, m => m.CanTransferOwnership);
    }

    [Fact]
    public async Task TransferOwnershipForMemberViewerIsHidden()
    {
        var api = MembersApiFixture("member");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        Assert.DoesNotContain(model.GroupMembers, m => m.CanTransferOwnership);
        Assert.Empty(api.TransferOwnershipCalls);
    }

    // ---- Роли и ограничения участников ----

    [Fact]
    public async Task PromoteMemberCallsApiAndRefreshesRow()
    {
        var api = MembersApiFixture("owner");
        api.MemberRoleResult = api.ConversationDetailResult! with
        {
            Members =
            [
                new HubChatMember
                {
                    User = new HubChatUser { Id = 7, FullName = "Я" },
                    MemberRole = "owner",
                },
                new HubChatMember
                {
                    User = new HubChatUser { Id = 42, FullName = "Иван Иванов" },
                    MemberRole = "moderator",
                },
                new HubChatMember
                {
                    User = new HubChatUser { Id = 43, FullName = "Анна Петрова" },
                    MemberRole = "moderator",
                },
            ],
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        var ivan = Assert.Single(model.GroupMembers, m => m.UserId == 42);
        var anna = Assert.Single(model.GroupMembers, m => m.UserId == 43);
        var me = Assert.Single(model.GroupMembers, m => m.UserId == 7);
        Assert.True(ivan.CanPromote);
        Assert.False(ivan.CanDemote);
        Assert.True(anna.CanDemote);   // owner может снять moderator'а
        Assert.False(anna.CanPromote);
        Assert.False(me.CanPromote); // себя менять нельзя

        ivan.PromoteCommand.Execute(null);
        await WaitFor(() => api.MemberRoleCalls.Count == 1);

        // PATCH members/42/role {member_role: "moderator"} → свежий detail в панель.
        Assert.Equal(("g1", 42, "moderator"), api.MemberRoleCalls[0]);
        Assert.Equal("Модератор", Assert.Single(model.GroupMembers, m => m.UserId == 42).RoleText);
    }

    [Fact]
    public async Task RoleCommandsHiddenForModeratorViewer()
    {
        var api = MembersApiFixture("moderator");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        Assert.True(model.CanManageGroupMembers);
        Assert.False(model.CanManageGroupOwners); // роли — привилегия владельца
        Assert.DoesNotContain(model.GroupMembers, m => m.CanPromote || m.CanDemote);
        Assert.Empty(api.MemberRoleCalls);
    }

    [Fact]
    public async Task RestrictMemberCallsApiWithDuration()
    {
        var api = MembersApiFixture("owner");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        var ivan = Assert.Single(model.GroupMembers, m => m.UserId == 42);
        Assert.True(ivan.CanRestrict);

        ivan.RestrictCommand.Execute("3600");
        await WaitFor(() => api.RestrictMemberCalls.Count == 1);

        Assert.Equal(("g1", 42, (int?)3600), api.RestrictMemberCalls[0]);
    }

    [Fact]
    public async Task LiftRestrictionCallsDeleteEndpoint()
    {
        var api = MembersApiFixture("owner");
        api.ConversationDetailResult = api.ConversationDetailResult! with
        {
            Members =
            [
                new HubChatMember
                {
                    User = new HubChatUser { Id = 7, FullName = "Я" },
                    MemberRole = "owner",
                },
                new HubChatMember
                {
                    User = new HubChatUser { Id = 42, FullName = "Иван Иванов" },
                    MemberRole = "member",
                    IsRestricted = true,
                },
            ],
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        var ivan = Assert.Single(model.GroupMembers, m => m.UserId == 42);
        Assert.True(ivan.IsRestricted);
        Assert.Equal("ограничен", ivan.RestrictedText);

        ivan.LiftRestrictionCommand.Execute(null);
        await WaitFor(() => api.LiftRestrictionCalls.Count == 1);

        Assert.Equal(("g1", 42), api.LiftRestrictionCalls[0]);
    }

    [Fact]
    public async Task MemberViewerHasNoModerationActions()
    {
        var api = MembersApiFixture("member");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        // Fail-closed: у обычного участника нет ни одного действия модерации.
        Assert.DoesNotContain(model.GroupMembers, m => m.HasModerationActions);
        Assert.Empty(api.MemberRoleCalls);
        Assert.Empty(api.RestrictMemberCalls);
        Assert.Empty(api.LiftRestrictionCalls);
    }

    [Fact]
    public async Task MemberRoleFailureShowsBanner()
    {
        var api = MembersApiFixture("owner");
        api.MemberRoleException = new HubApiException(HubApiErrorKind.Transport, "down");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        model.GroupMembers.Single(m => m.UserId == 42).PromoteCommand.Execute(null);
        await WaitFor(() => model.HasBannerError);
    }

    [Fact]
    public async Task RestrictMemberFailureLeavesNoFalseStatus()
    {
        var api = MembersApiFixture("owner");
        api.RestrictMemberException = new HubApiException(HubApiErrorKind.Transport, "down");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleMembersPanelCommand).ExecuteAsync(null);

        var ivan = Assert.Single(model.GroupMembers, m => m.UserId == 42);
        ivan.RestrictCommand.Execute("3600");
        await WaitFor(() => model.HasBannerError);

        // Отказ не оставляет ложного статуса: без detail от сервера
        // строка остаётся неограниченной (нет оптимистичной мутации).
        Assert.False(ivan.IsRestricted);
        Assert.Null(ivan.RestrictedText);
    }

    // ---- Заявки на вступление ----

    /// <summary>Открывает настройки группы (owner) — там живут заявки/жалобы/ссылка.</summary>
    private static async Task<ChatViewModel> OpenGroupSettingsAsync(FakeHubApiClient api)
    {
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleGroupSettingsCommand).ExecuteAsync(null);
        Assert.True(model.IsGroupSettingsOpen);
        Assert.True(model.CanManageGroupMembers);
        return model;
    }

    [Fact]
    public async Task JoinRequestsPanelListsAndApproveRemovesRow()
    {
        var api = MembersApiFixture("owner");
        api.JoinRequestsResult = new HubChatJoinRequestList
        {
            Items =
            [
                new HubChatJoinRequestItem
                {
                    Id = 11,
                    UserId = 55,
                    UserName = "Пётр Заявителев",
                    CreatedAt = DateTimeOffset.UtcNow,
                },
                new HubChatJoinRequestItem
                {
                    Id = 12,
                    UserId = 56,
                    UserName = "Анна Просителева",
                },
            ],
            OpenCount = 2,
            ApprovalRequired = true,
        };
        var model = await OpenGroupSettingsAsync(api);
        await ((NativeAsyncCommand)model.ToggleJoinRequestsPanelCommand).ExecuteAsync(null);

        Assert.True(model.IsJoinRequestsPanelOpen);
        Assert.Equal(2, model.JoinRequests.Count);
        Assert.True(model.IsJoinApprovalRequired); // режим пришёл из списка, без записи
        Assert.Empty(api.JoinApprovalCalls);
        Assert.Equal("2", model.JoinRequestsBadgeText);

        model.JoinRequests[0].ApproveCommand.Execute(null);
        await WaitFor(() => api.JoinRequestDecisionCalls.Count == 1);

        Assert.Equal(("g1", 11L, "approve"), api.JoinRequestDecisionCalls[0]);
        Assert.Single(model.JoinRequests); // решённая строка убрана
        Assert.Equal(56, model.JoinRequests[0].UserId);
    }

    /// WEB-92: второй модератор решил соседнюю заявку, пока панель открыта —
    /// после моего решения список перечитывается с сервера (web decide → load),
    /// чужой итог виден без «зависших» строк и без исчезновения лишнего.
    [Fact]
    public async Task JoinRequestResolveReloadsListPickingUpOtherModerator()
    {
        var api = MembersApiFixture("owner");
        api.JoinRequestsResult = new HubChatJoinRequestList
        {
            Items =
            [
                new HubChatJoinRequestItem { Id = 11, UserId = 42, UserName = "ivan" },
                new HubChatJoinRequestItem { Id = 12, UserId = 56, UserName = "anna" },
            ],
            OpenCount = 2,
        };
        var model = await OpenGroupSettingsAsync(api);
        await ((NativeAsyncCommand)model.ToggleJoinRequestsPanelCommand).ExecuteAsync(null);
        Assert.Equal(2, model.JoinRequests.Count);
        var callsAfterOpen = api.JoinRequestsCalls.Count;

        // Пока панель открыта, второй модератор отклонил заявку 11:
        // серверный список pending уже без неё.
        api.JoinRequestsResult = new HubChatJoinRequestList
        {
            Items = [new HubChatJoinRequestItem { Id = 12, UserId = 56, UserName = "anna" }],
            OpenCount = 1,
        };
        model.JoinRequests.Single(r => r.Id == 12).ApproveCommand.Execute(null);

        // Моё решение + перезагрузка: итог сервера — обе заявки закрыты.
        await WaitFor(() => model.JoinRequests.Count == 0);
        Assert.Equal(callsAfterOpen + 1, api.JoinRequestsCalls.Count); // решение → перезагрузка
        Assert.Equal(("g1", 12L, "approve"), api.JoinRequestDecisionCalls[0]);
    }

    [Fact]
    public async Task JoinApprovalToggleWritesModeAndRollbackOnError()
    {
        var api = MembersApiFixture("owner");
        var model = await OpenGroupSettingsAsync(api);
        await ((NativeAsyncCommand)model.ToggleJoinRequestsPanelCommand).ExecuteAsync(null);

        model.IsJoinApprovalRequired = true;
        await WaitFor(() => api.JoinApprovalCalls.Count == 1);
        Assert.Equal(("g1", true), api.JoinApprovalCalls[0]);
        Assert.True(model.IsJoinApprovalRequired);

        // Сбой записи — свитч откатывается к факту.
        api.JoinApprovalException = new HubApiException(HubApiErrorKind.Transport, "down");
        model.IsJoinApprovalRequired = false;
        await WaitFor(() => api.JoinApprovalCalls.Count == 2);
        await WaitFor(() => model.IsJoinApprovalRequired);
        Assert.True(model.HasBannerError);
    }

    [Fact]
    public async Task JoinRequestsClosedForMemberViewer()
    {
        var api = MembersApiFixture("member");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleGroupSettingsCommand).ExecuteAsync(null);
        Assert.False(model.CanManageGroupMembers);

        Assert.False(model.ToggleJoinRequestsPanelCommand.CanExecute(null));
        Assert.False(model.ToggleReportsPanelCommand.CanExecute(null));
        await ((NativeAsyncCommand)model.ToggleJoinRequestsPanelCommand).ExecuteAsync(null);
        Assert.False(model.IsJoinRequestsPanelOpen);
        Assert.Empty(api.JoinRequestsCalls);
        Assert.Empty(api.ReportsCalls);
    }

    // ---- WEB-38: лимиты группы (posting_policy / slow_mode / files) ----

    [Fact]
    public async Task GroupPostingPolicyTogglePatchesManagers()
    {
        var api = MembersApiFixture("owner");
        api.ConversationDetailResult = api.ConversationDetailResult! with { PostingPolicy = "all" };
        var model = await OpenGroupSettingsAsync(api);
        Assert.True(model.CanManageGroupOwners);
        Assert.Equal("Писать могут только админы", model.GroupPostingPolicyText);

        api.GroupProfileResult = api.ConversationDetailResult with { PostingPolicy = "managers" };
        await ((NativeAsyncCommand)model.ToggleGroupPostingPolicyCommand).ExecuteAsync(null);

        var call = Assert.Single(api.GroupProfileCalls);
        Assert.Equal(("g1", null, null, "managers", null, null), call);
        Assert.Equal("Разрешить писать всем", model.GroupPostingPolicyText);

        // Второй тогл возвращает all (симметрия web-кнопки).
        api.GroupProfileResult = api.ConversationDetailResult;
        await ((NativeAsyncCommand)model.ToggleGroupPostingPolicyCommand).ExecuteAsync(null);
        Assert.Equal("all", api.GroupProfileCalls[^1].PostingPolicy);
    }

    [Fact]
    public async Task GroupMembersSendFilesTogglePatchesFalse()
    {
        var api = MembersApiFixture("owner");
        var model = await OpenGroupSettingsAsync(api);
        Assert.Equal("Запретить файлы участникам", model.GroupMembersSendFilesText);

        api.GroupProfileResult = api.ConversationDetailResult! with { MembersSendFiles = false };
        await ((NativeAsyncCommand)model.ToggleMembersSendFilesCommand).ExecuteAsync(null);

        var call = Assert.Single(api.GroupProfileCalls);
        Assert.False(call.MembersSendFiles);
        Assert.Equal("Разрешить файлы участникам", model.GroupMembersSendFilesText);
    }

    [Fact]
    public async Task GroupSlowModeApplyPatchesSelectedStepAndRejectsInvalid()
    {
        var api = MembersApiFixture("owner");
        var model = await OpenGroupSettingsAsync(api);
        Assert.Equal("Медленный режим", model.GroupSlowModeText);

        model.OpenSlowModeDialogCommand.Execute(null);
        Assert.True(model.IsSlowModeDialogOpen);
        model.SetSlowModeCommand.Execute("300");
        Assert.Equal(300, model.SlowModeDraftSeconds);
        // Несуществующий шаг веб-набора не принимается в черновик.
        model.SetSlowModeCommand.Execute("45");
        Assert.Equal(300, model.SlowModeDraftSeconds);

        api.GroupProfileResult = api.ConversationDetailResult! with { SlowModeSeconds = 300 };
        await ((NativeAsyncCommand)model.ApplySlowModeCommand).ExecuteAsync(null);

        var call = Assert.Single(api.GroupProfileCalls);
        Assert.Equal(300, call.SlowModeSeconds);
        Assert.False(model.IsSlowModeDialogOpen);
        Assert.Equal("Медленный режим: 5 минут", model.GroupSlowModeText);
    }

    [Fact]
    public async Task GroupCloseIsArmedThenPatchesClosed()
    {
        var api = MembersApiFixture("owner");
        var model = await OpenGroupSettingsAsync(api);
        Assert.Equal("Закрыть группу", model.GroupCloseGroupText);

        await ((NativeAsyncCommand)model.ToggleGroupClosedCommand).ExecuteAsync(null);
        Assert.Empty(api.GroupProfileCalls); // первый тап — только armed
        Assert.Equal("Точно закрыть группу?", model.GroupCloseGroupText);

        api.GroupProfileResult = api.ConversationDetailResult! with { PostingPolicy = "closed" };
        await ((NativeAsyncCommand)model.ToggleGroupClosedCommand).ExecuteAsync(null);
        var call = Assert.Single(api.GroupProfileCalls);
        Assert.Equal("closed", call.PostingPolicy);
        Assert.Equal("Открыть группу", model.GroupCloseGroupText);
    }

    private static async Task<ChatViewModel> SelectGroupConversationAsync(FakeHubApiClient api)
    {
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        return model;
    }

    private static void ReplaceGroupConversation(
        FakeHubApiClient api, string role, string? postingPolicy = null,
        bool? viewerRestricted = null, DateTimeOffset? viewerRestrictedUntil = null)
    {
        api.ChatConversations = new HubChatConversationList
        {
            Items =
            [
                Conv("g1", kind: "group", title: "Команда") with
                {
                    ViewerMemberRole = role,
                    PostingPolicy = postingPolicy,
                    ViewerRestricted = viewerRestricted,
                    ViewerRestrictedUntil = viewerRestrictedUntil,
                },
            ],
        };
        api.ConversationDetailResult = api.ConversationDetailResult! with
        {
            ViewerMemberRole = role,
            PostingPolicy = postingPolicy,
            ViewerRestricted = viewerRestricted,
            ViewerRestrictedUntil = viewerRestrictedUntil,
        };
    }

    [Fact]
    public async Task PostingRestrictedTextFollowsPolicyRoleAndRestriction()
    {
        // member + managers → плашка вместо композера (web postingRestricted).
        var api = MembersApiFixture("member");
        ReplaceGroupConversation(api, "member", postingPolicy: "managers");
        var memberModel = await SelectGroupConversationAsync(api);
        Assert.Equal(
            "Писать в эту группу могут только владелец и модераторы.",
            memberModel.PostingRestrictedText);

        // owner на той же политике пишет свободно.
        var ownerApi = MembersApiFixture("owner");
        ReplaceGroupConversation(ownerApi, "owner", postingPolicy: "managers");
        var ownerModel = await SelectGroupConversationAsync(ownerApi);
        Assert.Null(ownerModel.PostingRestrictedText);

        // closed глушит даже владельца (web: текст закрытой группы).
        var closedApi = MembersApiFixture("owner");
        ReplaceGroupConversation(closedApi, "owner", postingPolicy: "closed");
        var closedModel = await SelectGroupConversationAsync(closedApi);
        Assert.Equal("Группа закрыта: писать в неё нельзя.", closedModel.PostingRestrictedText);
    }

    [Fact]
    public async Task PostingRestrictedTextForViewerRestrictionUntil()
    {
        var api = MembersApiFixture("member");
        ReplaceGroupConversation(api, "member", viewerRestricted: true);
        var model = await SelectGroupConversationAsync(api);
        Assert.Equal("Вам ограничена отправка сообщений в этой группе.", model.PostingRestrictedText);

        // Истёкшее ограничение плашку не показывает.
        var expiredApi = MembersApiFixture("member");
        ReplaceGroupConversation(
            expiredApi, "member", viewerRestricted: true,
            viewerRestrictedUntil: DateTimeOffset.UtcNow.AddMinutes(-5));
        var expiredModel = await SelectGroupConversationAsync(expiredApi);
        Assert.Null(expiredModel.PostingRestrictedText);
    }

    [Fact]
    public void DescribeErrorShowsSlowModeServerDetail()
    {
        var exception = new HubApiException(
            HubApiErrorKind.Http,
            "Медленный режим: следующее сообщение можно отправить через 8 с",
            System.Net.HttpStatusCode.TooManyRequests);
        Assert.Equal(
            "Медленный режим: следующее сообщение можно отправить через 8 с",
            TasksViewModel.DescribeError(exception));

        var fallback = new HubApiException(
            HubApiErrorKind.Http, "HTTP 429 Too Many Requests",
            System.Net.HttpStatusCode.TooManyRequests);
        Assert.Equal(
            "Слишком много попыток. Подождите минуту и повторите.",
            TasksViewModel.DescribeError(fallback));
    }

    /// WEB-107: отказ сервера на отправку файла (members_send_files=false)
    /// показывает серверный detail, а не общий «нет прав».
    [Fact]
    public void DescribeErrorShowsForbiddenServerDetail()
    {
        var exception = new HubApiException(
            HubApiErrorKind.Http,
            "В этой группе файлы могут отправлять только владелец и модераторы",
            System.Net.HttpStatusCode.Forbidden);
        Assert.Equal(
            "В этой группе файлы могут отправлять только владелец и модераторы",
            TasksViewModel.DescribeError(exception));

        var fallback = new HubApiException(
            HubApiErrorKind.Http, "HTTP 403 Forbidden",
            System.Net.HttpStatusCode.Forbidden);
        Assert.Equal(
            "Недостаточно прав для этого действия.",
            TasksViewModel.DescribeError(fallback));
    }

    // ---- Жалобы на сообщения ----

    [Fact]
    public async Task ReportDialogSubmitsReasonAndCloses()
    {
        var api = MembersApiFixture("owner");
        api.ChatMessages = new HubChatMessageList
        {
            Items = [Msg("m9", "g1", "спамное", DateTimeOffset.UtcNow)],
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var message = model.Messages[0];
        Assert.True(message.CanReport); // чужое сообщение в группе

        model.BeginReportCommand.Execute(message);
        Assert.True(model.IsReportDialogOpen);
        model.IsReportReasonOther = true;
        model.ReportComment = "подозрительно";

        await ((NativeAsyncCommand)model.SubmitReportCommand).ExecuteAsync(null);

        var call = Assert.Single(api.ReportCalls);
        Assert.Equal(("g1", "m9", "other", "подозрительно"), call);
        Assert.False(model.IsReportDialogOpen);
        Assert.Equal("Жалоба отправлена владельцу группы.", model.UploadStatusText);
    }

    [Fact]
    public async Task ReportHiddenForOwnMessagesButShownForForeignInDirectChats()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "c1", "свое", DateTimeOffset.UtcNow, own: true),
                    Msg("m2", "c1", "чужое", DateTimeOffset.UtcNow),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 2);

        // Web показывает «Пожаловаться» на чужом сообщении и в личке:
        // гейт по группам объясняет диалог/сервер, а не скрытый пункт.
        Assert.False(model.Messages[0].CanReport);
        Assert.True(model.Messages[1].CanReport);
        Assert.Empty(api.ReportCalls);
    }

    [Fact]
    public async Task ReportsPanelListsAndResolveRemovesRow()
    {
        var api = MembersApiFixture("owner");
        api.ReportsResult = new HubChatMessageReportList
        {
            Items =
            [
                new HubChatMessageReport
                {
                    Id = 21,
                    MessageId = "m1",
                    Reason = "spam",
                    ReporterName = "Иван",
                    SenderName = "Пётр",
                    MessagePreview = "купи слона",
                },
                new HubChatMessageReport
                {
                    Id = 22,
                    MessageId = "m2",
                    Reason = "other",
                    Comment = "странное",
                },
            ],
            OpenCount = 2,
        };
        var model = await OpenGroupSettingsAsync(api);
        await ((NativeAsyncCommand)model.ToggleReportsPanelCommand).ExecuteAsync(null);

        Assert.True(model.IsReportsPanelOpen);
        Assert.Equal(2, model.MessageReports.Count);
        Assert.Equal("Спам", model.MessageReports[0].ReasonText);
        Assert.Equal("от Иван", model.MessageReports[0].ReporterText);
        Assert.Equal("2", model.ReportsBadgeText);

        model.MessageReports[0].ResolveCommand.Execute(null);
        await WaitFor(() => api.ReportResolveCalls.Count == 1);

        Assert.Equal(("g1", 21L, "resolved"), api.ReportResolveCalls[0]);
        Assert.Single(model.MessageReports);
        Assert.Equal(22, model.MessageReports[0].Id);
    }

    [Fact]
    public async Task GroupActivityListsItemsAndShowsErrorState()
    {
        var api = MembersApiFixture("owner");
        api.GroupActivityResult = new HubChatGroupActivityList
        {
            Items =
            [
                new HubChatGroupActivityItem
                {
                    Id = 7,
                    Action = "member_removed",
                    ActorName = "Иван",
                    TargetName = "Пётр",
                    CreatedAt = new DateTimeOffset(2025, 1, 5, 12, 30, 0, TimeSpan.Zero),
                },
                new HubChatGroupActivityItem
                {
                    Id = 8,
                    Action = "role_changed",
                    ActorName = "Иван",
                    TargetName = "Мария",
                    Details = JsonDocument.Parse("""{"role":"moderator"}""").RootElement.Clone(),
                },
            ],
        };
        var model = await OpenGroupSettingsAsync(api);
        await ((NativeAsyncCommand)model.ToggleGroupActivityCommand).ExecuteAsync(null);

        Assert.True(model.IsGroupActivityOpen);
        Assert.Equal(["g1"], api.GroupActivityCalls);
        Assert.Equal(2, model.GroupActivityItems.Count);
        Assert.Equal("исключил(а): Пётр", model.GroupActivityItems[0].ActionText);
        Assert.Equal("изменил(а) роль: Мария (модератор)", model.GroupActivityItems[1].ActionText);
        Assert.Equal(
            new DateTimeOffset(2025, 1, 5, 12, 30, 0, TimeSpan.Zero).LocalDateTime
                .ToString("dd.MM.yyyy HH:mm", CultureInfo.InvariantCulture),
            model.GroupActivityItems[0].CreatedAtText);

        // Ошибка загрузки — видимое состояние, а не ложная пустота (web error state).
        var apiFail = MembersApiFixture("owner");
        apiFail.GroupActivityException = new InvalidOperationException("boom");
        var modelFail = await OpenGroupSettingsAsync(apiFail);
        await ((NativeAsyncCommand)modelFail.ToggleGroupActivityCommand).ExecuteAsync(null);
        Assert.True(modelFail.IsGroupActivityOpen);
        Assert.Equal("Не удалось загрузить журнал действий.", modelFail.GroupActivityError);
        Assert.Empty(modelFail.GroupActivityItems);

        // Обычный участник журнал не открывает (server fail-closed + гейт).
        var apiMember = MembersApiFixture("member");
        var modelMember = new ChatViewModel(apiMember, new FakeChatRealtime());
        await apiMember.RestoreSessionAsync(CancellationToken.None);
        await modelMember.LoadAsync();
        modelMember.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        modelMember.SelectedConversation = modelMember.Conversations[0];
        await WaitFor(() => !modelMember.IsLoadingMessages);
        await ((NativeAsyncCommand)modelMember.ToggleGroupSettingsCommand).ExecuteAsync(null);
        Assert.False(modelMember.ToggleGroupActivityCommand.CanExecute(null));
    }

    [Fact]
    public async Task ReportAlreadyReportedShowsNoticeWithoutDuplicate()
    {
        var api = MembersApiFixture("member");
        api.ChatMessages = new HubChatMessageList
        {
            Items = [Msg("m1", "g1", "спам", DateTimeOffset.UtcNow)],
        };
        api.ReportResult = new HubChatMessageReportResult { Id = 9, AlreadyReported = true };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var message = Assert.Single(model.Messages);
        Assert.True(message.CanReport);
        model.BeginReportCommand.Execute(message);
        await ((NativeAsyncCommand)model.SubmitReportCommand).ExecuteAsync(null);

        Assert.Single(api.ReportCalls); // повтор по серверному already_reported — не дубль
        Assert.Equal("Вы уже жаловались на это сообщение.", model.UploadStatusText);
        Assert.False(model.IsReportDialogOpen);
    }

    // ---- Ссылка-приглашение и профиль группы ----

    [Fact]
    public async Task InviteLinkCreateShowsUrlAndRevokeIsArmed()
    {
        var api = MembersApiFixture("owner");
        var model = await OpenGroupSettingsAsync(api);

        await ((NativeAsyncCommand)model.CreateInviteLinkCommand).ExecuteAsync(null);

        Assert.Equal("g1", Assert.Single(api.InviteLinkCalls));
        Assert.True(model.HasGroupInviteLink);
        Assert.EndsWith("chat?join=invite-token", model.GroupInviteLink);

        // «Отозвать» — armed: первый клик меняет подпись, второй вызывает DELETE.
        await ((NativeAsyncCommand)model.RevokeInviteLinkCommand).ExecuteAsync(null);
        Assert.Empty(api.InviteRevokeCalls);
        Assert.Equal("Точно отозвать?", model.InviteRevokeText);

        await ((NativeAsyncCommand)model.RevokeInviteLinkCommand).ExecuteAsync(null);
        Assert.Equal("g1", Assert.Single(api.InviteRevokeCalls));
        Assert.False(model.HasGroupInviteLink);
        Assert.Equal("Отозвать ссылку", model.InviteRevokeText);
    }

    [Fact]
    public async Task GroupProfileSavePatchesTitleForOwner()
    {
        var api = MembersApiFixture("owner");
        api.ConversationDetailResult = api.ConversationDetailResult! with
        {
            Description = "старое описание",
        };
        api.GroupProfileResult = api.ConversationDetailResult with
        {
            Title = "Новое имя",
            Description = "старое описание",
        };
        var model = await OpenGroupSettingsAsync(api);

        Assert.True(model.CanManageGroupOwners);
        Assert.Equal("старое описание", model.GroupDescriptionDraft);
        model.GroupTitleDraft = "Новое имя";
        Assert.True(model.CanSaveGroupProfile);

        await ((NativeAsyncCommand)model.SaveGroupProfileCommand).ExecuteAsync(null);

        var call = Assert.Single(api.GroupProfileCalls);
        Assert.Equal(("g1", "Новое имя", null, null, null, null), call);
        Assert.Equal("Новое имя", model.Conversations[0].Title);
    }

    [Fact]
    public async Task GroupProfileForModeratorPatchesDescriptionOnly()
    {
        var api = MembersApiFixture("moderator");
        api.ConversationDetailResult = api.ConversationDetailResult! with
        {
            Description = "старое",
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        // Диалог-фикстура — группа: по умолчанию вкладка «Личные» её скрывает.
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleGroupSettingsCommand).ExecuteAsync(null);
        Assert.False(model.CanManageGroupOwners);

        // Модератору название недоступно — уходит только описание.
        model.GroupTitleDraft = "Подсунутое имя";
        model.GroupDescriptionDraft = "новое описание";
        Assert.True(model.CanSaveGroupProfile);

        await ((NativeAsyncCommand)model.SaveGroupProfileCommand).ExecuteAsync(null);

        var call = Assert.Single(api.GroupProfileCalls);
        Assert.Equal(("g1", null, "новое описание", null, null, null), call);
    }

    [Fact]
    public async Task DeleteGroupIsArmedAndRemovesConversation()
    {
        var api = MembersApiFixture("owner");
        api.ConversationDetailResult = api.ConversationDetailResult!;
        var model = await OpenGroupSettingsAsync(api);
        Assert.True(model.CanManageGroupOwners);

        await ((NativeAsyncCommand)model.DeleteGroupCommand).ExecuteAsync(null);
        Assert.Empty(api.DeletedConversations);
        Assert.Equal("Точно удалить группу?", model.DeleteGroupText);

        await ((NativeAsyncCommand)model.DeleteGroupCommand).ExecuteAsync(null);
        Assert.Equal("g1", Assert.Single(api.DeletedConversations));
        Assert.DoesNotContain(model.Conversations, c => c.Id == "g1");
        Assert.Null(model.SelectedConversation);
        Assert.False(model.IsGroupSettingsOpen);
    }

    [Fact]
    public async Task GroupAvatarUploadReadsFileAndMarksHasAvatar()
    {
        var api = MembersApiFixture("owner");
        api.GroupAvatarResult = api.ConversationDetailResult! with
        {
            AvatarUrl = "https://hubit.zsgp.ru/avatars/g1.png",
        };
        var model = await OpenGroupSettingsAsync(api);
        Assert.False(model.HasGroupAvatar);

        var path = Path.Combine(Path.GetTempPath(), "hub-avatar-" + Guid.NewGuid().ToString("N") + ".png");
        await File.WriteAllBytesAsync(path, TestImageBytes.Png1X1);
        try
        {
            model.GroupAvatarPicker = () => path;
            await ((NativeAsyncCommand)model.UploadGroupAvatarCommand).ExecuteAsync(null);
        }
        finally
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }

        var call = Assert.Single(api.GroupAvatarCalls);
        Assert.Equal("g1", call.ConversationId);
        Assert.Equal("image/png", call.MimeType);
        Assert.True(model.HasGroupAvatar);

        api.GroupAvatarResult = api.ConversationDetailResult! with { AvatarUrl = null };
        await ((NativeAsyncCommand)model.RemoveGroupAvatarCommand).ExecuteAsync(null);
        Assert.Equal("g1", Assert.Single(api.GroupAvatarDeleteCalls));
        Assert.False(model.HasGroupAvatar);
    }

    // ---- «Поделиться задачей» и поддержка ----

    [Fact]
    public async Task TaskShareSendsMessageAndShowsTaskCard()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            ShareableTasksResult = new HubChatShareableTaskList
            {
                Items =
                [
                    new HubChatTaskPreview
                    {
                        Id = "42",
                        Title = "Починить принтер",
                        Status = "in_progress",
                    },
                ],
            },
            TaskShareFactory = () => new HubChatMessage
            {
                Id = "msg-task1",
                ConversationId = "c1",
                Kind = "task_share",
                CreatedAt = DateTimeOffset.UtcNow,
                IsOwn = true,
                TaskPreview = new HubChatTaskPreview
                {
                    Id = "42",
                    Title = "Починить принтер",
                    Status = "in_progress",
                },
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.OpenTaskShareCommand).ExecuteAsync(null);
        Assert.True(model.IsTaskShareOpen);
        var task = Assert.Single(model.ShareableTasks);
        Assert.Equal("Починить принтер", task.Title);

        task.ShareCommand.Execute(null);
        await WaitFor(() => api.TaskShareCalls.Count == 1);
        await WaitFor(() => model.Messages.Count == 1);

        Assert.Equal(("c1", "42"), api.TaskShareCalls[0]);
        var message = model.Messages[0];
        Assert.True(message.HasTaskCard);
        Assert.Equal("Починить принтер", message.TaskCardTitle);
        Assert.False(model.IsTaskShareOpen); // панель закрыта после отправки

        // WEB-46: клик по карточке — переход к задаче (web buildTaskDetailPath).
        long? openedTaskId = null;
        model.TaskOpenRequested += (_, taskId) => openedTaskId = taskId;
        message.OpenTaskCardCommand.Execute(null);
        Assert.Equal(42, openedTaskId);
    }

    [Fact]
    public async Task StructuredContactAndLocationRenderCardsNotRawJson()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    new HubChatMessage
                    {
                        Id = "m-contact",
                        ConversationId = "c1",
                        Kind = "contact",
                        Body = """{"name":"Пётр Иванов","phone":"+7 900 111-22-33","organization":"ИТ-отдел"}""",
                        CreatedAt = DateTimeOffset.UtcNow.AddMinutes(-2),
                    },
                    new HubChatMessage
                    {
                        Id = "m-loc",
                        ConversationId = "c1",
                        Kind = "location",
                        Body = """{"latitude":55.75583,"longitude":37.61778,"title":"Офис"}""",
                        CreatedAt = DateTimeOffset.UtcNow,
                    },
                ],
            },
        };
        var realtime = new FakeChatRealtime();
        var model = new ChatViewModel(api, realtime);
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 2);

        var contact = model.Messages[0];
        Assert.True(contact.HasContactCard);
        Assert.True(contact.HasStructuredCard);
        Assert.Equal("Пётр Иванов", contact.ContactName);
        Assert.Equal("+7 900 111-22-33 · ИТ-отдел", contact.ContactMeta);
        Assert.True(contact.ContactCardIsLink);
        Assert.False(contact.MetaInlineInText); // мета — отдельной строкой, тело скрыто

        var location = model.Messages[1];
        Assert.True(location.HasLocationCard);
        Assert.Equal("Офис", location.LocationTitle);
        Assert.Equal("55.75583, 37.61778", location.LocationMeta);

        // Клик по карточке геопозиции — Яндекс.Карта во внешнем браузере.
        string? opened = null;
        location.BodyLinkHandler = url => { opened = url; return Task.CompletedTask; };
        location.OpenLocationCardCommand.Execute(null);
        Assert.Equal("https://yandex.ru/maps/?pt=37.61778,55.75583&z=16&l=map", opened);

        // Превью в сайдбаре у пришедшего по realtime — «Геопозиция», а не JSON.
        realtime.RaiseEvent(
            "chat.message_received",
            "{\"message\":{\"id\":\"m-loc2\",\"conversation_id\":\"c1\",\"kind\":\"location\"," +
            "\"body\":\"{\\\"latitude\\\":55.7,\\\"longitude\\\":37.6}\",\"created_at\":\"" +
            DateTimeOffset.UtcNow.ToString("o") + "\"}}");
        await WaitFor(() => model.Messages.Count == 3);
        Assert.Equal("Геопозиция", model.Conversations[0].Preview);
        Assert.True(model.Messages[2].HasLocationCard);
    }

    [Fact]
    public async Task ContactShareSendsStructuredMessageAndShowsCard()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            AddressBookPage = new HubAddressBookPage
            {
                Items =
                [
                    new HubAddressBookItem
                    {
                        FullName = "Пётр Иванов",
                        Department = "ИТ-отдел",
                        Position = "Инженер",
                        WorkPhones = [new HubAddressBookContactValue { Value = "+7 900 111-22-33" }],
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.ToggleContactShareCommand).ExecuteAsync(null);
        Assert.True(model.IsContactShareOpen);
        var item = Assert.Single(model.ContactShareItems);
        Assert.Equal("Пётр Иванов", item.Name);
        Assert.Equal("+7 900 111-22-33", item.Phone);
        Assert.Equal("ИТ-отдел", item.Organization);

        item.ShareCommand.Execute(null);
        await WaitFor(() => api.SentMessageKinds.Count == 1);
        await WaitFor(() => model.Messages.Count == 1);

        Assert.Equal("contact", api.SentMessageKinds[0]);
        var sent = model.Messages[0];
        Assert.True(sent.HasContactCard);
        Assert.Equal("Пётр Иванов", sent.ContactName);
        Assert.Equal("+7 900 111-22-33 · ИТ-отдел", sent.ContactMeta);
        Assert.False(model.IsContactShareOpen);
    }

    [Fact]
    public async Task LocationShareConfirmsCoordsThenSendsStructuredMessage()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.LocationResolver = () => Task.FromResult<(double, double, double)?>((55.755831, 37.617673, 35));

        model.ToggleLocationShareCommand.Execute(null);
        Assert.True(model.IsLocationShareOpen);

        await WaitFor(() => model.HasLocationDraft);
        Assert.Equal("Координаты: 55.755831, 37.617673 · Точность: ±35 м", model.LocationShareCoordsText);
        Assert.True(model.CanSendLocationShare);

        model.SendLocationShareCommand.Execute(null);
        await WaitFor(() => api.SentMessageKinds.Count == 1);
        await WaitFor(() => model.Messages.Count == 1);

        Assert.Equal("location", api.SentMessageKinds[0]);
        Assert.Contains("55.755831", api.SentMessages[0].Body);
        var sent = model.Messages[0];
        Assert.True(sent.HasLocationCard);
        Assert.Equal("55.75583, 37.61767", sent.LocationMeta);
        Assert.False(model.IsLocationShareOpen);
    }

    [Fact]
    public async Task LocationShareDeniedShowsInlineErrorWithoutSend()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.LocationResolver = () => Task.FromResult<(double, double, double)?>(null);

        model.ToggleLocationShareCommand.Execute(null);
        await WaitFor(() => model.HasLocationShareError);
        Assert.Contains("недоступна", model.LocationShareError);
        Assert.False(model.CanSendLocationShare);
        Assert.Empty(api.SentMessages); // отказ геолокации — отправки нет (web отказ)
    }

    [Fact]
    public async Task EmojiPanelTracksRecentsAndFiltersBySearch()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        // До первой вставки «Недавних» нет; секции — только категории.
        Assert.DoesNotContain(
            model.VisibleEmojiSections, section => section.Title == "Недавние");

        model.InsertEmojiCommand.Execute("🎉");
        model.InsertEmojiCommand.Execute("😂");
        model.InsertEmojiCommand.Execute("🎉"); // повтор — дедуп, последний первым
        Assert.Equal(["🎉", "😂"], model.RecentEmojis.ToArray());
        Assert.Equal("🎉😂🎉", model.ComposerText);
        Assert.Equal("Недавние", model.VisibleEmojiSections.First().Title);

        // Поиск фильтрует секции и гасит «Недавние» (web picker search).
        model.EmojiSearchText = "🎂";
        var filtered = model.VisibleEmojiSections.ToList();
        Assert.DoesNotContain(filtered, section => section.Title == "Недавние");
        Assert.Single(filtered);
        Assert.Equal(["🎂"], filtered[0].Emojis);
    }

    [Fact]
    public async Task TaskShareSearchDebouncesQuery()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.OpenTaskShareCommand).ExecuteAsync(null);
        await WaitFor(() => api.ShareableTasksCalls.Count == 1);

        model.TaskShareSearchText = "принтер";
        await WaitFor(() => api.ShareableTasksCalls.Count == 2);

        Assert.Equal("принтер", api.ShareableTasksCalls[1].Query);
    }

    [Fact]
    public async Task OpenSupportCreatesAndSelectsConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            SupportConversationResult = new HubChatConversation
            {
                Id = "sup-1",
                Kind = "direct",
                Title = "Поддержка",
                IsSupport = true,
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        await ((NativeAsyncCommand)model.OpenSupportCommand).ExecuteAsync(null);

        Assert.Equal(1, api.SupportCalls);
        var item = Assert.Single(model.Conversations, c => c.Id == "sup-1");
        Assert.Same(item, model.SelectedConversation);
        Assert.Equal("Поддержка", item.Title);
    }

    // ---- Deep link «/chat?join=TOKEN» ----

    [Fact]
    public async Task InviteJoinUpsertsAndSelectsConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
            InviteJoinResult = new HubChatInviteJoinResult
            {
                Joined = true,
                Conversation = new HubChatConversation
                {
                    Id = "g-joined",
                    Kind = "group",
                    Title = "Новая группа",
                    MemberCount = 10,
                    ViewerMemberRole = "member",
                },
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        // Присоединённая группа видна на вкладке «Беседы».
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;

        await model.JoinConversationByInviteTokenAsync("tok-1");

        // Web: join только после явного подтверждения в диалоге.
        Assert.True(model.IsInviteJoinConfirmOpen);
        Assert.Equal("Вступить в беседу «Группа»?", model.InviteJoinTitle);
        Assert.Equal("Вступить", model.InviteJoinConfirmLabel);
        Assert.Empty(api.InviteJoinCalls);
        await ((NativeAsyncCommand)model.ConfirmInviteJoinCommand).ExecuteAsync(null);

        Assert.False(model.IsInviteJoinConfirmOpen);
        Assert.Equal("tok-1", Assert.Single(api.InviteJoinCalls));
        var item = Assert.Single(model.Conversations, c => c.Id == "g-joined");
        Assert.Same(item, model.SelectedConversation);
    }

    [Fact]
    public async Task InviteJoinRequestedShowsInfoBanner()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            InvitePreviewResult = new HubChatInvitePreview
            {
                Title = "Закрытая",
                RequiresApproval = true,
                MemberCount = 5,
            },
            InviteJoinResult = new HubChatInviteJoinResult { Requested = true },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        await model.JoinConversationByInviteTokenAsync("tok-2");

        Assert.True(model.IsInviteJoinConfirmOpen);
        Assert.Equal("Отправить заявку в беседу «Закрытая»?", model.InviteJoinTitle);
        Assert.Equal("Отправить заявку", model.InviteJoinConfirmLabel);
        Assert.Contains("после одобрения", model.InviteJoinMessage);
        await ((NativeAsyncCommand)model.ConfirmInviteJoinCommand).ExecuteAsync(null);

        Assert.True(model.HasBannerError);
        Assert.Contains("Заявка", model.BannerErrorText);
        Assert.Null(model.SelectedConversation);
    }

    [Fact]
    public async Task InviteJoinCancelSkipsNetworkCall()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        await model.JoinConversationByInviteTokenAsync("tok-3");
        Assert.True(model.IsInviteJoinConfirmOpen);

        model.CancelInviteJoinCommand.Execute(null);

        Assert.False(model.IsInviteJoinConfirmOpen);
        Assert.Empty(api.InviteJoinCalls);
    }

    [Fact]
    public async Task InviteJoinPendingRequestShowsInfoWithoutDialog()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            InvitePreviewResult = new HubChatInvitePreview
            {
                Title = "Закрытая",
                RequiresApproval = true,
                RequestStatus = "pending",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        await model.JoinConversationByInviteTokenAsync("tok-4");

        Assert.False(model.IsInviteJoinConfirmOpen);
        Assert.Empty(api.InviteJoinCalls);
        Assert.Contains("уже отправлена", model.BannerErrorText);
    }

    [Fact]
    public async Task InviteJoinRevokedLinkShowsFriendlyError()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            InviteLinkException = new HubApiException(HubApiErrorKind.Http, "Invite link not found or expired", System.Net.HttpStatusCode.NotFound),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        await model.JoinConversationByInviteTokenAsync("tok-dead");

        Assert.False(model.IsInviteJoinConfirmOpen);
        Assert.Empty(api.InviteJoinCalls);
        Assert.Equal("Ссылка-приглашение недействительна или устарела.", model.BannerErrorText);
    }

    // ---- Гидратация статусов загруженных сообщений ----

    [Fact]
    public async Task HydrateAppliesDeliveryStatusToLoadedMessages()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "моё", DateTimeOffset.UtcNow, own: true)],
            },
            HydrateResult = new HubChatThreadHydrateResult
            {
                Items =
                [
                    new HubChatThreadHydrateItem
                    {
                        MessageId = "m1",
                        ReadByCount = 3,
                        DeliveryStatus = "read",
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        // Гидратация стартует сразу после загрузки и догоняет статус ✓✓.
        await WaitFor(() => api.HydrateCalls.Count == 1);
        await WaitFor(() => model.Messages[0].StatusText == "✓✓");

        var (conversationId, ids) = api.HydrateCalls[0];
        Assert.Equal("c1", conversationId);
        Assert.Equal(["m1"], ids);
    }

    // ---- Отложенные сообщения («Отправить позже») ----

    [Fact]
    public async Task ScheduledFeatureFollowsConfigFlag()
    {
        // Флаг выключен — «Отправить позже» недоступно.
        var offModel = new ChatViewModel(new FakeHubApiClient(), new FakeChatRealtime());
        await offModel.LoadAsync();
        Assert.False(offModel.IsScheduledMessagesEnabled);

        var api = new FakeHubApiClient
        {
            ChatConfig = new HubChatConfig { ScheduledMessagesEnabled = true },
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.IsScheduledMessagesEnabled);
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.True(model.CanScheduleMessage);
        Assert.True(model.OpenScheduleEditorCommand.CanExecute(null));
        // Список отложенных подгружается вместе с диалогом.
        Assert.Equal(1, api.ScheduledListCallCount);
        Assert.Equal("c1", api.LastScheduledListConversationId);
    }

    [Fact]
    public async Task ScheduledEditorPrefillsComposerAndPostsIsoTime()
    {
        var api = new FakeHubApiClient
        {
            ChatConfig = new HubChatConfig { ScheduledMessagesEnabled = true },
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.IsScheduledMessagesEnabled);
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.ComposerText = "  напомнить коллеге  ";

        model.OpenScheduleEditorCommand.Execute(null);

        Assert.True(model.IsScheduleEditorOpen);
        Assert.Equal("Отправить позже", model.ScheduleEditorTitle);
        Assert.Equal("  напомнить коллеге  ", model.ScheduleDraftBody);
        Assert.NotNull(model.ScheduleDraftDate);
        Assert.False(string.IsNullOrEmpty(model.ScheduleDraftTime));
        Assert.Null(model.ScheduleDraftErrorText);
        Assert.StartsWith("Будет отправлено", model.ScheduleDraftHint);

        model.ScheduleDraftDate = DateTime.Today.AddDays(2);
        model.ScheduleDraftTime = "15:30";
        Assert.True(model.ConfirmScheduleCommand.CanExecute(null));

        await ((NativeAsyncCommand)model.ConfirmScheduleCommand).ExecuteAsync(null);
        await WaitFor(() => api.ScheduledCreateCalls.Count == 1);

        var (conversationId, body, scheduledFor, replyTo) = api.ScheduledCreateCalls[0];
        Assert.Equal("c1", conversationId);
        Assert.Equal("напомнить коллеге", body);
        Assert.Null(replyTo);
        // Локальные 15:30 по третьему дню — клиент отдаёт момент как есть.
        Assert.Equal(DateTime.Today.AddDays(2) + TimeSpan.FromHours(15.5),
            scheduledFor.LocalDateTime);
        // Успешное планирование чистит composer, редактор закрыт, список пополнен.
        Assert.Equal(string.Empty, model.ComposerText);
        Assert.False(model.IsScheduleEditorOpen);
        Assert.Single(model.ScheduledMessages);
        Assert.True(model.HasScheduledBar);
        Assert.Contains("Запланировано: 1", model.ScheduledBarText);
    }

    [Fact]
    public async Task ScheduledEditorRejectsPastFarFutureAndBadTime()
    {
        var api = new FakeHubApiClient
        {
            ChatConfig = new HubChatConfig { ScheduledMessagesEnabled = true },
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.IsScheduledMessagesEnabled);
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        model.OpenScheduleEditorCommand.Execute(null);

        // Прошлое — «Время должно быть в будущем».
        model.ScheduleDraftDate = DateTime.Today.AddDays(-1);
        model.ScheduleDraftTime = "12:00";
        Assert.Equal("Время должно быть в будущем", model.ScheduleDraftErrorText);
        Assert.False(model.ConfirmScheduleCommand.CanExecute(null));

        // Больше года — «Не дальше, чем на год».
        model.ScheduleDraftDate = DateTime.Today.AddDays(400);
        Assert.Equal("Не дальше, чем на год", model.ScheduleDraftErrorText);
        Assert.False(model.ConfirmScheduleCommand.CanExecute(null));

        // Неразборчивое время — «Укажите дату и время».
        model.ScheduleDraftDate = DateTime.Today.AddDays(2);
        model.ScheduleDraftTime = "полдень";
        Assert.Equal("Укажите дату и время", model.ScheduleDraftErrorText);
        Assert.False(model.ConfirmScheduleCommand.CanExecute(null));

        // Пустой текст — подтвердить нельзя.
        model.ScheduleDraftTime = "15:00";
        model.ScheduleDraftBody = "   ";
        Assert.False(model.ConfirmScheduleCommand.CanExecute(null));

        Assert.Empty(api.ScheduledCreateCalls);
    }

    [Fact]
    public async Task ScheduledEditPatchesAndCancelIsArmed()
    {
        var api = new FakeHubApiClient
        {
            ChatConfig = new HubChatConfig { ScheduledMessagesEnabled = true },
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        api.ScheduledItems["c1"] =
        [
            new HubChatScheduledMessage
            {
                Id = "s1",
                ConversationId = "c1",
                Body = "Старый текст",
                Status = "scheduled",
                ScheduledFor = DateTimeOffset.Now.AddHours(3),
            },
        ];
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.IsScheduledMessagesEnabled);
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.ScheduledMessages.Count == 1);
        var item = model.ScheduledMessages[0];

        // Правка: подставляем текст и время существующего, PATCH по id.
        item.EditCommand.Execute(null);
        Assert.True(model.IsScheduleEditorOpen);
        Assert.Equal("Изменить запланированное", model.ScheduleEditorTitle);
        Assert.Equal("Сохранить", model.ScheduleEditorConfirmText);
        Assert.Equal("Старый текст", model.ScheduleDraftBody);

        model.ScheduleDraftBody = "Новый текст";
        model.ScheduleDraftDate = DateTime.Today.AddDays(1);
        model.ScheduleDraftTime = "09:00";
        await ((NativeAsyncCommand)model.ConfirmScheduleCommand).ExecuteAsync(null);
        await WaitFor(() => api.ScheduledUpdateCalls.Count == 1);

        var (editId, editBody, editWhen) = api.ScheduledUpdateCalls[0];
        Assert.Equal("s1", editId);
        Assert.Equal("Новый текст", editBody);
        Assert.Equal(DateTime.Today.AddDays(1).AddHours(9), editWhen?.LocalDateTime);
        Assert.False(model.IsScheduleEditorOpen);
        Assert.Empty(api.ScheduledCreateCalls);

        // Отмена — armed: первый клик просит повтор, DELETE идёт со второго.
        item = model.ScheduledMessages[0];
        item.CancelCommand.Execute(null);
        Assert.True(item.CancelArmed);
        Assert.Equal("Точно?", item.CancelText);
        Assert.Empty(api.ScheduledCancelCalls);

        item.CancelCommand.Execute(null);
        await WaitFor(() => api.ScheduledCancelCalls.Count == 1);
        Assert.Equal("s1", Assert.Single(api.ScheduledCancelCalls));
        await WaitFor(() => model.ScheduledMessages.Count == 0);
        Assert.False(model.HasScheduledBar);
    }

    [Fact]
    public async Task ScheduledErrorsAreIsolatedFromChatBanner()
    {
        var api = new FakeHubApiClient
        {
            ChatConfig = new HubChatConfig { ScheduledMessagesEnabled = true },
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ScheduledListException = new HubApiException(HubApiErrorKind.Http, "boom"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.IsScheduledMessagesEnabled);
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => api.ScheduledListCallCount > 0);
        await WaitFor(() => model.HasScheduledError);

        Assert.False(model.HasBannerError);
        Assert.True(model.HasScheduledBar);
        Assert.True(model.ScheduledBarIsError);

        // Ошибка записи — в изолированный текст, лента не краснеет.
        api.ScheduledListException = null;
        api.ScheduledCreateException = new HubApiException(HubApiErrorKind.Http, "refused");
        model.OpenScheduleEditorCommand.Execute(null);
        model.ScheduleDraftBody = "текст";
        model.ScheduleDraftDate = DateTime.Today.AddDays(1);
        model.ScheduleDraftTime = "10:00";
        await ((NativeAsyncCommand)model.ConfirmScheduleCommand).ExecuteAsync(null);
        await WaitFor(() => api.ScheduledCreateCalls.Count == 1);
        await WaitFor(() => model.HasScheduledError);

        Assert.True(model.IsScheduleEditorOpen);
        Assert.False(model.HasBannerError);
        Assert.Equal("текст", model.ScheduleDraftBody);
    }

    [Fact]
    public async Task ScheduledStateResetsOnConversationSwitch()
    {
        var api = new FakeHubApiClient
        {
            ChatConfig = new HubChatConfig { ScheduledMessagesEnabled = true },
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
        };
        api.ScheduledItems["c1"] =
        [
            new HubChatScheduledMessage
            {
                Id = "s1",
                ConversationId = "c1",
                Body = "Отложенное c1",
                Status = "scheduled",
                ScheduledFor = DateTimeOffset.Now.AddHours(2),
            },
        ];
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.IsScheduledMessagesEnabled);
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.ScheduledMessages.Count == 1);

        model.OpenScheduleEditorCommand.Execute(null);
        Assert.True(model.IsScheduleEditorOpen);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => api.ScheduledListCallCount >= 2);

        Assert.False(model.IsScheduleEditorOpen);
        Assert.Empty(model.ScheduledMessages);
        Assert.False(model.HasScheduledBar);
        Assert.Equal("c2", api.LastScheduledListConversationId);

        // Обратно — список c1 подгружается заново.
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.ScheduledMessages.Count == 1);
        Assert.Equal("s1", model.ScheduledMessages[0].Id);
    }

    [Fact]
    public void ScheduledTimeFormatsAndPresetsMatchWeb()
    {
        var now = new DateTime(2026, 11, 19, 10, 0, 0, DateTimeKind.Local);

        Assert.Equal("сегодня в 18:30",
            ChatScheduleTime.Format(new DateTimeOffset(now.Date.AddHours(18).AddMinutes(30)), now));
        Assert.Equal("завтра в 09:00",
            ChatScheduleTime.Format(new DateTimeOffset(now.Date.AddDays(1).AddHours(9)), now));

        var presets = ChatScheduleTime.Presets(new DateTimeOffset(now));
        Assert.Equal(["hour", "tomorrow", "monday"], presets.Select(p => p.Key).ToArray());
        Assert.Equal(now.AddHours(1), presets[0].When.LocalDateTime);
        Assert.Equal(now.Date.AddDays(1).AddHours(9), presets[1].When.LocalDateTime);
        Assert.Equal(DayOfWeek.Monday, presets[2].When.DayOfWeek);

        Assert.Equal("Укажите дату и время", ChatScheduleTime.Validate(null, new DateTimeOffset(now)));
        Assert.Equal("Время должно быть в будущем",
            ChatScheduleTime.Validate(new DateTimeOffset(now.AddSeconds(30)), new DateTimeOffset(now)));
        Assert.Equal("Не дальше, чем на год",
            ChatScheduleTime.Validate(new DateTimeOffset(now.AddDays(366)), new DateTimeOffset(now)));
        Assert.Equal(string.Empty,
            ChatScheduleTime.Validate(new DateTimeOffset(now.AddHours(2)), new DateTimeOffset(now)));
    }

    /// WEB-96: переход «назад» (CET 26.10.2025 03:00+2 → 02:00+1) — локальное
    /// 02:30 существует дважды; как JS Date в web, берём более раннюю (DST)
    /// интерпретацию — серверный момент совпадает с web-клиентом.
    [Fact]
    public void ScheduleResolveLocalAmbiguousTimePicksEarlierInstant()
    {
        var zone = TimeZoneInfo.FindSystemTimeZoneById("Central European Standard Time");
        var wall = new DateTime(2025, 10, 26, 2, 30, 0);

        Assert.True(zone.IsAmbiguousTime(wall));
        var resolved = ChatScheduleTime.ResolveLocal(wall, zone);

        Assert.Equal(TimeSpan.FromHours(2), resolved.Offset);
        Assert.Equal(
            new DateTime(2025, 10, 26, 0, 30, 0, DateTimeKind.Utc),
            resolved.UtcDateTime);
        // Отображение — то же локальное время, что ввёл пользователь.
        Assert.Equal(new DateTime(2025, 10, 26, 2, 30, 0), resolved.DateTime);
    }

    /// WEB-96: разрыв «вперёд» (CET 30.03.2025 02:00+1 → 03:00+2) — локального
    /// 02:30 нет; офсет до перехода как у JS-нормализации → реальное время
    /// показа 03:30 попадает в подсказку «Будет отправлено …» до отправки.
    [Fact]
    public void ScheduleResolveLocalInvalidTimeUsesPreGapOffset()
    {
        var zone = TimeZoneInfo.FindSystemTimeZoneById("Central European Standard Time");
        var wall = new DateTime(2025, 3, 30, 2, 30, 0);

        Assert.True(zone.IsInvalidTime(wall));
        var resolved = ChatScheduleTime.ResolveLocal(wall, zone);

        Assert.Equal(TimeSpan.FromHours(1), resolved.Offset);
        // 02:30 +01:00 = 01:30Z → в зоне отображается 03:30 +02:00.
        Assert.Equal(
            new DateTime(2025, 3, 30, 3, 30, 0),
            TimeZoneInfo.ConvertTimeFromUtc(resolved.UtcDateTime, zone));
    }

    // ---- Хелперы ----

    // ---- Папки диалогов (вкладки + CRUD + членство) ----

    [Fact]
    public async Task FolderTabsStartWithSystemTabsAndLoadAppendsCustom()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatFolders = new HubChatFolderList
            {
                Items = [new HubChatFolder { Id = "f1", Name = "Работа", SortOrder = 0 }],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        // «Все» — виртуальная вкладка tg-main — всегда первая; за ней системные.
        Assert.Equal(["all", "personal", "groups", "tasks"], model.FolderTabs.Select(t => t.Key).ToArray());
        Assert.True(model.FolderTabs[0].IsSystem);
        Assert.Equal("💬", model.FolderTabs[0].IconText);

        await model.LoadAsync();
        await WaitFor(() => api.ChatFoldersCallCount > 0);
        await WaitFor(() => model.FolderTabs.Count == 5);

        Assert.Equal("f1", model.FolderTabs[4].Key);
        Assert.Equal("Работа", model.FolderTabs[4].Title);
        Assert.True(model.FolderTabs[4].FolderId is not null);
    }

    [Fact]
    public async Task SystemFolderTabsFilterConversationsByKind()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("d1", lastAt: now, kind: "direct"),
                    Conv("g1", lastAt: now.AddSeconds(-1), kind: "group"),
                    Conv("t1", lastAt: now.AddSeconds(-2), kind: "task"),
                    Conv("a1", lastAt: now.AddSeconds(-3), kind: "ai"),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        // Вкладка по умолчанию — «Все»: все не-архивные диалоги без фильтра kind.
        Assert.Equal(["d1", "g1", "t1", "a1"], model.Conversations.Select(c => c.Id).ToArray());

        model.ActiveFolderKey = "personal";
        Assert.Equal(["d1", "a1"], model.Conversations.Select(c => c.Id).ToArray());

        model.ActiveFolderKey = "groups";
        Assert.Equal(["g1"], model.Conversations.Select(c => c.Id).ToArray());

        model.ActiveFolderKey = "tasks";
        Assert.Equal(["t1"], model.Conversations.Select(c => c.Id).ToArray());
    }

    /// <summary>
    /// WEB-82: папка «Задачи» — web taskSections: task_status=done уходит в
    /// сворачиваемую секцию «Завершённые» (по умолчанию закрыта), «Активные»
    /// остаются основным списком; выход из папки возвращает плоский вид.
    /// </summary>
    [Fact]
    public async Task TasksFolderSplitsCompletedIntoCollapsibleSection()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("t1", lastAt: now, kind: "task"),
                    Conv("t2", lastAt: now.AddSeconds(-1), kind: "task")
                        with { TaskStatus = "done" },
                    Conv("t3", lastAt: now.AddSeconds(-2), kind: "task")
                        with { TaskStatus = "in_progress" },
                    Conv("d1", lastAt: now.AddSeconds(-3), kind: "direct"),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        model.ActiveFolderKey = ChatViewModel.TasksFolderKey;

        Assert.True(model.IsTasksFolderView);
        // Основной список — только активные, в общем порядке (pin → дата).
        Assert.Equal(["t1", "t3"], model.Conversations.Select(c => c.Id).ToArray());
        Assert.Equal(["t2"], model.CompletedTaskConversations.Select(c => c.Id).ToArray());
        // «Завершённые» по умолчанию свёрнуты — виден только заголовок-счётчик.
        Assert.False(model.CompletedTasksOpen);
        Assert.False(model.IsCompletedTasksListVisible);
        Assert.Equal("Активные · 2", model.ActiveTasksHeaderText);
        Assert.Equal("Завершённые · 1 ▾", model.CompletedTasksHeaderText);

        model.ToggleCompletedTasksCommand.Execute(null);
        Assert.True(model.IsCompletedTasksListVisible);
        Assert.Equal("Завершённые · 1 ▴", model.CompletedTasksHeaderText);

        // Выход из папки — плоский список, секция очищена.
        model.ActiveFolderKey = ChatViewModel.AllFolderKey;
        Assert.False(model.IsTasksFolderView);
        Assert.Equal(["t1", "t2", "t3", "d1"], model.Conversations.Select(c => c.Id).ToArray());
        Assert.Empty(model.CompletedTaskConversations);
    }

    [Fact]
    public async Task AllFolderTabShowsEveryKindAndSkipsArchived()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("d1", lastAt: now, kind: "direct", unread: 2),
                    Conv("g1", lastAt: now.AddSeconds(-1), kind: "group", unread: 3),
                    Conv("t1", lastAt: now.AddSeconds(-2), kind: "task", unread: 5),
                    Conv("x1", lastAt: now.AddSeconds(-3), kind: "direct", unread: 7)
                        with { IsArchived = true },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        // «Все»: direct+group+task видны вместе, архивный исключён из вида и бейджа.
        Assert.Equal("all", model.ActiveFolderKey);
        Assert.Equal(["d1", "g1", "t1"], model.Conversations.Select(c => c.Id).ToArray());
        var allTab = model.FolderTabs[0];
        Assert.Equal("all", allTab.Key);
        Assert.Equal("Все", allTab.Title);
        Assert.Equal(10, allTab.UnreadCount);

        // Архив — отдельный вид: там только x1, «Все» после возврата его не ловит.
        model.ToggleArchivedViewCommand.Execute(null);
        Assert.True(model.ShowArchived);
        Assert.Equal(["x1"], model.Conversations.Select(c => c.Id).ToArray());
        model.ToggleArchivedViewCommand.Execute(null);
        Assert.Equal(["d1", "g1", "t1"], model.Conversations.Select(c => c.Id).ToArray());
    }

    [Fact]
    public async Task CustomFolderTabFiltersByMembership()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatFolders = new HubChatFolderList
            {
                Items =
                [
                    new HubChatFolder
                    {
                        Id = "f1",
                        Name = "Работа",
                        ConversationIds = ["c1"],
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.FolderTabs.Count == 5);

        model.ActiveFolderKey = "f1";

        Assert.Equal(["c1"], model.Conversations.Select(c => c.Id).ToArray());
    }

    [Fact]
    public async Task FolderUnreadBadgePrefersServerCounts()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1", unread: 5), Conv("c2", unread: 3)],
            },
            ChatFolders = new HubChatFolderList
            {
                Items = [new HubChatFolder { Id = "f1", Name = "Работа", ConversationIds = ["c1", "c2"] }],
                FolderUnreadCounts = new Dictionary<string, int> { ["f1"] = 9 },
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.FolderTabs.Count == 5);

        Assert.Equal(9, model.FolderTabs[4].UnreadCount);
        Assert.Equal("9", model.FolderTabs[4].UnreadBadgeText);
    }

    [Fact]
    public async Task FolderManagerCreatesRenamesAndDeletesFolder()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        model.ToggleFolderManagerCommand.Execute(null);
        Assert.True(model.IsFolderManagerOpen);

        model.NewFolderName = "Проекты";
        await ((NativeAsyncCommand)model.CreateFolderCommand).ExecuteAsync(null);
        Assert.Equal(["Проекты"], api.ChatFolderCreateNames);
        var tab = Assert.Single(model.CustomFolderTabs);
        Assert.Equal("Проекты", tab.Title);
        Assert.Equal(string.Empty, model.NewFolderName);

        model.BeginFolderRenameCommand.Execute(tab);
        Assert.Same(tab, model.RenamingFolder);
        model.RenamingFolderName = "Проекты 2026";
        await ((NativeAsyncCommand)model.SaveFolderRenameCommand).ExecuteAsync(null);
        Assert.Equal((tab.FolderId, "Проекты 2026", (int?)null), api.ChatFolderUpdateCalls.Single());
        Assert.Equal("Проекты 2026", tab.Title);
        Assert.Null(model.RenamingFolder);

        await ((NativeAsyncCommand)model.DeleteFolderCommand).ExecuteAsync(tab);
        Assert.Equal([tab.FolderId], api.ChatFolderDeleteCalls);
        Assert.Empty(model.CustomFolderTabs);
        // Остаются только системные вкладки («Все» + Личные/Беседы/Задачи).
        Assert.Equal(4, model.FolderTabs.Count);
    }

    [Fact]
    public async Task DeletingActiveFolderFallsBackToPersonalTab()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatFolders = new HubChatFolderList
            {
                Items = [new HubChatFolder { Id = "f1", Name = "Работа" }],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.FolderTabs.Count == 5);
        model.ActiveFolderKey = "f1";
        model.ToggleFolderManagerCommand.Execute(null);

        await ((NativeAsyncCommand)model.DeleteFolderCommand)
            .ExecuteAsync(model.CustomFolderTabs[0]);

        Assert.Equal("personal", model.ActiveFolderKey);
        Assert.Equal(["c1"], model.Conversations.Select(c => c.Id).ToArray());
    }

    [Fact]
    public async Task ConversationFolderMenuTogglesMembership()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatFolders = new HubChatFolderList
            {
                Items = [new HubChatFolder { Id = "f1", Name = "Работа" }],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        // Фоновый GET папок обгоняет список диалогов: подменю «В папку»
        // собирается повторной загрузкой, когда диалоги уже в _allConversations.
        await model.LoadAsync();
        await WaitFor(() => model.FolderTabs.Count == 5);

        var conversation = model.Conversations[0];
        var menuItem = Assert.Single(conversation.FolderMenuItems);
        Assert.False(menuItem.IsIncluded);

        await ((NativeAsyncCommand)menuItem.ToggleCommand).ExecuteAsync(null);
        Assert.Equal(("f1", "c1"), api.ChatFolderAddCalls.Single());
        // Ответ мутации — свежая карта членства: подменю пересобрано, галочка встала.
        await WaitFor(() => conversation.FolderMenuItems.Single().IsIncluded);

        await ((NativeAsyncCommand)conversation.FolderMenuItems.Single().ToggleCommand)
            .ExecuteAsync(null);
        Assert.Equal(("f1", "c1"), api.ChatFolderRemoveCalls.Single());
    }

    [Fact]
    public async Task FolderMembershipPanelReplacesConversationIds()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatFolders = new HubChatFolderList
            {
                Items = [new HubChatFolder { Id = "f1", Name = "Работа" }],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        await WaitFor(() => model.FolderTabs.Count == 5);

        var tab = model.CustomFolderTabs[0];
        model.OpenFolderMembershipCommand.Execute(tab);
        Assert.True(model.IsFolderMembershipOpen);
        Assert.Equal(2, model.FolderMembershipItems.Count);
        Assert.DoesNotContain(model.FolderMembershipItems, item => item.IsIncluded);

        model.FolderMembershipItems[0].IsIncluded = true;
        await ((NativeAsyncCommand)model.SaveFolderMembershipCommand).ExecuteAsync(null);

        var (folderId, ids) = Assert.Single(api.ChatFolderReplaceCalls);
        Assert.Equal("f1", folderId);
        Assert.Equal([model.FolderMembershipItems[0].ConversationId], ids);
        Assert.False(model.IsFolderMembershipOpen);
    }

    // ---- Стикеры ----

    [Fact]
    public async Task StickerPanelLoadsPacksAndSendsSticker()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatStickerPacks = new HubChatStickerPackList
            {
                Items =
                [
                    new HubChatStickerPack
                    {
                        Id = "pack1",
                        Title = "Базовый",
                        Stickers = [new HubChatSticker { Id = "s1", Emoji = "😺" }],
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.ToggleStickerPanelCommand).ExecuteAsync(null);

        Assert.True(model.IsStickerPanelOpen);
        var pack = Assert.Single(model.StickerPacks);
        Assert.Same(pack, model.SelectedStickerPack);
        var sticker = Assert.Single(pack.Stickers);

        await ((NativeAsyncCommand)sticker.SendCommand).ExecuteAsync(null);

        var (conversationId, stickerId, clientMessageId, replyTo) =
            Assert.Single(api.ChatStickerSendCalls);
        Assert.Equal("c1", conversationId);
        Assert.Equal("s1", stickerId);
        Assert.False(string.IsNullOrEmpty(clientMessageId));
        Assert.Null(replyTo);
        // Возвращённое сервером сообщение-стикер вставлено в ленту.
        Assert.Contains(model.Messages, m => m.Id == "sticker-msg-1");
    }

    [Fact]
    public async Task StickerSendWhileConversationChangesDoesNotTouchOtherThread()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("c1"), Conv("c2")],
            },
            ChatStickerPacks = new HubChatStickerPackList
            {
                Items =
                [
                    new HubChatStickerPack
                    {
                        Id = "pack1",
                        Stickers = [new HubChatSticker { Id = "s1" }],
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => !model.IsLoadingMessages);
        var c2 = model.Conversations.First(c => c.Id == "c2");

        await ((NativeAsyncCommand)model.ToggleStickerPanelCommand).ExecuteAsync(null);
        var sticker = model.SelectedStickerPack!.Stickers[0];

        // Переключаемся ДО ответа сервера: сообщение не должно вставиться в чужую ленту.
        var sendTask = ((NativeAsyncCommand)sticker.SendCommand).ExecuteAsync(null);
        model.SelectedConversation = c2;
        await sendTask;
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.DoesNotContain(model.Messages, m => m.Id == "sticker-msg-1");
    }

    [Fact]
    public async Task DifferentStickerSendsInParallelSameStickerDeduped()
    {
        // Web useChatStickerSending (D3 аудита): лок по ключу
        // conversationId:stickerId — второй разный стикер шлётся параллельно,
        // повторный клик по тому же в полёте игнорируется.
        var gateCalls = 0;
        var firstGate = new TaskCompletionSource();
        var secondGate = new TaskCompletionSource();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatStickerPacks = new HubChatStickerPackList
            {
                Items =
                [
                    new HubChatStickerPack
                    {
                        Id = "pack1",
                        Stickers =
                        [
                            new HubChatSticker { Id = "s1" },
                            new HubChatSticker { Id = "s2" },
                        ],
                    },
                ],
            },
        };
        api.ChatStickerSendDelay = () =>
            Interlocked.Increment(ref gateCalls) switch
            {
                1 => firstGate.Task,
                3 => secondGate.Task,
                _ => Task.CompletedTask,
            };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.ToggleStickerPanelCommand).ExecuteAsync(null);
        var pack = model.StickerPacks.First(p => p.Id == "pack1");

        var firstSend = ((NativeAsyncCommand)pack.Stickers[0].SendCommand).ExecuteAsync(null);
        // Второй стикер во время полёта первого — НЕ проглатывается (web-фикс D3).
        await ((NativeAsyncCommand)pack.Stickers[1].SendCommand).ExecuteAsync(null);
        Assert.True(model.IsSendingSticker);
        firstGate.SetResult();
        await firstSend;
        Assert.Equal(2, api.ChatStickerSendCalls.Count);
        Assert.False(model.IsSendingSticker);

        // Тот же стикер в полёте — дедуп: повторный клик не добавляет вызов.
        var thirdSend = ((NativeAsyncCommand)pack.Stickers[0].SendCommand).ExecuteAsync(null);
        var duplicate = ((NativeAsyncCommand)pack.Stickers[0].SendCommand).ExecuteAsync(null);
        await duplicate;
        // Третья отправка ещё на гейте API — счётчик вызовов не вырос от дубля.
        Assert.Equal(2, api.ChatStickerSendCalls.Count);
        secondGate.SetResult();
        await thirdSend;
        Assert.Equal(3, api.ChatStickerSendCalls.Count);
    }

    [Fact]
    public async Task StickerSendCollectsRecentPackFirstWithDedup()
    {
        // UI-031/web TelegramStickersTab: «Недавние» первым — дедуп, cap,
        // запись в per-user стор после успешной отправки.
        var store = new FakeRecentStickersStore();
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatStickerPacks = new HubChatStickerPackList
            {
                Items =
                [
                    new HubChatStickerPack
                    {
                        Id = "pack1",
                        Stickers =
                        [
                            new HubChatSticker { Id = "s1", Emoji = "😺" },
                            new HubChatSticker { Id = "s2", Emoji = "🐶" },
                        ],
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            RecentStickersStore = store,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);
        await ((NativeAsyncCommand)model.ToggleStickerPanelCommand).ExecuteAsync(null);

        var pack = Assert.Single(model.StickerPacks);
        await ((NativeAsyncCommand)pack.Stickers[1].SendCommand).ExecuteAsync(null);
        await ((NativeAsyncCommand)pack.Stickers[0].SendCommand).ExecuteAsync(null);

        var recents = model.StickerPacks[0];
        Assert.Equal("Недавние", recents.Title);
        Assert.Equal(
            ["s1", "s2"],
            recents.Stickers.Select(sticker => sticker.Id).ToArray());
        Assert.Equal(
            ["s1", "s2"],
            store.SaveCalls.Last().ToArray());

        // Повтор s2 — дедуп: s2 снова в начало, без дубля.
        await ((NativeAsyncCommand)recents.Stickers[1].SendCommand).ExecuteAsync(null);
        Assert.Equal(
            ["s2", "s1"],
            model.StickerPacks[0].Stickers.Select(sticker => sticker.Id).ToArray());
    }

    [Fact]
    public async Task StickerPanelPreloadsRecentsAndSelectsThemFirst()
    {
        var store = new FakeRecentStickersStore();
        store.StoredIds.AddRange(["s3", "s1", "missing"]);
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatStickerPacks = new HubChatStickerPackList
            {
                Items =
                [
                    new HubChatStickerPack
                    {
                        Id = "pack1",
                        Stickers =
                        [
                            new HubChatSticker { Id = "s1" },
                            new HubChatSticker { Id = "s3" },
                        ],
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime())
        {
            RecentStickersStore = store,
        };
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        await ((NativeAsyncCommand)model.ToggleStickerPanelCommand).ExecuteAsync(null);

        var recents = model.StickerPacks[0];
        Assert.Equal("Недавние", recents.Title);
        // «missing» не резолвится в загруженный пак — тихо пропускается.
        Assert.Equal(
            ["s3", "s1"],
            recents.Stickers.Select(sticker => sticker.Id).ToArray());
        Assert.Same(recents, model.SelectedStickerPack);
    }

    // ---- ИИ-ассистент и action_card ----

    [Fact]
    public async Task AiPanelLoadsBotsAndOpensConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatAiBots = new HubChatAiBotList
            {
                Items = [new HubChatAiBot { Id = "bot1", Title = "Аналитик" }],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        await ((NativeAsyncCommand)model.ToggleAiPanelCommand).ExecuteAsync(null);

        Assert.True(model.IsAiPanelOpen);
        var bot = Assert.Single(model.AiBots);
        Assert.Equal("Аналитик", bot.Title);
        Assert.Equal("Начать чат", bot.OpenText);

        await ((NativeAsyncCommand)bot.OpenCommand).ExecuteAsync(null);

        Assert.Equal(["bot1"], api.ChatAiOpenCalls);
        Assert.False(model.IsAiPanelOpen);
        var selected = model.SelectedConversation;
        Assert.NotNull(selected);
        Assert.Equal("ai", selected!.Kind);
        Assert.True(model.IsAiConversation);
        // AI-диалог виден и во «Все» — вкладка не сбрасывается на «Личные».
        Assert.Equal("all", model.ActiveFolderKey);
    }

    [Fact]
    public async Task AiStatusBarStopsAndRetriesRun()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("ai1", kind: "ai", title: "Ассистент")],
            },
            ChatAiStatus = new HubChatAiStatus { ConversationId = "ai1", Status = "running" },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];

        await WaitFor(() => api.ChatAiStatusCalls.Count > 0);
        await WaitFor(() => model.CanStopAiRun);
        Assert.True(model.HasAiStatus);
        Assert.Contains("отвечает", model.AiStatusText);

        // stop → cancelled: кнопка меняется на «Повторить».
        api.ChatAiStatus = new HubChatAiStatus { ConversationId = "ai1", Status = "cancelled" };
        await ((NativeAsyncCommand)model.StopAiRunCommand).ExecuteAsync(null);
        Assert.Equal(["ai1"], api.ChatAiStopCalls);
        Assert.True(model.CanRetryAiRun);
        Assert.False(model.CanStopAiRun);

        // retry → queued: возобновляется поллинг статуса.
        api.ChatAiStatus = new HubChatAiStatus { ConversationId = "ai1", Status = "queued" };
        await ((NativeAsyncCommand)model.RetryAiRunCommand).ExecuteAsync(null);
        Assert.Equal(["ai1"], api.ChatAiRetryCalls);
        await WaitFor(() => model.CanStopAiRun);
    }

    [Fact]
    public async Task AiResetContextPostsToApi()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items = [Conv("ai1", kind: "ai", title: "Ассистент")],
            },
            ChatAiStatus = new HubChatAiStatus { ConversationId = "ai1", Status = "completed" },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => api.ChatAiStatusCalls.Count > 0);

        await ((NativeAsyncCommand)model.ResetAiContextCommand).ExecuteAsync(null);

        Assert.Equal(["ai1"], api.ChatAiResetCalls);
    }

    [Fact]
    public async Task ActionCardHydratesIntoMessageAndConfirmCallsApi()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("ai1", kind: "ai")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "ai1", "Подтвердите импорт", DateTimeOffset.UtcNow) with
                    {
                        ActionCard = new HubChatActionCard
                        {
                            Id = "act1",
                            ActionType = "import_equipment",
                            Status = "pending",
                            Preview = JsonSerializer.Deserialize<JsonElement>(
                                "{\"title\":\"Импорт оборудования\",\"choices\":[{\"id\":\"ch1\",\"label\":\"Все\"}],\"formats\":[{\"id\":\"csv\",\"label\":\"CSV\"}]}"),
                            DatabaseId = "db-1",
                        },
                    },
                ],
            },
            ChatAiConfirmResult = new HubChatActionCard
            {
                Id = "act1",
                Status = "confirmed",
                ResultUrl = "https://hub.local/import/result",
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        var card = model.Messages[0].ActionCard;
        Assert.NotNull(card);
        Assert.True(card!.IsActionable);
        Assert.Equal("Импорт оборудования", card.Title);
        Assert.Equal("ch1", card.SelectedChoice?.Id);
        Assert.Equal("csv", card.SelectedFormat?.Id);

        card.ConfirmCommand.Execute(null);
        await WaitFor(() => api.ChatAiConfirmCalls.Count == 1);

        var (actionId, choice, format, scope) = api.ChatAiConfirmCalls[0];
        Assert.Equal("act1", actionId);
        Assert.Equal("ch1", choice);
        Assert.Equal("csv", format);
        Assert.Equal("db-1", scope);
        // Ответ API — терминальный статус карточки + ссылка на результат.
        await WaitFor(() => card.StatusText == "Подтверждено");
        Assert.False(card.IsActionable);
        Assert.True(card.HasResultUrl);
    }

    [Fact]
    public async Task ActionCardCancelCallsApiAndMarksCancelled()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("ai1", kind: "ai")] },
            ChatMessages = new HubChatMessageList
            {
                Items =
                [
                    Msg("m1", "ai1", "Подтвердите", DateTimeOffset.UtcNow) with
                    {
                        ActionCard = new HubChatActionCard { Id = "act9", Status = "pending" },
                    },
                ],
            },
            ChatAiCancelResult = new HubChatActionCard { Id = "act9", Status = "cancelled" },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);
        var card = model.Messages[0].ActionCard!;

        card.CancelCommand.Execute(null);

        await WaitFor(() => api.ChatAiCancelCalls.Count == 1);
        Assert.Equal("act9", api.ChatAiCancelCalls[0]);
        await WaitFor(() => card.StatusText == "Отменено");
        Assert.False(card.IsActionable);
    }

    [Fact]
    public async Task ActionCardArrivesViaHydratePatch()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("ai1", kind: "ai")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "ai1", "ожидает карточку", DateTimeOffset.UtcNow)],
            },
            HydrateResult = new HubChatThreadHydrateResult
            {
                Items =
                [
                    new HubChatThreadHydrateItem
                    {
                        MessageId = "m1",
                        ActionCard = new HubChatActionCard
                        {
                            Id = "act2",
                            Status = "pending",
                        },
                    },
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.Messages.Count == 1);

        await WaitFor(() => api.HydrateCalls.Count == 1);
        await WaitFor(() => model.Messages[0].HasActionCard);

        Assert.Equal("act2", model.Messages[0].ActionCard!.Id);
    }

    // ---- @mention-автокомплит (parity web ChatComposer getComposerMentionTrigger) ----

    [Fact]
    public void ParseMentionTriggerMatchesWebRules()
    {
        // '@' в начале строки или после пробела; запрос — непробельный до каретки.
        Assert.Equal((0, 1, ""), ChatViewModel.ParseMentionTrigger("@", 1)!.Value);
        Assert.Equal((7, 10, "ив"), ChatViewModel.ParseMentionTrigger("привет @ив", 10)!.Value);
        Assert.Equal((0, 3, "ив"), ChatViewModel.ParseMentionTrigger("@ив", 3)!.Value);

        // @ после непробела, пробел внутри запроса, отсутствие @, каретка до @.
        Assert.Null(ChatViewModel.ParseMentionTrigger("mail@x.ru", 9));
        Assert.Null(ChatViewModel.ParseMentionTrigger("@ив ан", 6));
        Assert.Null(ChatViewModel.ParseMentionTrigger("без меншна", 5));
        Assert.Null(ChatViewModel.ParseMentionTrigger("@ив", 0));
        Assert.Null(ChatViewModel.ParseMentionTrigger(null, 0));
    }

    [Fact]
    public void MentionHandlePrefersUsernameAndDerivesFromName()
    {
        Assert.Equal("ivan", ChatViewModel.MentionHandle("ivan", "Иван Иванов"));
        Assert.Equal("ivan", ChatViewModel.MentionHandle("@ivan", null));
        Assert.Equal("Иван_Иванов", ChatViewModel.MentionHandle(null, "Иван Иванов"));
        Assert.Equal("Anna_Maria", ChatViewModel.MentionHandle(null, "  Anna   Maria "));
        Assert.Equal(string.Empty, ChatViewModel.MentionHandle(null, null));
        Assert.Equal(string.Empty, ChatViewModel.MentionHandle(null, "  "));
    }

    [Fact]
    public void MentionMatchesUsesHandleAndDisplayNameLikeWeb()
    {
        Assert.True(ChatViewModel.MentionMatches("", "ivan", "Иван Иванов"));
        Assert.True(ChatViewModel.MentionMatches("iva", "ivan", "Иван Иванов"));
        Assert.True(ChatViewModel.MentionMatches("ИВАН", "ivan", "Иван Иванов"));
        Assert.True(ChatViewModel.MentionMatches("@pet", "petrov", "Пётр"));
        Assert.False(ChatViewModel.MentionMatches("пётр", "ivan", "Иван Иванов"));
    }

    [Fact]
    public async Task MentionPopupOpensInGroupFiltersAndInserts()
    {
        var api = MembersApiFixture("member");
        api.ConversationDetailResult = api.ConversationDetailResult! with
        {
            Members =
            [
                new HubChatMember
                {
                    User = new HubChatUser { Id = 7, FullName = "Я" },
                    MemberRole = "member",
                },
                new HubChatMember
                {
                    User = new HubChatUser { Id = 42, Username = "ivan", FullName = "Иван Иванов" },
                    MemberRole = "member",
                },
                new HubChatMember
                {
                    User = new HubChatUser { Id = 43, Username = "anna", FullName = "Анна Петрова" },
                    MemberRole = "moderator",
                },
            ],
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        model.ComposerText = "@";
        model.UpdateMentionTrigger(model.ComposerText, model.ComposerText.Length);

        await WaitFor(() => model.MentionSuggestions.Count == 2);
        Assert.True(model.IsMentionPopupOpen);
        // Себя нет в кандидатах — как currentUserId в web mentionCandidates.
        Assert.DoesNotContain(model.MentionSuggestions, m => m.UserId == 7);
        Assert.Equal("ivan", model.MentionSuggestions[0].Username);
        Assert.Equal("anna", model.MentionSuggestions[1].Username);
        Assert.Same(model.MentionSuggestions[0], model.SelectedMentionSuggestion);

        // ↓ — циклический выбор кандидата (web activeMentionIndex).
        model.MoveMentionSelection(1);
        Assert.Equal("anna", model.SelectedMentionSuggestion?.Username);
        model.MoveMentionSelection(1);
        Assert.Equal("ivan", model.SelectedMentionSuggestion?.Username);

        // Фильтр по запросу: haystack «handle имя» без учёта регистра.
        model.ComposerText = "@анн";
        model.UpdateMentionTrigger(model.ComposerText, model.ComposerText.Length);
        Assert.Equal("anna", Assert.Single(model.MentionSuggestions).Username);

        // Вставка «@handle » вместо триггера; каретка за вставкой.
        var caret = -1;
        model.RequestComposerCaret = index => caret = index;
        model.InsertMention(model.MentionSuggestions[0]);
        Assert.Equal("@anna ", model.ComposerText);
        Assert.Equal(6, caret);
        Assert.False(model.IsMentionPopupOpen);
        Assert.Empty(model.MentionSuggestions);
    }

    [Fact]
    public async Task MentionPopupIgnoresDirectChatAndClosesOnSwitch()
    {
        var api = MembersApiFixture("member");
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await api.RestoreSessionAsync(CancellationToken.None);
        await model.LoadAsync();
        model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
        var group = model.Conversations[0];

        model.SelectedConversation = null;
        model.SelectedConversation = group;
        await WaitFor(() => !model.IsLoadingMessages);

        model.ComposerText = "@";
        model.UpdateMentionTrigger(model.ComposerText, model.ComposerText.Length);
        await WaitFor(() => model.MentionSuggestions.Count == 2);
        Assert.True(model.IsMentionPopupOpen);
        var detailCalls = api.ConversationDetailCalls.Count;

        // Снятие выбора — диалог закрыт, попап гаснет.
        model.SelectedConversation = null;
        Assert.False(model.IsMentionPopupOpen);

        // Direct-диалог: меншн выключен, запрос участников не уходит (web тоже
        // не открывает список — кандидатов нет).
        var direct = new ConversationItemViewModel(new HubChatConversation
        {
            Id = "d1",
            Kind = "direct",
            Title = "Direct",
        });
        Assert.False(direct.IsGroupLike);
        model.ComposerText = "@ivan";
        model.SelectedConversation = direct;
        model.UpdateMentionTrigger(model.ComposerText, model.ComposerText.Length);
        Assert.False(model.IsMentionPopupOpen);
        Assert.Equal(detailCalls, api.ConversationDetailCalls.Count);
    }

    // ---- Порядок диалогов: закреплённые первыми ----

    [Fact]
    public async Task PinnedConversationsStayFirstAmongThemselvesByDate()
    {
        var now = DateTimeOffset.UtcNow;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList
            {
                Items =
                [
                    Conv("c1", lastAt: now),
                    Conv("p2", lastAt: now.AddDays(-10), pinned: true),
                    Conv("c2", lastAt: now.AddHours(-2)),
                    Conv("p1", lastAt: now.AddDays(-3), pinned: true),
                ],
            },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();

        // Закреплённые — строго раньше обычных и между собой по дате.
        Assert.Equal(["p1", "p2", "c1", "c2"],
            model.Conversations.Select(c => c.Id).ToArray());
    }

    // ---- UI-003: ошибка загрузки истории и повтор ----

    [Fact]
    public async Task HistoryTransportErrorShowsErrorStateNotEmptyClaim()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessagesException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages && model.HasHistoryError);

        Assert.True(model.HasHistoryError);
        Assert.False(model.IsMessagesEmpty);
        Assert.NotNull(model.HistoryErrorText);
        Assert.True(model.HasBannerError);
        Assert.Empty(model.Messages);
    }

    [Fact]
    public async Task BannerRetryReloadsHistoryOfCurrentConversation()
    {
        var calls = 0;
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessagesFactory = before =>
            {
                calls++;
                return new HubChatMessageList
                {
                    Items = [Msg("m1", "c1", "текст", DateTimeOffset.UtcNow)],
                };
            },
            ChatMessagesException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.HasHistoryError);

        api.ChatMessagesException = null;
        model.RetryCommand.Execute(null);
        await WaitFor(() => !model.HasHistoryError && model.Messages.Count == 1);

        // Фабрика вызывается только успешными запросами: 1 — повтор истории.
        Assert.Equal(1, calls);
        Assert.Equal("c1", api.LastMessagesConversationId);
        Assert.False(model.IsMessagesEmpty);
        Assert.False(model.HasBannerError);
    }

    [Fact]
    public async Task RetryHistoryCommandReloadsAndClearsError()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "c1", "текст", DateTimeOffset.UtcNow)],
            },
            ChatMessagesException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.HasHistoryError);

        api.ChatMessagesException = null;
        model.RetryHistoryCommand.Execute(null);
        await WaitFor(() => !model.HasHistoryError && model.Messages.Count == 1);

        Assert.Single(model.Messages);
        Assert.False(model.HasBannerError);
    }

    [Fact]
    public async Task SecondHistoryFailureKeepsErrorAndRetryAvailable()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessagesException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => model.HasHistoryError);

        model.RetryHistoryCommand.Execute(null);
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.True(model.HasHistoryError);
        Assert.False(model.IsMessagesEmpty);
        Assert.True(model.RetryHistoryCommand.CanExecute(null));
    }

    [Fact]
    public async Task SwitchingConversationClearsStaleHistoryError()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
        };
        api.ChatMessagesFactory = before =>
            api.LastMessagesConversationId == "c1"
                ? throw new HubApiException(HubApiErrorKind.Transport, "down")
                : new HubChatMessageList
                {
                    Items = [Msg("m2", "c2", "есть", DateTimeOffset.UtcNow)],
                };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.HasHistoryError);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.False(model.HasHistoryError);
        Assert.Single(model.Messages);
        Assert.Equal("c2", model.SelectedConversation.Id);
    }

    [Fact]
    public async Task LateRetryResponseDoesNotOverwriteNewConversation()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1"), Conv("c2")] },
            ChatMessagesException = new HubApiException(HubApiErrorKind.Transport, "down"),
        };
        var c1Gate = new TaskCompletionSource<HubChatMessageList>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations.First(c => c.Id == "c1");
        await WaitFor(() => model.HasHistoryError);

        // Повтор истории завис в полёте; пользователь в это время ушёл в c2.
        api.ChatMessagesException = null;
        api.ChatMessagesAsyncFactory = (id, _) =>
            id == "c1"
                ? c1Gate.Task
                : Task.FromResult(new HubChatMessageList
                {
                    Items = [Msg("m2", "c2", "есть", DateTimeOffset.UtcNow)],
                });
        model.RetryHistoryCommand.Execute(null);
        await WaitFor(() => api.LastMessagesConversationId == "c1" && model.IsLoadingMessages);

        model.SelectedConversation = model.Conversations.First(c => c.Id == "c2");
        await WaitFor(() => !model.IsLoadingMessages && model.Messages.Count == 1);

        c1Gate.SetResult(new HubChatMessageList
        {
            Items = [Msg("m1", "c1", "запоздалое", DateTimeOffset.UtcNow.AddMinutes(-1))],
        });
        await Task.Delay(100);

        Assert.Equal("c2", model.SelectedConversation.Id);
        Assert.Single(model.Messages);
        Assert.Equal("m2", model.Messages[0].Id);
        Assert.False(model.HasHistoryError);
    }

    // ---- UI-004: фокус и Esc в оверлеях чата ----

    private static System.Windows.Window ShowOffscreenView(System.Windows.FrameworkElement view)
    {
        var window = new System.Windows.Window
        {
            Content = view,
            ShowInTaskbar = false,
            WindowStartupLocation = System.Windows.WindowStartupLocation.Manual,
            Left = -30000,
            Top = -30000,
        };
        window.Show();
        window.UpdateLayout();
        return window;
    }

    private static void RaiseKey(System.Windows.UIElement target, System.Windows.Input.Key key)
    {
        var source = System.Windows.PresentationSource.FromVisual(target);
        target.RaiseEvent(new System.Windows.Input.KeyEventArgs(
            System.Windows.Input.Keyboard.PrimaryDevice,
            source,
            0,
            key)
        {
            RoutedEvent = System.Windows.UIElement.PreviewKeyDownEvent,
        });
    }

    [Fact]
    public void DeleteConfirmFocusesCancelAndTrapsTabInsideDialog()
    {
        RunOnSta(() =>
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList
                {
                    Items = [Msg("m1", "c1", "текст", DateTimeOffset.UtcNow, own: true)],
                },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            Pump(model.LoadAsync());
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => model.Messages.Count == 1, TimeSpan.FromSeconds(5));

            var view = new Native.Views.ChatView { DataContext = model };
            var window = ShowOffscreenView(view);
            try
            {
                Pump(((NativeAsyncCommand)model.DeleteMessageCommand).ExecuteAsync(model.Messages[0]));
                Assert.True(model.IsDeleteConfirmOpen);

                var cancel = (System.Windows.Controls.Button)view.FindName("DeleteCancelButton");
                PumpUntil(
                    () => ReferenceEquals(System.Windows.Input.Keyboard.FocusedElement, cancel),
                    TimeSpan.FromSeconds(5));
                Assert.True(ReferenceEquals(System.Windows.Input.Keyboard.FocusedElement, cancel));

                // Ловушка фокуса: у диалога TabNavigation=Cycle — Tab/Shift+Tab
                // не выводят фокус в фон под модалом.
                var trapFound = false;
                for (var parent = System.Windows.Media.VisualTreeHelper.GetParent(cancel);
                     parent is not null;
                     parent = System.Windows.Media.VisualTreeHelper.GetParent(parent))
                {
                    if (parent is System.Windows.Controls.Border border
                        && System.Windows.Input.KeyboardNavigation.GetTabNavigation(border)
                            == System.Windows.Input.KeyboardNavigationMode.Cycle)
                    {
                        trapFound = true;
                        break;
                    }
                }

                Assert.True(trapFound);

                // Enter в начальном состоянии (фокус на «Отмена») не удаляет.
                RaiseKey(cancel, System.Windows.Input.Key.Enter);
                Assert.Empty(api.DeletedMessages);
            }
            finally
            {
                window.Close();
            }
        });
    }

    [Fact]
    public void DeleteConfirmEscapeCancelsAndRestoresComposerFocus()
    {
        RunOnSta(() =>
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList
                {
                    Items = [Msg("m1", "c1", "текст", DateTimeOffset.UtcNow, own: true)],
                },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            Pump(model.LoadAsync());
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => model.Messages.Count == 1, TimeSpan.FromSeconds(5));

            var view = new Native.Views.ChatView { DataContext = model };
            var window = ShowOffscreenView(view);
            try
            {
                var composer = (System.Windows.Controls.TextBox)view.FindName("ComposerInput");
                Assert.True(composer.Focus());

                Pump(((NativeAsyncCommand)model.DeleteMessageCommand).ExecuteAsync(model.Messages[0]));
                var cancel = (System.Windows.Controls.Button)view.FindName("DeleteCancelButton");
                PumpUntil(
                    () => ReferenceEquals(System.Windows.Input.Keyboard.FocusedElement, cancel),
                    TimeSpan.FromSeconds(5));

                RaiseKey(cancel, System.Windows.Input.Key.Escape);

                Assert.False(model.IsDeleteConfirmOpen);
                Assert.Empty(api.DeletedMessages);
                Assert.True(ReferenceEquals(System.Windows.Input.Keyboard.FocusedElement, composer));
            }
            finally
            {
                window.Close();
            }
        });
    }

    [Fact]
    public void HeaderSearchFocusesQueryAndEscapeRestoresDraft()
    {
        RunOnSta(() =>
        {
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            Pump(model.LoadAsync());
            model.SelectedConversation = model.Conversations[0];

            var view = new Native.Views.ChatView { DataContext = model };
            var window = ShowOffscreenView(view);
            try
            {
                var composer = (System.Windows.Controls.TextBox)view.FindName("ComposerInput");
                var query = (System.Windows.Controls.TextBox)view.FindName("MessageSearchInput");
                var search = (System.Windows.Controls.Button)view.FindName("HeaderMessageSearchButton");
                model.ComposerText = "Несохранённый черновик";
                Assert.True(composer.Focus());

                var peer = new System.Windows.Automation.Peers.ButtonAutomationPeer(search);
                var invoke = (System.Windows.Automation.Provider.IInvokeProvider)peer.GetPattern(
                    System.Windows.Automation.Peers.PatternInterface.Invoke)!;
                invoke.Invoke();
                PumpUntil(() => model.IsMessageSearchOpen, TimeSpan.FromSeconds(5));
                Pump(view.Dispatcher.InvokeAsync(
                    () => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle).Task);
                Assert.True(query.IsKeyboardFocused);

                RaiseKey(query, System.Windows.Input.Key.Escape);
                Assert.False(model.IsMessageSearchOpen);
                Assert.True(composer.IsKeyboardFocused);
                Assert.Equal("Несохранённый черновик", composer.Text);
            }
            finally
            {
                window.Close();
            }
        });
    }

    [Fact]
    public void EscapeClosesOnlyTopmostOverlay_GroupSettingsUnderDeleteConfirm()
    {
        RunOnSta(() =>
        {
            var api = MembersApiFixture("owner");
            api.ChatMessages = new HubChatMessageList
            {
                Items = [Msg("m1", "g1", "моё", DateTimeOffset.UtcNow, own: true)],
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            Pump(api.RestoreSessionAsync(CancellationToken.None));
            Pump(model.LoadAsync());
            model.ActiveFolderKey = ChatViewModel.GroupsFolderKey;
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => !model.IsLoadingMessages && model.Messages.Count == 1, TimeSpan.FromSeconds(5));

            var view = new Native.Views.ChatView { DataContext = model };
            var window = ShowOffscreenView(view);
            try
            {
                var composer = (System.Windows.Controls.TextBox)view.FindName("ComposerInput");

                Pump(((NativeAsyncCommand)model.ToggleGroupSettingsCommand).ExecuteAsync(null));
                Assert.True(model.IsGroupSettingsOpen);

                // Модал поверх настроек: Esc обязан гасить верхний элемент.
                Pump(((NativeAsyncCommand)model.DeleteMessageCommand).ExecuteAsync(model.Messages[0]));
                Assert.True(model.IsDeleteConfirmOpen);
                Assert.True(model.IsGroupSettingsOpen);

                var cancel = (System.Windows.Controls.Button)view.FindName("DeleteCancelButton");
                RaiseKey(cancel, System.Windows.Input.Key.Escape);
                Assert.False(model.IsDeleteConfirmOpen);
                Assert.True(model.IsGroupSettingsOpen);

                RaiseKey(composer, System.Windows.Input.Key.Escape);
                Assert.False(model.IsGroupSettingsOpen);
            }
            finally
            {
                window.Close();
            }
        });
    }

    [Fact]
    public async Task RealEmptyHistoryShowsEmptyStateWithoutError()
    {
        var api = new FakeHubApiClient
        {
            ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
            ChatMessages = new HubChatMessageList { Items = [] },
        };
        var model = new ChatViewModel(api, new FakeChatRealtime());
        await model.LoadAsync();
        model.SelectedConversation = model.Conversations[0];
        await WaitFor(() => !model.IsLoadingMessages);

        Assert.True(model.IsMessagesEmpty);
        Assert.False(model.HasHistoryError);
        Assert.Null(model.HistoryErrorText);
    }

    private static HubChatMessage PollMsg(string id, string conversationId, bool own = false) =>
        new()
        {
            Id = id,
            ConversationId = conversationId,
            Kind = "poll",
            // Каноническое тело опроса — JSON; текстом показывать нельзя.
            Body = "{\"question\":\"Куда идём?\",\"options\":[\"Кино\",\"Кафе\"]}",
            CreatedAt = DateTimeOffset.UtcNow,
            IsOwn = own,
            Sender = new HubChatUser { Id = 7, Username = "peer", FullName = "Пётр" },
            Poll = new HubChatPoll
            {
                Question = "Куда идём?",
                Options =
                [
                    new HubChatPollOption { Text = "Кино", Votes = 0 },
                    new HubChatPollOption { Text = "Кафе", Votes = 0 },
                ],
                TotalVoters = 0,
            },
        };

    // ---- Производительность истории: виртуализация ленты ----

    [Fact]
    public void ScrollingNearTopLoadsOlderPageWithoutMovingVisibleMessage()
    {
        RunOnSta(() =>
        {
            var now = DateTimeOffset.UtcNow;
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessagesFactory = before => before is null
                    ? new HubChatMessageList
                    {
                        Items = Enumerable.Range(10, 40)
                            .Select(i => Msg($"m{i}", "c1", $"Сообщение {i}", now.AddMinutes(i)))
                            .ToList(),
                        HasOlder = true,
                        OlderCursorMessageId = "m10",
                    }
                    : new HubChatMessageList
                    {
                        Items = Enumerable.Range(0, 10)
                            .Select(i => Msg($"m{i}", "c1", $"Старая строка {i}\nВторая строка", now.AddMinutes(i)))
                            .ToList(),
                    },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            Pump(model.LoadAsync());
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => !model.IsLoadingMessages && model.Messages.Count == 40, TimeSpan.FromSeconds(5));

            var view = new Native.Views.ChatView { DataContext = model };
            var window = ShowOffscreenView(view);
            try
            {
                window.Width = 1024;
                window.Height = 640;
                window.UpdateLayout();
                var list = (System.Windows.Controls.ListBox)view.FindName("MessagesList");
                var scroller = Assert.IsType<System.Windows.Controls.ScrollViewer>(
                    list.Template.FindName("HistoryScrollViewer", list));
                var page = new TaskCompletionSource<HubChatMessageList>();
                var loadRequests = 0;
                api.ChatMessagesAsyncFactory = (_, before) =>
                {
                    Assert.Equal("m10", before);
                    loadRequests++;
                    return page.Task;
                };
                scroller.ScrollToEnd();
                PumpUntil(() => scroller.VerticalOffset > 250, TimeSpan.FromSeconds(5));
                Assert.True(scroller.VerticalOffset > 250, $"Extent={scroller.ExtentHeight}, viewport={scroller.ViewportHeight}");
                scroller.ScrollToVerticalOffset(100);
                PumpUntil(() => loadRequests > 0, TimeSpan.FromSeconds(5));
                Assert.Equal(1, loadRequests);
                page.SetException(new IOException("Ошибка запроса старых сообщений"));
                PumpUntil(() => model.HasOlderHistoryError && !model.IsLoadingOlder, TimeSpan.FromSeconds(5));
                Assert.True(model.HasOlderHistoryError);
                scroller.ScrollToVerticalOffset(65);
                PumpUntil(() => Math.Abs(scroller.VerticalOffset - 65) < 2, TimeSpan.FromSeconds(5));
                Assert.InRange(scroller.VerticalOffset, 63, 67);
                Assert.Equal(1, loadRequests);
                page = new TaskCompletionSource<HubChatMessageList>();
                var retry = Assert.IsType<System.Windows.Controls.Button>(view.FindName("RetryOlderHistoryButton"));
                var retryPeer = new System.Windows.Automation.Peers.ButtonAutomationPeer(retry);
                ((System.Windows.Automation.Provider.IInvokeProvider)retryPeer).Invoke();
                PumpUntil(() => loadRequests == 2, TimeSpan.FromSeconds(5));
                Assert.True(model.IsLoadingOlder);
                var anchor = model.Messages[3];
                var container = Assert.IsType<System.Windows.Controls.ListBoxItem>(
                    list.ItemContainerGenerator.ContainerFromItem(anchor));
                var y = container.TranslatePoint(new System.Windows.Point(), scroller).Y;
                page.SetResult(api.ChatMessagesFactory("m10"));
                PumpUntil(() => model.Messages.Count == 50 && !model.IsLoadingOlder, TimeSpan.FromSeconds(5));
                bool IsAnchorPreserved() =>
                    list.ItemContainerGenerator.ContainerFromItem(anchor) is System.Windows.FrameworkElement row
                    && Math.Abs(row.TranslatePoint(new System.Windows.Point(), scroller).Y - y) < 2;
                PumpUntil(IsAnchorPreserved, TimeSpan.FromSeconds(5));
                Assert.True(IsAnchorPreserved());
                Assert.Equal(2, loadRequests);
                Assert.False(model.HasOlderHistoryError);
                Assert.False(model.HasOlder);
            }
            finally
            {
                window.Close();
            }
        });
    }

    [Fact]
    public void PhotoPreviewKeepsBubbleHeightWhenDownloadCompletes()
    {
        RunOnSta(() =>
        {
            var photo = new TaskCompletionSource<byte[]>();
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList
                {
                    Items = [MediaMsg("m1", "p1", "Фото.png", "image")],
                },
                ImageDownloadAsyncFactory = path => path.Contains("attachments/p1/", StringComparison.Ordinal)
                    ? photo.Task
                    : Task.FromResult(Array.Empty<byte>()),
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            Pump(model.LoadAsync());
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => !model.IsLoadingMessages && model.Messages.Count == 1, TimeSpan.FromSeconds(5));

            var view = new Native.Views.ChatView { DataContext = model };
            var window = ShowOffscreenView(view);
            try
            {
                window.Width = 1024;
                window.Height = 600;
                window.UpdateLayout();
                var list = (System.Windows.Controls.ListBox)view.FindName("MessagesList");
                var message = Assert.Single(model.Messages);
                var attachment = Assert.Single(message.AttachmentItems);
                var row = Assert.IsType<System.Windows.Controls.ListBoxItem>(
                    list.ItemContainerGenerator.ContainerFromItem(message));
                var heightWhileLoading = row.ActualHeight;
                Assert.False(attachment.HasPreview);
                photo.SetResult(TestImageBytes.Png1X1);
                PumpUntil(() => attachment.HasPreview, TimeSpan.FromSeconds(5));
                Assert.True(attachment.HasPreview);
                window.UpdateLayout();
                Assert.InRange(row.ActualHeight, heightWhileLoading - 1, heightWhileLoading + 1);
                attachment.OpenCommand.Execute(null);
                PumpUntil(() => model.MediaViewerImage is not null, TimeSpan.FromSeconds(5));
                Assert.True(model.IsMediaViewerOpen);
                Assert.NotNull(model.MediaViewerImage);
                Assert.Equal("Фото.png", model.MediaViewerTitle);
            }
            finally
            {
                window.Close();
            }
        });
    }

    [Fact]
    public void LongHistoryRealizesOnlyVisibleMessageItems()
    {
        RunOnSta(() =>
        {
            // 500 сообщений в одном диалоге — лента обязана держать в визуальном
            // дереве только видимые элементы (VirtualizingStackPanel + Recycling).
            var messages = Enumerable.Range(1, 500)
                .Select(i => Msg(
                    $"m{i}",
                    "c1",
                    $"сообщение {i}",
                    DateTimeOffset.UtcNow.AddMinutes(-i)))
                .ToList();
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = [Conv("c1")] },
                ChatMessages = new HubChatMessageList { Items = messages },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            Pump(model.LoadAsync());
            model.SelectedConversation = model.Conversations[0];
            PumpUntil(() => model.Messages.Count == 500, TimeSpan.FromSeconds(15));

            var view = new Native.Views.ChatView { DataContext = model };
            var window = ShowOffscreenView(view);
            try
            {
                // Явный размер окна — иначе viewport ListBox не ограничен.
                window.Width = 1024;
                window.Height = 640;
                window.UpdateLayout();

                var list = (System.Windows.Controls.ListBox)view.FindName("MessagesList");
                Assert.NotNull(list);
                PumpUntil(() => list.Items.Count == 500, TimeSpan.FromSeconds(10));

                var realized = 0;
                var stack = new Stack<System.Windows.DependencyObject>();
                stack.Push(list);
                while (stack.Count > 0)
                {
                    var node = stack.Pop();
                    if (node is System.Windows.Controls.ListBoxItem)
                    {
                        realized++;
                    }

                    var count = System.Windows.Media.VisualTreeHelper.GetChildrenCount(node);
                    for (var i = 0; i < count; i++)
                    {
                        stack.Push(System.Windows.Media.VisualTreeHelper.GetChild(node, i));
                    }
                }

                // Видимых строк при 640px — порядка десятка; без виртуализации
                // реализовались бы все 500 контейнеров.
                Assert.InRange(realized, 1, 60);
            }
            finally
            {
                window.Close();
            }
        });
    }

    [Fact]
    public void LongConversationListRealizesOnlyVisibleRows()
    {
        RunOnSta(() =>
        {
            // UI-007: плоский шаблон списка давал бесконечную меру — создавался
            // контейнер на каждый из 500+ диалогов. Теперь список ограничен
            // вьюпортом колонки и держит только видимые строки.
            var conversations = Enumerable.Range(1, 500)
                .Select(i => Conv($"c{i}"))
                .ToList();
            var api = new FakeHubApiClient
            {
                ChatConversations = new HubChatConversationList { Items = conversations },
            };
            var model = new ChatViewModel(api, new FakeChatRealtime());
            Pump(model.LoadAsync());
            PumpUntil(() => model.Conversations.Count == 500, TimeSpan.FromSeconds(15));

            var view = new Native.Views.ChatView { DataContext = model };
            var window = ShowOffscreenView(view);
            try
            {
                window.Width = 1024;
                window.Height = 640;
                window.UpdateLayout();

                var list = (System.Windows.Controls.ListBox)view.FindName("ConversationList");
                Assert.NotNull(list);
                PumpUntil(() => list.Items.Count == 500, TimeSpan.FromSeconds(10));
                window.UpdateLayout();

                var realized = 0;
                var stack = new Stack<System.Windows.DependencyObject>();
                stack.Push(list);
                while (stack.Count > 0)
                {
                    var node = stack.Pop();
                    if (node is System.Windows.Controls.ListBoxItem)
                    {
                        realized++;
                    }

                    var count = System.Windows.Media.VisualTreeHelper.GetChildrenCount(node);
                    for (var i = 0; i < count; i++)
                    {
                        stack.Push(System.Windows.Media.VisualTreeHelper.GetChild(node, i));
                    }
                }

                // Видимых строк при 640px — порядка десятка; без виртуализации
                // реализовались бы все 500 контейнеров (до исправления — 501/501).
                Assert.InRange(realized, 1, 60);
            }
            finally
            {
                window.Close();
            }
        });
    }

    private static HubChatConversation Conv(
        string id,
        DateTimeOffset? lastAt = null,
        bool pinned = false,
        int unread = 0,
        string kind = "direct",
        string? title = null) =>
        new()
        {
            Id = id,
            Kind = kind,
            Title = title ?? "Диалог " + id,
            LastMessageAt = lastAt ?? DateTimeOffset.UtcNow,
            LastMessagePreview = "preview-" + id,
            IsPinned = pinned,
            UnreadCount = unread,
            DirectPeer = kind == "direct"
                ? new HubChatUser { Id = 9, Username = "peer-" + id, FullName = "Пользователь " + id }
                : null,
        };

    private static HubChatMessage Msg(
        string id,
        string conversationId,
        string body,
        DateTimeOffset createdAt,
        bool own = false) =>
        new()
        {
            Id = id,
            ConversationId = conversationId,
            Kind = "text",
            Body = body,
            CreatedAt = createdAt,
            IsOwn = own,
            Sender = new HubChatUser { Id = 7, Username = "peer", FullName = "Пётр" },
        };

    private static async Task WaitFor(Func<bool> condition, TimeSpan? timeout = null)
    {
        var limit = timeout ?? TimeSpan.FromSeconds(3);
        var elapsed = TimeSpan.Zero;
        var step = TimeSpan.FromMilliseconds(20);
        while (elapsed < limit)
        {
            if (condition())
            {
                return;
            }

            await Task.Delay(step);
            elapsed += step;
        }

        Assert.True(condition(), "Условие не выполнено за отведённое время.");
    }

    // ─── WEB-02: режимы сайдбара (web useChatSidebarSizing) ───────────────

    [Fact]
    public void SidebarModeNormalizesAndNotifies()
    {
        var model = new ChatViewModel(new FakeHubApiClient(), new FakeChatRealtime());
        var persisted = new List<string>();
        model.SidebarModeChanged += persisted.Add;

        Assert.Equal("expanded", model.SidebarMode);
        Assert.True(model.SidebarExpanded);
        Assert.False(model.SidebarAvatarOnlyRows);

        model.SetSidebarMode("compact");
        Assert.Equal("compact", model.SidebarMode);
        Assert.True(model.SidebarCompact);
        Assert.False(model.SidebarAvatarOnlyRows);
        Assert.Equal(["compact"], persisted);

        model.SetSidebarMode("collapsed");
        Assert.True(model.SidebarCollapsed);
        Assert.True(model.SidebarAvatarOnlyRows);

        model.SetSidebarMode("bogus");
        Assert.Equal("expanded", model.SidebarMode);
        Assert.Equal(["compact", "collapsed", "expanded"], persisted);
    }

    [Fact]
    public void SidebarAutoCollapseHoldsUntilUserExpands()
    {
        var model = new ChatViewModel(new FakeHubApiClient(), new FakeChatRealtime());

        // Контейнер < CHAT_SIDEBAR_MIN + CHAT_THREAD_MIN (620) — авто-рейл.
        model.UpdateSidebarAutoCollapse(true);
        Assert.True(model.SidebarCollapsed);

        // Явное разворачивание запоминается в сессии: повторное сужение не сворачивает.
        model.SetSidebarMode("expanded");
        model.UpdateSidebarAutoCollapse(true);
        Assert.True(model.SidebarExpanded);
    }

    [Fact]
    public void SidebarSearchExpandRestoresPersistedMode()
    {
        var model = new ChatViewModel(new FakeHubApiClient(), new FakeChatRealtime());
        model.SetSidebarMode("compact");

        model.SetSidebarSearchExpanded(true);
        Assert.True(model.SidebarExpanded);
        Assert.True(model.SidebarSearchExpanded);
        Assert.Equal("compact", model.SidebarMode);

        model.SetSidebarSearchExpanded(false);
        Assert.True(model.SidebarCompact);
    }

    [Fact]
    public void SidebarModeCommandMapsParameters()
    {
        var model = new ChatViewModel(new FakeHubApiClient(), new FakeChatRealtime());

        model.SetSidebarModeCommand.Execute("collapsed");
        Assert.True(model.SidebarCollapsed);
        model.SetSidebarModeCommand.Execute(null);
        Assert.True(model.SidebarExpanded);
    }
}




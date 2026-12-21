﻿using System.Text.Json;
using Hub.Desktop.Downloads;
using Hub.Desktop.Interop;
using Hub.Desktop.Printing;
using Hub.Desktop.Shell;
using Hub.Desktop.Transfers;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class DesktopBridgeProtocolTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void NotificationResultPreservesIdAndActualDeliveryOutcome(bool accepted)
    {
        using var document = JsonDocument.Parse(DesktopBridgeProtocol.CreateNotificationResultMessage("chat:ack", accepted));
        var root = document.RootElement;
        Assert.Equal(4, root.EnumerateObject().Count());
        Assert.Equal("notification.result", root.GetProperty("type").GetString());
        Assert.Equal(1, root.GetProperty("version").GetInt32());
        Assert.Equal("chat:ack", root.GetProperty("id").GetString());
        Assert.Equal(accepted, root.GetProperty("accepted").GetBoolean());
    }

    [Fact]
    public void AcceptsExactReadyMessageForCurrentVersion()
    {
        var parsed = DesktopBridgeProtocol.TryParseInbound(
            """{"type":"desktop.ready","version":1}""",
            out var message);

        Assert.True(parsed);
        Assert.Equal(DesktopInboundMessageType.Ready, message.Type);
        Assert.Null(message.Notification);
    }

    [Fact]
    public void AcceptsExactNotificationMessageForCurrentVersion()
    {
        var parsed = DesktopBridgeProtocol.TryParseInbound(
            """{"type":"notification.show","version":1,"id":"chat:msg:42","title":"Иван","body":"Новое сообщение","route":"/chat?conversation=7&message=42"}""",
            out var message);

        Assert.True(parsed);
        Assert.Equal(DesktopInboundMessageType.ShowNotification, message.Type);
        Assert.Equal(
            new DesktopNotificationRequest(
                "chat:msg:42",
                "Иван",
                "Новое сообщение",
                "/chat?conversation=7&message=42"),
            message.Notification);
    }

    [Fact]
    public void AcceptsExactOpenDownloadedFileMessage()
    {
        var parsed = DesktopBridgeProtocol.TryParseInbound(
            """{"type":"file.openDownloaded","version":1}""",
            out var message);

        Assert.True(parsed);
        Assert.Equal(DesktopInboundMessageType.OpenDownloadedFile, message.Type);
    }

    [Theory]
    [InlineData("open", DesktopDownloadedFileAction.Open)]
    [InlineData("print", DesktopDownloadedFileAction.Print)]
    [InlineData("copy", DesktopDownloadedFileAction.Copy)]
    [InlineData("saveAs", DesktopDownloadedFileAction.SaveAs)]
    public void AcceptsStrictPreparedDownloadActions(
        string action,
        DesktopDownloadedFileAction expected)
    {
        var json = JsonSerializer.Serialize(new
        {
            type = "file.prepareDownload",
            version = 1,
            action,
        });

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var message));
        Assert.Equal(DesktopInboundMessageType.PrepareDownloadedFile, message.Type);
        Assert.Equal(expected, message.DownloadedFileAction);
    }

    [Fact]
    public void AcceptsExactShellStatusMessage()
    {
        var parsed = DesktopBridgeProtocol.TryParseInbound(
            """{"type":"shell.status","version":1,"authenticated":true,"online":true,"unread_total":7,"chat_unread":4,"mail_unread":2,"tasks_attention":1}""",
            out var message);

        Assert.True(parsed);
        Assert.Equal(DesktopInboundMessageType.UpdateShellStatus, message.Type);
        Assert.Equal(
            new DesktopShellStatus(
                Authenticated: true,
                Online: true,
                UnreadTotal: 7,
                ChatUnread: 4,
                MailUnread: 2,
                TasksAttention: 1),
            message.ShellStatus);
    }

    [Fact]
    public void AcceptsExactQuickRoutesMessage()
    {
        var parsed = DesktopBridgeProtocol.TryParseInbound(
            """{"type":"shell.quickRoutes","version":1,"routes":[{"id":"tasks","label":"Задачи","route":"/tasks","badge":3},{"id":"mail","label":"Почта","route":"/mail","badge":2}]}""",
            out var message);

        Assert.True(parsed);
        Assert.Equal(DesktopInboundMessageType.UpdateQuickRoutes, message.Type);
        Assert.Equal(
            new[]
            {
                new DesktopQuickRoute("tasks", "Задачи", "/tasks", 3),
                new DesktopQuickRoute("mail", "Почта", "/mail", 2),
            },
            message.QuickRoutes);
    }

    [Theory]
    [InlineData("light", DesktopThemeMode.Light)]
    [InlineData("dark", DesktopThemeMode.Dark)]
    [InlineData("high-contrast", DesktopThemeMode.HighContrast)]
    public void AcceptsExactThemeMessage(string mode, DesktopThemeMode expected)
    {
        var parsed = DesktopBridgeProtocol.TryParseInbound(
            $$"""{"type":"appearance.theme","version":1,"mode":"{{mode}}"}""",
            out var message);

        Assert.True(parsed);
        Assert.Equal(DesktopInboundMessageType.SetTheme, message.Type);
        Assert.Equal(expected, message.ThemeMode);
    }

    [Theory]
    [InlineData("{}")]
    [InlineData("null")]
    [InlineData("{\"type\":\"desktop.ready\",\"version\":2}")]
    [InlineData("{\"type\":\"desktop.unknown\",\"version\":1}")]
    [InlineData("{\"type\":\"appearance.theme\",\"version\":1,\"mode\":\"system\"}")]
    [InlineData("{\"type\":\"file.prepareDownload\",\"version\":1,\"action\":\"execute\"}")]
    [InlineData("{\"type\":\"shell.status\",\"version\":1,\"authenticated\":true,\"online\":true,\"unread_total\":-1,\"chat_unread\":0,\"mail_unread\":0,\"tasks_attention\":0}")]
    [InlineData("{\"type\":\"shell.status\",\"version\":1,\"authenticated\":true,\"online\":true,\"unread_total\":10000,\"chat_unread\":0,\"mail_unread\":0,\"tasks_attention\":0}")]
    [InlineData("{\"type\":\"shell.status\",\"version\":1,\"authenticated\":true,\"online\":true,\"unread_total\":1.5,\"chat_unread\":0,\"mail_unread\":0,\"tasks_attention\":0}")]
    [InlineData("{\"type\":\"shell.quickRoutes\",\"version\":1,\"routes\":[{\"id\":\"bad id\",\"label\":\"Bad\",\"route\":\"/tasks\",\"badge\":0}]}")]
    [InlineData("{\"type\":\"shell.quickRoutes\",\"version\":1,\"routes\":[{\"id\":\"tasks\",\"label\":\"Tasks\",\"route\":\"https://evil.example\",\"badge\":0}]}")]
    [InlineData("{\"type\":\"shell.quickRoutes\",\"version\":1,\"routes\":[{\"id\":\"tasks\",\"label\":\"Tasks\",\"route\":\"/tasks\",\"badge\":-1}]}")]
    [InlineData("{\"type\":\"shell.quickRoutes\",\"version\":1,\"routes\":[{\"id\":\"tasks\",\"label\":\"Tasks\",\"route\":\"/tasks\",\"badge\":0},{\"id\":\"tasks\",\"label\":\"Duplicate\",\"route\":\"/mail\",\"badge\":0}]}")]
    [InlineData("{\"type\":\"notification.show\",\"version\":1,\"id\":\"chat:1\",\"title\":\"Title\",\"body\":\"Body\",\"route\":\"https://evil.example/chat\"}")]
    [InlineData("{\"type\":\"notification.show\",\"version\":1,\"id\":\"chat 1\",\"title\":\"Title\",\"body\":\"Body\",\"route\":\"/chat\"}")]
    [InlineData("{\"type\":\"notification.show\",\"version\":1,\"id\":\"chat:1\",\"title\":\"Title\",\"body\":\"\",\"route\":\"/chat\"}")]
    [InlineData("{\"type\":\"desktop.ready\",\"version\":1")]
    public void RejectsInvalidOrUnknownMessages(string json)
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Theory]
    // Неизвестные ключи игнорируются во всех входящих сообщениях: аддитивная эволюция
    // протокола не должна ломать кросс-версионные пары фронтенд/desktop. Семантика
    // известных ключей при этом не меняется — «command»/«path» ни во что не превращаются.
    [InlineData("{\"type\":\"desktop.ready\",\"version\":1,\"command\":\"open\"}", DesktopInboundMessageType.Ready)]
    [InlineData("{\"type\":\"appearance.theme\",\"version\":1,\"mode\":\"dark\",\"command\":\"open\"}", DesktopInboundMessageType.SetTheme)]
    [InlineData("{\"type\":\"file.openDownloaded\",\"version\":1,\"path\":\"C:\\\\Windows\\\\System32\\\\cmd.exe\"}", DesktopInboundMessageType.OpenDownloadedFile)]
    [InlineData("{\"type\":\"document.printCurrent\",\"version\":1,\"html\":\"<p>x</p>\"}", DesktopInboundMessageType.PrintCurrentDocument)]
    [InlineData("{\"type\":\"remote.vncPreflight\",\"version\":1,\"uri\":\"vnc://host?token=secret\"}", DesktopInboundMessageType.VncPreflight)]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"chat:7\",\"extra\":1}", DesktopInboundMessageType.ClearNotificationGroup)]
    public void ToleratesUnknownAdditiveKeysWithoutChangingSemantics(string json, DesktopInboundMessageType expectedType)
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var message));
        Assert.Equal(expectedType, message.Type);

        // Параметры из неизвестных ключей не материализуются ни в каком виде.
        if (expectedType == DesktopInboundMessageType.ClearNotificationGroup)
        {
            Assert.Equal("chat:7", message.NotificationGroup);
        }
    }

    [Fact]
    public void ToleratesUnknownAdditiveKeysInShellStatusAndNestedObjects()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"shell.status","version":1,"authenticated":true,"online":true,"unread_total":1,"chat_unread":0,"mail_unread":0,"tasks_attention":0,"command":"open"}""",
            out var status));
        Assert.Equal(1, status.ShellStatus!.UnreadTotal);

        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"shell.quickRoutes","version":1,"future":true,"routes":[{"id":"tasks","label":"Tasks","route":"/tasks","badge":2,"icon":"future-addition"}]}""",
            out var routes));
        Assert.Equal(new[] { new DesktopQuickRoute("tasks", "Tasks", "/tasks", 2) }, routes.QuickRoutes);

        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"workspace.chrome","version":1,"documents":[{"id":"a","title":"t","dirty":false,"x":1}],"activeId":"a","history":false,"extra":1}""",
            out var chrome));
        Assert.Single(chrome.WorkspaceChrome!.Documents);

        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"workspace.chrome","version":1,"documents":[],"activeId":"","history":false,"status":{"save":"clean","phase":"ready","offline":false,"busy":false,"savedAt":0,"othersCount":0,"others":[],"docType":"word","message":"","warning":"","x":1}}""",
            out var chromeStatus));
        Assert.NotNull(chromeStatus.WorkspaceChrome!.Status);
    }

    [Fact]
    public void RejectsOversizedMessages()
    {
        var json = new string('x', DesktopBridgeProtocol.MaximumInboundMessageLength + 1);

        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void CreatesAccessibilityMessage()
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateAccessibilityMessage(true, true, "High Contrast Black"));
        var root = document.RootElement;

        Assert.Equal("desktop.accessibility", root.GetProperty("type").GetString());
        Assert.Equal(DesktopBridgeProtocol.CurrentVersion, root.GetProperty("version").GetInt32());
        Assert.True(root.GetProperty("highContrast").GetBoolean());
        Assert.True(root.GetProperty("reducedMotion").GetBoolean());
        Assert.Equal("High Contrast Black", root.GetProperty("scheme").GetString());
    }

    [Fact]
    public void CreatesAccessibilityMessageWithNullScheme()
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateAccessibilityMessage(false, false, null));
        var root = document.RootElement;

        Assert.Equal("desktop.accessibility", root.GetProperty("type").GetString());
        Assert.False(root.GetProperty("highContrast").GetBoolean());
        Assert.False(root.GetProperty("reducedMotion").GetBoolean());
        Assert.Null(root.GetProperty("scheme").GetString());
    }

    [Fact]
    public void CreatesMinimalHostReadyMessage()
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateHostReadyMessage(true, "ivanov"));
        var root = document.RootElement;

        Assert.Equal("desktop.hostReady", root.GetProperty("type").GetString());
        Assert.Equal(DesktopBridgeProtocol.CurrentVersion, root.GetProperty("version").GetInt32());
        Assert.True(root.GetProperty("capabilities").GetProperty("notifications").GetBoolean());
        Assert.Equal("ivanov", root.GetProperty("windowsUsername").GetString());
        Assert.Equal(4, root.EnumerateObject().Count());
        Assert.Single(root.GetProperty("capabilities").EnumerateObject());
    }

    [Fact]
    public void OmitsInvalidWindowsUsernameValue()
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateHostReadyMessage(
                true,
                new string('x', DesktopBridgeProtocol.MaximumWindowsUsernameLength + 1)));

        Assert.Equal(JsonValueKind.Null, document.RootElement.GetProperty("windowsUsername").ValueKind);
    }

    [Fact]
    public void AdvertisesNotificationClearGroupOnlyWhenNotificationsAreAvailable()
    {
        static string[] Capabilities(bool available)
        {
            using var document = JsonDocument.Parse(
                DesktopBridgeProtocol.CreateCapabilitiesMessage(available));
            return document.RootElement.GetProperty("capabilities")
                .EnumerateArray()
                .Select(item => item.GetString()!)
                .ToArray();
        }

        var available = Capabilities(true);
        Assert.Contains("notification-clear-group", available);
        Assert.True(available.Length <= 16);
        Assert.All(available, item => Assert.Matches("^[a-z][a-z0-9-]*$", item));
        Assert.DoesNotContain("notification-clear-group", Capabilities(false));
    }

    [Fact]
    public void ParsesNotificationClearGroupCommand()
    {
        var parsed = DesktopBridgeProtocol.TryParseInbound(
            "{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"chat:7f3c-a.b_c:d\"}",
            out var message);

        Assert.True(parsed);
        Assert.Equal(DesktopInboundMessageType.ClearNotificationGroup, message.Type);
        Assert.Equal("chat:7f3c-a.b_c:d", message.NotificationGroup);
        Assert.Null(message.Notification);
    }

    [Fact]
    public void AcceptsTaskGroupAtMaximumLength()
    {
        var group = "task:" + new string('a', 59);
        Assert.Equal(64, group.Length);

        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            $"{{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"{group}\"}}",
            out var message));
        Assert.Equal(group, message.NotificationGroup);
    }

    [Theory]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":2,\"group\":\"chat:7\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"group\":\"chat:7\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":7}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":null}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"chat:\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"chat:a b\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"chat:a/b\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"chat:a#b\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"mail:7\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"Chat:7\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"chat#abc\"}")]
    [InlineData("{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"chat:\u0007\"}")]
    public void RejectsInvalidNotificationClearGroupCommand(string json)
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void RejectsNotificationClearGroupLongerThanSixtyFourCharacters()
    {
        var group = "chat:" + new string('a', 60);
        Assert.Equal(65, group.Length);

        Assert.False(DesktopBridgeProtocol.TryParseInbound(
            $"{{\"type\":\"notification.clearGroup\",\"version\":1,\"group\":\"{group}\"}}",
            out _));
    }

    [Fact]
    public void CreatesSeparateStrictCapabilitiesMessage()
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateCapabilitiesMessage(false));
        var root = document.RootElement;

        Assert.Equal("desktop.capabilities", root.GetProperty("type").GetString());
        Assert.Equal(DesktopBridgeProtocol.CurrentVersion, root.GetProperty("version").GetInt32());
        Assert.Equal(
            new[]
            {
                "command-palette",
                "desktop-actions",
                "equipment-qr-print",
                "file-actions-v2",
                "file-actions-v3",
                "file-actions-v4",
                "mail-compose-window",
                "microphone-diagnostics",
                "print-document",
                "print",
                "quick-routes",
                "shell-status",
                "vnc-preflight",
                "workspace-window",
            },
            root.GetProperty("capabilities")
                .EnumerateArray()
                .Select(item => item.GetString()!)
                .ToArray());
        Assert.Equal(3, root.EnumerateObject().Count());
    }

    [Fact]
    public void ParsesOnlyStrictMailComposeWindowRoutes()
    {
        const string json = """{"type":"mail.composeWindow.open","version":1,"requestId":"req-1","route":"/mail/compose?draft_id=draft-1&mailbox_id=mb-1"}""";

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var message));
        Assert.Equal(DesktopInboundMessageType.OpenMailComposeWindow, message.Type);
        Assert.Equal("req-1", message.MailComposeWindow?.RequestId);
        Assert.Equal("/mail/compose?draft_id=draft-1&mailbox_id=mb-1", message.MailComposeWindow?.Route);

        Assert.False(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"mail.composeWindow.open","version":1,"requestId":"req-2","route":"/mail?draft_id=draft-1"}""",
            out _));
        Assert.False(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"mail.composeWindow.open","version":1,"requestId":"req-3","route":"/mail/compose?draft_id=draft-1&extra=x"}""",
            out _));
        Assert.False(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"mail.composeWindow.open","version":1,"requestId":"req-4","route":"/mail/compose?draft_id=draft-1#unsafe"}""",
            out _));
        Assert.False(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"mail.composeWindow.open","version":1,"requestId":"req-5","route":"/mail/compose?draft_id=draft%0A1"}""",
            out _));
    }

    [Fact]
    public void ParsesOnlyTheEditorRouteForTheWorkspaceWindow()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"workspace.window.open","version":1,"requestId":"req-1","route":"/my-files/edit/9f8a-7b_c"}""",
            out var message));
        Assert.Equal(DesktopInboundMessageType.OpenWorkspaceWindow, message.Type);
        Assert.Equal("req-1", message.WorkspaceWindow?.RequestId);
        Assert.Equal("/my-files/edit/9f8a-7b_c", message.WorkspaceWindow?.Route);

        foreach (var route in new[]
        {
            "/my-files",
            "/my-files/edit/",
            "/my-files/edit/abc?x=1",
            "/my-files/edit/abc#frag",
            "/my-files/edit/abc/def",
            "/my-files/edit/%2e%2e",
            "/mail/compose?draft_id=d1",
            "//evil.example/my-files/edit/abc",
            "/my-files/edit/" + new string('a', 65),
        })
        {
            var json = "{\"type\":\"workspace.window.open\",\"version\":1,\"requestId\":\"req-2\",\"route\":\"" + route + "\"}";
            Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _), route);
        }

        using var result = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateWorkspaceWindowResultMessage("req-1", "activated"));
        Assert.Equal("workspace.window.result", result.RootElement.GetProperty("type").GetString());
        Assert.Equal("activated", result.RootElement.GetProperty("status").GetString());
    }

    [Fact]
    public void ParsesWorkspaceChromeSnapshot()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"workspace.chrome","version":1,"documents":[{"id":"doc-1","title":"Отчёт.xlsx","dirty":true},{"id":"doc_2","title":"","dirty":false}],"activeId":"doc-1","history":true}""",
            out var message));

        Assert.Equal(DesktopInboundMessageType.UpdateWorkspaceChrome, message.Type);
        var chrome = message.WorkspaceChrome;
        Assert.NotNull(chrome);
        Assert.Equal(2, chrome.Documents.Count);
        Assert.Equal("doc-1", chrome.Documents[0].Id);
        Assert.Equal("Отчёт.xlsx", chrome.Documents[0].Title);
        Assert.True(chrome.Documents[0].Dirty);
        Assert.Equal(string.Empty, chrome.Documents[1].Title);
        Assert.Equal("doc-1", chrome.ActiveId);
        Assert.True(chrome.HistoryEnabled);

        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"workspace.chrome","version":1,"documents":[],"activeId":"","history":false}""",
            out var empty));
        Assert.Empty(empty.WorkspaceChrome!.Documents);
        Assert.Equal(string.Empty, empty.WorkspaceChrome.ActiveId);

        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"workspace.chrome","version":1,"documents":[{"id":"doc-1","title":"Отчёт.xlsx","dirty":false}],"activeId":"doc-1","history":true,"status":{"save":"submitted","phase":"ready","offline":false,"busy":false,"savedAt":1762444800000,"othersCount":3,"others":["Мария","Иван"],"docType":"cell","message":"","warning":""}}""",
            out var withStatus));
        var status = withStatus.WorkspaceChrome!.Status;
        Assert.NotNull(status);
        Assert.Equal("submitted", status.Save);
        Assert.Equal("ready", status.Phase);
        Assert.Equal(1762444800000, status.SavedAt);
        Assert.Equal(3, status.OthersCount);
        Assert.Equal(new[] { "Мария", "Иван" }, status.Others);
        Assert.Equal("cell", status.DocType);
    }

    [Theory]
    // Недопустимые символы в id.
    [InlineData("""{"type":"workspace.chrome","version":1,"documents":[{"id":"a.b","title":"t","dirty":false}],"activeId":"a.b","history":false}""")]
    // activeId не ссылается на вкладку.
    [InlineData("""{"type":"workspace.chrome","version":1,"documents":[{"id":"a","title":"t","dirty":false}],"activeId":"b","history":false}""")]
    // Дубликаты id.
    [InlineData("""{"type":"workspace.chrome","version":1,"documents":[{"id":"a","title":"t","dirty":false},{"id":"a","title":"u","dirty":true}],"activeId":"a","history":true}""")]
    // dirty не булево.
    [InlineData("""{"type":"workspace.chrome","version":1,"documents":[{"id":"a","title":"t","dirty":"yes"}],"activeId":"a","history":false}""")]
    // title длиннее 128.
    [InlineData("""{"type":"workspace.chrome","version":1,"documents":[{"id":"a","title":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","dirty":false}],"activeId":"a","history":false}""")]
    // Неизвестное состояние сохранения.
    [InlineData("""{"type":"workspace.chrome","version":1,"documents":[{"id":"a","title":"t","dirty":false}],"activeId":"a","history":false,"status":{"save":"lost","phase":"ready","offline":false,"busy":false,"savedAt":0,"othersCount":0,"others":[],"docType":"word","message":"","warning":""}}""")]
    // Обязательное поле статуса отсутствует.
    [InlineData("""{"type":"workspace.chrome","version":1,"documents":[],"activeId":"","history":false,"status":{"save":"clean","phase":"ready","offline":false,"busy":false,"savedAt":0,"othersCount":0,"others":[],"docType":"word","message":""}}""")]
    // documents не массив.
    [InlineData("""{"type":"workspace.chrome","version":1,"documents":{},"activeId":"","history":false}""")]
    public void RejectsMalformedWorkspaceChromeSnapshots(string json)
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void RejectsTooManyWorkspaceChromeDocuments()
    {
        var documents = string.Join(
            ',',
            Enumerable.Range(0, DesktopBridgeProtocol.MaximumWorkspaceDocuments + 1)
                .Select(index => $"{{\"id\":\"d{index}\",\"title\":\"t\",\"dirty\":false}}"));
        var json = "{\"type\":\"workspace.chrome\",\"version\":1,\"documents\":[" + documents + "],\"activeId\":\"d0\",\"history\":false}";

        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void CreatesWorkspaceChromeCommandsAndAdvertisesCapability()
    {
        using var activate = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateWorkspaceChromeCommandMessage(
                DesktopWorkspaceChromeCommand.Activate, "doc-1"));
        Assert.Equal("workspace.chrome.command", activate.RootElement.GetProperty("type").GetString());
        Assert.Equal("activate", activate.RootElement.GetProperty("command").GetString());
        Assert.Equal("doc-1", activate.RootElement.GetProperty("id").GetString());
        Assert.Equal(4, activate.RootElement.EnumerateObject().Count());

        using var history = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateWorkspaceChromeCommandMessage(
                DesktopWorkspaceChromeCommand.History, null));
        Assert.Equal("history", history.RootElement.GetProperty("command").GetString());
        Assert.False(history.RootElement.TryGetProperty("id", out _));
        Assert.Equal(3, history.RootElement.EnumerateObject().Count());

        Assert.Throws<ArgumentException>(() =>
            DesktopBridgeProtocol.CreateWorkspaceChromeCommandMessage(
                DesktopWorkspaceChromeCommand.Close, null));

        using var withChrome = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateCapabilitiesMessage(notificationsAvailable: true, workspaceChrome: true));
        Assert.Contains(
            "workspace-chrome",
            withChrome.RootElement.GetProperty("capabilities").EnumerateArray().Select(item => item.GetString()));
        Assert.Contains(
            "workspace-chrome-status",
            withChrome.RootElement.GetProperty("capabilities").EnumerateArray().Select(item => item.GetString()));
        using var withoutChrome = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateCapabilitiesMessage(notificationsAvailable: true));
        Assert.DoesNotContain(
            "workspace-chrome",
            withoutChrome.RootElement.GetProperty("capabilities").EnumerateArray().Select(item => item.GetString()));
    }

    [Fact]
    public void ParsesComposeCloseResultAndCreatesHostMessages()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"mail.composeWindow.closeResult","version":1,"requestId":"close-1","status":"saved"}""",
            out var message));
        Assert.Equal(DesktopInboundMessageType.MailComposeWindowCloseResult, message.Type);
        Assert.Equal("saved", message.MailComposeWindow?.Status);

        using var result = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateMailComposeWindowResultMessage("req-1", "opened"));
        Assert.Equal("opened", result.RootElement.GetProperty("status").GetString());

        using var close = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateMailComposeWindowCloseRequestedMessage("close-1"));
        Assert.Equal("mail.composeWindow.closeRequested", close.RootElement.GetProperty("type").GetString());
    }

    [Fact]
    public void ParsesExactPrintCurrentDocumentCommand()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"document.printCurrent","version":1}""",
            out var message));
        Assert.Equal(DesktopInboundMessageType.PrintCurrentDocument, message.Type);
    }

    [Theory]
    [InlineData("{\"type\":\"document.printCurrent\",\"version\":2}")]
    public void RejectsExpandedOrUnsupportedPrintCommands(string json)
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void ParsesStrictDocumentPrintPdfAndCreatesResult()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"document.print","version":1,"requestId":"doc-1","kind":"pdf","url":"blob:https://hub.local/abc","title":"Отчёт"}""",
            out var message));
        Assert.Equal(DesktopInboundMessageType.PrintDocument, message.Type);
        Assert.Equal("doc-1", message.DocumentPrint?.RequestId);
        Assert.Equal("pdf", message.DocumentPrint?.Kind);
        Assert.Equal("blob:https://hub.local/abc", message.DocumentPrint?.Url);
        Assert.Equal("Отчёт", message.DocumentPrint?.Title);

        using var result = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateDocumentPrintResultMessage("doc-1", "dialog-opened"));
        Assert.Equal("document.printResult", result.RootElement.GetProperty("type").GetString());
        Assert.Equal("dialog-opened", result.RootElement.GetProperty("status").GetString());
        Assert.Equal(4, result.RootElement.EnumerateObject().Count());
    }

    [Fact]
    public void ParsesDocumentPrintHtmlWithEmptyUrl()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"document.print","version":1,"requestId":"doc-2","kind":"html","url":"","title":"readme.md"}""",
            out var message));
        Assert.Equal(DesktopInboundMessageType.PrintDocument, message.Type);
        Assert.Equal("html", message.DocumentPrint?.Kind);
        Assert.Equal(string.Empty, message.DocumentPrint?.Url);
    }

    [Theory]
    // kind вне whitelist
    [InlineData("{\"type\":\"document.print\",\"version\":1,\"requestId\":\"d\",\"kind\":\"page\",\"url\":\"\",\"title\":\"t\"}")]
    // pdf без blob: схемы — нельзя печатать произвольные URL
    [InlineData("{\"type\":\"document.print\",\"version\":1,\"requestId\":\"d\",\"kind\":\"pdf\",\"url\":\"https://evil.example/x.pdf\",\"title\":\"t\"}")]
    [InlineData("{\"type\":\"document.print\",\"version\":1,\"requestId\":\"d\",\"kind\":\"pdf\",\"url\":\"\",\"title\":\"t\"}")]
    // html не несёт url
    [InlineData("{\"type\":\"document.print\",\"version\":1,\"requestId\":\"d\",\"kind\":\"html\",\"url\":\"blob:https://hub.local/x\",\"title\":\"t\"}")]
    // некорректный requestId / неверная версия
    [InlineData("{\"type\":\"document.print\",\"version\":1,\"requestId\":\"bad id\",\"kind\":\"pdf\",\"url\":\"blob:https://h/x\",\"title\":\"t\"}")]
    [InlineData("{\"type\":\"document.print\",\"version\":2,\"requestId\":\"d\",\"kind\":\"pdf\",\"url\":\"blob:https://h/x\",\"title\":\"t\"}")]
    public void RejectsMalformedDocumentPrintCommands(string json)
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void AdvertisesDocumentPrintCapability()
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateCapabilitiesMessage(false));
        var capabilities = document.RootElement.GetProperty("capabilities")
            .EnumerateArray()
            .Select(element => element.GetString())
            .ToList();
        Assert.Contains(DesktopBridgeProtocol.DocumentPrintCapability, capabilities);
    }

    [Fact]
    public void ParsesStrictEquipmentQrPrintAndCreatesResult()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"equipmentQr.print","version":1,"requestId":"qr-1","mode":"quick"}""",
            out var message));
        Assert.Equal(DesktopInboundMessageType.PrintEquipmentQrBatch, message.Type);
        Assert.Equal("qr-1", message.EquipmentQrPrint?.RequestId);
        Assert.Equal(DesktopEquipmentQrPrintMode.Quick, message.EquipmentQrPrint?.Mode);

        using var result = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateEquipmentQrPrintResultMessage(
                "qr-1",
                DesktopEquipmentQrPrintStatus.Succeeded));
        Assert.Equal("equipmentQr.printResult", result.RootElement.GetProperty("type").GetString());
        Assert.Equal("succeeded", result.RootElement.GetProperty("status").GetString());
        Assert.Equal(4, result.RootElement.EnumerateObject().Count());
    }

    [Theory]
    [InlineData("{\"type\":\"equipmentQr.print\",\"version\":1,\"requestId\":\"qr-1\",\"mode\":\"silent\"}")]
    [InlineData("{\"type\":\"equipmentQr.print\",\"version\":1,\"requestId\":\"bad id\",\"mode\":\"quick\"}")]
    public void RejectsMalformedEquipmentQrPrintCommands(string json)
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Theory]
    [InlineData("desktop.openDownloads", DesktopInboundMessageType.OpenDownloads)]
    [InlineData("desktop.openDiagnostics", DesktopInboundMessageType.OpenDiagnostics)]
    [InlineData("desktop.checkForUpdates", DesktopInboundMessageType.CheckForUpdates)]
    [InlineData("desktop.openCurrentInBrowser", DesktopInboundMessageType.OpenCurrentInBrowser)]
    public void ParsesOnlyExactDesktopCommands(
        string type,
        DesktopInboundMessageType expectedType)
    {
        var json = JsonSerializer.Serialize(new { type, version = 1 });

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var message));
        Assert.Equal(expectedType, message.Type);
    }

    [Fact]
    public void CreatesExactOpenCommandPaletteMessage()
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateOpenCommandPaletteMessage());
        var root = document.RootElement;

        Assert.Equal("command.openPalette", root.GetProperty("type").GetString());
        Assert.Equal(1, root.GetProperty("version").GetInt32());
        Assert.Equal(2, root.EnumerateObject().Count());
    }

    [Fact]
    public void ParsesOnlyTheParameterlessVncPreflightCommand()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"remote.vncPreflight","version":1}""",
            out var message));
        Assert.Equal(DesktopInboundMessageType.VncPreflight, message.Type);
        // Неизвестные ключи (например, "uri" из более новой версии) игнорируются:
        // команда остаётся беспараметрической, ключ ни во что не материализуется.
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"remote.vncPreflight","version":1,"uri":"vnc://host?token=secret"}""",
            out var tolerated));
        Assert.Equal(DesktopInboundMessageType.VncPreflight, tolerated.Type);
    }

    [Theory]
    [InlineData(true, "available")]
    [InlineData(false, "missing")]
    public void CreatesStrictVncPreflightResult(bool available, string expectedStatus)
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateVncPreflightResultMessage(available));
        var root = document.RootElement;

        Assert.Equal("remote.vncPreflightResult", root.GetProperty("type").GetString());
        Assert.Equal(1, root.GetProperty("version").GetInt32());
        Assert.Equal(expectedStatus, root.GetProperty("status").GetString());
        Assert.Equal(3, root.EnumerateObject().Count());
    }

    [Fact]
    public void CreatesStrictOpenNavigationMessage()
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateOpenNavigationMessage("/chat?conversation=7&message=42"));
        var root = document.RootElement;

        Assert.Equal("navigation.open", root.GetProperty("type").GetString());
        Assert.Equal(DesktopBridgeProtocol.CurrentVersion, root.GetProperty("version").GetInt32());
        Assert.Equal("/chat?conversation=7&message=42", root.GetProperty("route").GetString());
        Assert.Equal(3, root.EnumerateObject().Count());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void CreatesStrictWindowStateMessage(bool foreground)
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateWindowStateMessage(foreground));
        var root = document.RootElement;

        Assert.Equal("desktop.windowState", root.GetProperty("type").GetString());
        Assert.Equal(DesktopBridgeProtocol.CurrentVersion, root.GetProperty("version").GetInt32());
        Assert.Equal(foreground, root.GetProperty("foreground").GetBoolean());
        Assert.Equal(3, root.EnumerateObject().Count());
    }

    [Theory]
    [InlineData(true, "accepted")]
    [InlineData(false, "busy")]
    public void CreatesStrictOpenDownloadedFileResultMessage(bool accepted, string expectedStatus)
    {
        using var document = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateOpenDownloadedFileResultMessage(accepted));
        var root = document.RootElement;

        Assert.Equal("file.openDownloadedResult", root.GetProperty("type").GetString());
        Assert.Equal(DesktopBridgeProtocol.CurrentVersion, root.GetProperty("version").GetInt32());
        Assert.Equal(expectedStatus, root.GetProperty("status").GetString());
        Assert.Equal(3, root.EnumerateObject().Count());
    }

    [Fact]
    public void RejectsUnsafeOpenNavigationRoute()
    {
        Assert.Throws<ArgumentException>(() =>
            DesktopBridgeProtocol.CreateOpenNavigationMessage("https://evil.example/chat"));
    }

    [Fact]
    public void RejectsNotificationFieldsOverTheirLimits()
    {
        var oversizedTitle = new string('x', DesktopBridgeProtocol.MaximumNotificationTitleLength + 1);
        var json = JsonSerializer.Serialize(new
        {
            type = "notification.show",
            version = DesktopBridgeProtocol.CurrentVersion,
            id = "chat:1",
            title = oversizedTitle,
            body = "Body",
            route = "/chat",
        });

        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Theory]
    [InlineData("/chat")]
    [InlineData("/chat?conversation=7&message=42")]
    public void AcceptsSafeInternalActivationRoutes(string route)
    {
        Assert.True(DesktopBridgeProtocol.IsValidInternalRoute(route));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("//evil.example/chat")]
    [InlineData("https://evil.example/chat")]
    [InlineData("/chat\\escape")]
    public void RejectsUnsafeActivationRoutes(string? route)
    {
        Assert.False(DesktopBridgeProtocol.IsValidInternalRoute(route));
    }

    [Fact]
    public void ParsesOpenFileDialogCommand()
    {
        Assert.True(DesktopBridgeProtocol.TryParseInbound(
            """{"type":"file.openDialog","version":1,"requestId":"dlg-1","multiple":true,"accept":[".pdf",".docx"],"title":"Выберите документ"}""",
            out var message));
        Assert.Equal(DesktopInboundMessageType.OpenFileDialog, message.Type);
        Assert.Equal("dlg-1", message.OpenFileDialog?.RequestId);
        Assert.True(message.OpenFileDialog?.Multiple);
        Assert.Equal(new[] { ".pdf", ".docx" }, message.OpenFileDialog?.Accept);
        Assert.Equal("Выберите документ", message.OpenFileDialog?.Title);
    }

    [Fact]
    public void CreatesOpenFileDialogResultMessage()
    {
        using var result = JsonDocument.Parse(
            DesktopBridgeProtocol.CreateOpenFileDialogResultMessage("dlg-1", new[] { "C:\\file.pdf" }));
        var root = result.RootElement;

        Assert.Equal("file.openDialogResult", root.GetProperty("type").GetString());
        Assert.Equal(1, root.GetProperty("version").GetInt32());
        Assert.Equal("dlg-1", root.GetProperty("requestId").GetString());
        Assert.Equal("C:\\file.pdf", root.GetProperty("paths").EnumerateArray().First().GetString());
        Assert.False(root.GetProperty("cancelled").GetBoolean());
    }

    [Theory]
    [InlineData("""{"type":"file.openDialog","version":1,"requestId":"bad id"}""")]
    [InlineData("""{"type":"file.openDialog","version":1,"requestId":"dlg-2","accept":[""]}""")]
    public void RejectsMalformedOpenFileDialogCommands(string json)
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void CreatesFileDroppedMessage()
    {
        var files = new[]
        {
            new DesktopSharedFileDescriptor("file1.pdf", 10, "https://hub.test/__desktop_share__/a"),
            new DesktopSharedFileDescriptor("file2.pdf", 20, "https://hub.test/__desktop_share__/b"),
        };

        using var result = JsonDocument.Parse(DesktopBridgeProtocol.CreateFileDroppedMessage(files));
        var root = result.RootElement;

        Assert.Equal("file.dropped", root.GetProperty("type").GetString());
        var entries = root.GetProperty("files").EnumerateArray().ToList();
        Assert.Equal(2, entries.Count);
        Assert.Equal("file1.pdf", entries[0].GetProperty("name").GetString());
        Assert.Equal(10, entries[0].GetProperty("size").GetInt64());
        Assert.Equal(
            "https://hub.test/__desktop_share__/a",
            entries[0].GetProperty("url").GetString());
    }

    [Fact]
    public void CreatesFileSharedMessage()
    {
        var files = new[]
        {
            new DesktopSharedFileDescriptor("file1.pdf", 10, "https://hub.test/__desktop_share__/a"),
            new DesktopSharedFileDescriptor("file2.pdf", 20, "https://hub.test/__desktop_share__/b"),
        };

        using var result = JsonDocument.Parse(DesktopBridgeProtocol.CreateFileSharedMessage(files));
        var root = result.RootElement;

        Assert.Equal("file.shared", root.GetProperty("type").GetString());
        Assert.Equal(2, root.GetProperty("files").EnumerateArray().Count());
    }


    [Fact]
    public void OpenCodeOpenAcceptsBoundedAssistantGrantEvidence()
    {
        var json = JsonSerializer.Serialize(new
        {
            type = "opencode.open",
            version = 1,
            requestId = "open_0123456789abcdef0123456789abcdef",
            instanceId = "0123456789abcdef0123456789abcdef",
            user = new { hubUserId = 7, hubUsername = "admin", sessionGeneration = 3 },
            assistantGrant = new
            {
                grant = "hubag1.claims.signature",
                expiresAt = "2099-01-01T00:00:00Z",
                profile = new
                {
                    version = 1,
                    provider_id = "hub",
                    default_model = "auto",
                    models = new[]
                    {
                        new
                        {
                            id = "auto",
                            name = "HUB Assistant",
                            tool_call = true,
                            attachment = true,
                            context_window = 128000,
                            max_output_tokens = 8000,
                        },
                    },
                    limits = new { max_request_bytes = 32 * 1024 * 1024, grant_ttl_seconds = 3600 },
                },
            },
        });

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var message));
        Assert.Equal(DesktopInboundMessageType.OpenCodeOpen, message.Type);
        Assert.NotNull(message.OpenCodeBind!.AssistantGrant);
        Assert.Equal("auto", message.OpenCodeBind.AssistantGrant.DefaultModel);
        Assert.Equal(["auto"], message.OpenCodeBind.AssistantGrant.ModelIds);
        Assert.True(message.OpenCodeBind.AssistantGrant.ModelAttachments["auto"]);

        var overBudget = json.Replace("33554432", "33554433", StringComparison.Ordinal);
        Assert.False(DesktopBridgeProtocol.TryParseInbound(overBudget, out _));
    }

    [Fact]
    public void OpenCodeOpenAcceptsOptionalBoundedAssistantEmployeeContext()
    {
        var json = JsonSerializer.Serialize(new
        {
            type = "opencode.open",
            version = 1,
            requestId = "open_0123456789abcdef0123456789abcdef",
            instanceId = "0123456789abcdef0123456789abcdef",
            user = new { hubUserId = 7, hubUsername = "admin", sessionGeneration = 3 },
            assistantGrant = new
            {
                grant = "hubag1.claims.signature",
                expiresAt = "2099-01-01T00:00:00Z",
                profile = new
                {
                    version = 1,
                    provider_id = "hub",
                    default_model = "auto",
                    models = new[]
                    {
                        new
                        {
                            id = "auto",
                            name = "HUB Assistant",
                            tool_call = true,
                            attachment = true,
                            context_window = 128000,
                            max_output_tokens = 8000,
                        },
                    },
                    limits = new { max_request_bytes = 160000, grant_ttl_seconds = 3600 },
                },
                employee = new
                {
                    username = "ivan.petrov",
                    display_name = "Иван Петров",
                    position = "Системный администратор",
                    department = (string?)null,
                },
            },
        });

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var message));
        var employee = message.OpenCodeBind!.AssistantGrant!.Employee;
        Assert.NotNull(employee);
        Assert.Equal("ivan.petrov", employee.Username);
        Assert.Equal("Иван Петров", employee.DisplayName);
        Assert.Equal("Системный администратор", employee.Position);
        Assert.Equal(string.Empty, employee.Department);

        // Аддитивное расширение блока employee в будущих версиях протокола не должно
        // ломать разбор: неизвестный ключ игнорируется, известные поля разбираются как прежде.
        var extended = json.Replace("\"department\":null", "\"department\":null,\"unexpected\":true", StringComparison.Ordinal);
        Assert.True(DesktopBridgeProtocol.TryParseInbound(extended, out var extendedMessage));
        Assert.Equal("ivan.petrov", extendedMessage.OpenCodeBind!.AssistantGrant!.Employee!.Username);

        // А вот обязательное поле с неверным типом по-прежнему отклоняется.
        var wrongType = json.Replace("\"username\":\"ivan.petrov\"", "\"username\":7", StringComparison.Ordinal);
        Assert.False(DesktopBridgeProtocol.TryParseInbound(wrongType, out _));
    }

    [Fact]
    public void OpenCodeOpenRejectsForeignAssistantProviderProfile()
    {
        var json = JsonSerializer.Serialize(new
        {
            type = "opencode.open",
            version = 1,
            requestId = "open_0123456789abcdef0123456789abcdef",
            instanceId = "0123456789abcdef0123456789abcdef",
            user = new { hubUserId = 7, hubUsername = "admin" },
            assistantGrant = new
            {
                grant = "hubag1.claims.signature",
                expiresAt = "2099-01-01T00:00:00Z",
                profile = new
                {
                    version = 1,
                    provider_id = "opencode",
                    default_model = "auto",
                    models = new[]
                    {
                        new
                        {
                            id = "auto",
                            name = "HUB Assistant",
                            tool_call = true,
                            attachment = false,
                            context_window = (int?)null,
                            max_output_tokens = 8000,
                        },
                    },
                    limits = new { max_request_bytes = 160000, grant_ttl_seconds = 3600 },
                },
            },
        });

        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void OpenCodeGrantRefreshHasClosedBoundedShape()
    {
        const string valid = "{\"type\":\"opencode.grant\",\"version\":1,\"requestId\":\"grant_0123456789abcdef0123456789abcdef\",\"instanceId\":\"0123456789abcdef0123456789abcdef\",\"grant\":\"hubag1.nextclaims.nextsignature\",\"expiresAt\":\"2099-01-01T00:00:00Z\"}";
        Assert.True(DesktopBridgeProtocol.TryParseInbound(valid, out var message));
        Assert.Equal(DesktopInboundMessageType.OpenCodeGrant, message.Type);
        Assert.Equal("hubag1.nextclaims.nextsignature", message.OpenCodeGrant!.Grant);

        const string invalid = "{\"type\":\"opencode.grant\",\"version\":1,\"requestId\":\"grant_0123456789abcdef0123456789abcdef\",\"instanceId\":\"0123456789abcdef0123456789abcdef\",\"grant\":\"Bearer secret\",\"expiresAt\":\"2099-01-01T00:00:00Z\"}";
        Assert.False(DesktopBridgeProtocol.TryParseInbound(invalid, out _));

        static string InstallOcr(string json) => json.Replace("opencode.grant", "opencode.installOcr", StringComparison.Ordinal)
            .Replace("grant_", "ocr_", StringComparison.Ordinal);
        var ocr = InstallOcr(valid);
        Assert.True(DesktopBridgeProtocol.TryParseInbound(ocr, out var install));
        Assert.Equal(DesktopInboundMessageType.OpenCodeInstallOcr, install.Type);
        Assert.Equal("hubag1.nextclaims.nextsignature", install.OpenCodeGrant!.Grant);
        Assert.True(DesktopBridgeHost.IsOpenCodeInstanceMessage(install.Type));
        Assert.False(DesktopBridgeProtocol.TryParseInbound(InstallOcr(invalid), out _));
        Assert.False(DesktopBridgeProtocol.TryParseInbound(ocr.Replace("ocr_", "req_", StringComparison.Ordinal), out _));
    }

    [Fact]
    public void OpenCodeGrantIsRoutedToTheInstanceCoordinator()
    {
        Assert.True(DesktopBridgeHost.IsOpenCodeInstanceMessage(DesktopInboundMessageType.OpenCodeGrant));
        Assert.True(DesktopBridgeHost.IsOpenCodeInstanceMessage(DesktopInboundMessageType.OpenCodeApiRequest));
        Assert.False(DesktopBridgeHost.IsOpenCodeInstanceMessage(DesktopInboundMessageType.Ready));
    }

    [Theory]
    [InlineData("once", "", true)]
    [InlineData("reject", "", true)]
    [InlineData("always", "", false)]
    [InlineData("once", ""","token":"extra" """, false)]
    [InlineData("once", ""","decision":"reject" """, false)]
    public void OpenCodeWebPermissionReplyHasClosedNativeShape(string decision, string extra, bool accepted)
    {
        var json = $$"""
            {"version":1,"type":"opencode.permissionReply","requestId":"permission_0123456789abcdef0123456789abcdef",
            "instanceId":"0123456789abcdef0123456789abcdef","sessionId":"ses_0123456789abcdefghijklmnop",
            "permissionRequestId":"per_0123456789abcdefghijklmnop","action":"webfetch",
            "target":"https://docs.example.test/reference","decision":"{{decision}}"{{extra}}}
            """;
        Assert.Equal(accepted, DesktopBridgeProtocol.TryParseInbound(json, out var parsed));
        if (accepted)
        {
            Assert.Equal(DesktopInboundMessageType.OpenCodePermissionReply, parsed.Type);
            Assert.Equal(decision, parsed.OpenCodePermissionReply!.Decision);
        }
    }

    [Fact]
    public void OpenCodeApiRequestDecodesBase64BodyExactly()
    {
        var payload = new byte[] { 0, 1, 2, 250, 255, 17 };
        var json = $$"""
            {"type":"opencode.apiRequest","version":1,"requestId":"req_0123456789abcdef0123456789abcdef",
            "instanceId":"0123456789abcdef0123456789abcdef","method":"POST","path":"/session",
            "bodyBase64":"{{Convert.ToBase64String(payload)}}"}
            """;

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var parsed));
        Assert.Equal(DesktopInboundMessageType.OpenCodeApiRequest, parsed.Type);
        Assert.Equal(payload, parsed.OpenCodeApi!.Body);
    }

    [Fact]
    public void OpenCodeApiRequestWithoutBodyHasNullBody()
    {
        const string json = """{"type":"opencode.apiRequest","version":1,"requestId":"req_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef","method":"GET","path":"/session"}""";

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var parsed));
        Assert.Null(parsed.OpenCodeApi!.Body);
    }

    [Fact]
    public void OpenCodeApiRequestToleratesWhitespaceInBase64Body()
    {
        // Producer output is canonical btoa/Buffer base64, but the decoder contract
        // matches Convert.FromBase64String: embedded whitespace is ignored.
        var json = """{"type":"opencode.apiRequest","version":1,"requestId":"req_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef","method":"POST","path":"/session","bodyBase64":"A Q L 6"}""";

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var parsed));
        Assert.Equal(new byte[] { 1, 2, 250 }, parsed.OpenCodeApi!.Body);
    }

    [Theory]
    [InlineData("!!!not-base64!!!")]
    [InlineData("AQL")]
    public void OpenCodeApiRequestRejectsMalformedBase64Body(string malformed)
    {
        var json = $$"""
            {"type":"opencode.apiRequest","version":1,"requestId":"req_0123456789abcdef0123456789abcdef",
            "instanceId":"0123456789abcdef0123456789abcdef","method":"POST","path":"/session",
            "bodyBase64":"{{malformed}}"}
            """;

        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _));
    }

    [Fact]
    public void OpenCodeBindToleratesUnknownAdditiveKeysAtEveryLevel()
    {
        // Моделирует аддитивную эволюцию протокола (как блок employee в своё время):
        // неизвестные ключи в корне, в user, в конверте гранта, в profile, в limits,
        // в элементах models и в employee игнорируются, а все известные поля разбираются.
        var json = """
            {"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef",
            "instanceId":"0123456789abcdef0123456789abcdef","futureRootKey":{"anything":true},
            "user":{"hubUserId":7,"hubUsername":"admin","sessionGeneration":3,"futureUserKey":"x"},
            "assistantGrant":{
              "grant":"hubag1.claims.signature","expiresAt":"2099-01-01T00:00:00Z","futureEnvelopeKey":1,
              "profile":{
                "version":1,"provider_id":"hub","default_model":"auto","futureProfileKey":null,
                "models":[{"id":"auto","name":"HUB Assistant","tool_call":true,"attachment":true,"context_window":128000,"max_output_tokens":8000,"futureModelKey":"y"}],
                "limits":{"max_request_bytes":160000,"grant_ttl_seconds":3600,"futureLimitKey":5}
              },
              "employee":{"username":"ivan.petrov","display_name":"Иван Петров","position":null,"department":null,"futureEmployeeKey":[]}
            }}
            """;

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var message));
        Assert.Equal(DesktopInboundMessageType.OpenCodeOpen, message.Type);
        var bind = message.OpenCodeBind!;
        Assert.Equal("open_0123456789abcdef0123456789abcdef", bind.RequestId);
        Assert.Equal(7, bind.HubUserId);
        Assert.Equal("admin", bind.HubUsername);
        Assert.Equal(3, bind.SessionGeneration);
        Assert.NotNull(bind.AssistantGrant);
        Assert.Equal("auto", bind.AssistantGrant!.DefaultModel);
        Assert.Equal("ivan.petrov", bind.AssistantGrant.Employee!.Username);
        Assert.Null(bind.InstallPackage);
        foreach (var component in new[] { "agent", "ocr" })
        {
            var install = json.Insert(1, $"\"installPackage\":\"{component}\",");
            Assert.True(DesktopBridgeProtocol.TryParseInbound(install, out var request));
            Assert.Equal(component, request.OpenCodeBind!.InstallPackage);
        }
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json.Insert(1, "\"installPackage\":\"all\","), out _));
    }

    [Theory]
    // Без user.
    [InlineData("""{"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef"}""", "user")]
    // Без requestId.
    [InlineData("""{"type":"opencode.open","version":1,"instanceId":"0123456789abcdef0123456789abcdef","user":{"hubUserId":7,"hubUsername":"admin"}}""", "requestId")]
    // Без instanceId.
    [InlineData("""{"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef","user":{"hubUserId":7,"hubUsername":"admin"}}""", "instanceId")]
    // user без hubUserId.
    [InlineData("""{"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef","user":{"hubUsername":"admin"}}""", "hubUserId")]
    // user без hubUsername.
    [InlineData("""{"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef","user":{"hubUserId":7}}""", "hubUsername")]
    public void OpenCodeBindStillRejectsMissingRequiredKeys(string json, string missingKey)
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _, out var rejectionReason), missingKey);
        Assert.NotNull(rejectionReason);
        Assert.Contains(missingKey, rejectionReason, StringComparison.Ordinal);
    }

    [Theory]
    // hubUserId строкой вместо числа.
    [InlineData("""{"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef","user":{"hubUserId":"7","hubUsername":"admin"}}""", "hubUserId")]
    // hubUsername числом вместо строки.
    [InlineData("""{"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef","user":{"hubUserId":7,"hubUsername":42}}""", "hubUsername")]
    // user не объект.
    [InlineData("""{"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef","user":"admin"}""", "user")]
    // requestId числом вместо строки.
    [InlineData("""{"type":"opencode.open","version":1,"requestId":7,"instanceId":"0123456789abcdef0123456789abcdef","user":{"hubUserId":7,"hubUsername":"admin"}}""", "requestId")]
    // assistantGrant не объект, а строка.
    [InlineData("""{"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef","user":{"hubUserId":7,"hubUsername":"admin"},"assistantGrant":"hubag1.claims.signature"}""", "assistantGrant")]
    public void OpenCodeBindStillRejectsWrongTypedRequiredFields(string json, string failingKey)
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound(json, out _, out var rejectionReason), failingKey);
        Assert.NotNull(rejectionReason);
        Assert.Contains(failingKey, rejectionReason, StringComparison.Ordinal);
    }

    [Fact]
    public void OpenCodeApiRequestToleratesUnknownAdditiveKeys()
    {
        var json = """{"type":"opencode.apiRequest","version":1,"requestId":"req_0123456789abcdef0123456789abcdef","instanceId":"0123456789abcdef0123456789abcdef","method":"GET","path":"/session","futureKey":true}""";

        Assert.True(DesktopBridgeProtocol.TryParseInbound(json, out var parsed));
        Assert.Equal(DesktopInboundMessageType.OpenCodeApiRequest, parsed.Type);
        Assert.Equal("/session", parsed.OpenCodeApi!.Path);
    }

    [Fact]
    public void LenientIdentityExtractionRecoversTypeAndValidRequestId()
    {
        const string json = """{"type":"opencode.open","version":1,"requestId":"open_0123456789abcdef0123456789abcdef","instanceId":7}""";

        Assert.True(DesktopBridgeProtocol.TryExtractMessageIdentity(json, out var type, out var requestId));
        Assert.Equal("opencode.open", type);
        Assert.Equal("open_0123456789abcdef0123456789abcdef", requestId);
    }

    [Fact]
    public void LenientIdentityExtractionDropsInvalidRequestIdButKeepsType()
    {
        // Невалидный по строгому charset requestId нельзя отражать в ответ — фронтенд его не примет.
        const string json = """{"type":"opencode.bind","version":1,"requestId":"bad id with spaces"}""";

        Assert.True(DesktopBridgeProtocol.TryExtractMessageIdentity(json, out var type, out var requestId));
        Assert.Equal("opencode.bind", type);
        Assert.Null(requestId);
    }

    [Fact]
    public void LenientIdentityExtractionFailsForMalformedOrForeignPayloads()
    {
        Assert.False(DesktopBridgeProtocol.TryExtractMessageIdentity("not json at all", out _, out _));
        Assert.False(DesktopBridgeProtocol.TryExtractMessageIdentity("[1,2,3]", out _, out _));
        Assert.False(DesktopBridgeProtocol.TryExtractMessageIdentity(null, out _, out _));
        Assert.False(DesktopBridgeProtocol.TryExtractMessageIdentity("""{"unrelated":true}""", out _, out _));
    }

    [Fact]
    public void RejectionReasonIsReportedForEnvelopeAndVersionFailures()
    {
        Assert.False(DesktopBridgeProtocol.TryParseInbound("""{"type":"desktop.ready","version":2}""", out _, out var versionReason));
        Assert.NotNull(versionReason);

        Assert.False(DesktopBridgeProtocol.TryParseInbound("{broken", out _, out var jsonReason));
        Assert.NotNull(jsonReason);

        Assert.False(DesktopBridgeProtocol.TryParseInbound("""{"type":"opencode.unknownFuture","version":1,"requestId":"open_0123456789abcdef0123456789abcdef"}""", out _, out var unknownReason));
        Assert.Equal("unknown message type", unknownReason);
    }

    [Fact]
    public void AdvertisesSharedLocalAssistantOnlyForSharedWindows()
    {
        static string[] Capabilities(bool workspaceChrome, bool sharedAssistant)
        {
            using var document = JsonDocument.Parse(
                DesktopBridgeProtocol.CreateCapabilitiesMessage(true, workspaceChrome, sharedAssistant));
            return document.RootElement.GetProperty("capabilities")
                .EnumerateArray()
                .Select(item => item.GetString()!)
                .ToArray();
        }

        foreach (var workspaceChrome in new[] { false, true })
        {
            var shared = Capabilities(workspaceChrome, sharedAssistant: true);
            Assert.Contains("shared-local-assistant", shared);
            Assert.Contains("mail-compose-window", shared);
            Assert.True(shared.Length <= 18);
            Assert.All(shared, item => Assert.Matches("^[a-z][a-z0-9-]*$", item));

            var plain = Capabilities(workspaceChrome, sharedAssistant: false);
            Assert.DoesNotContain("shared-local-assistant", plain);
            Assert.Contains("mail-compose-window", plain);
        }
    }
}

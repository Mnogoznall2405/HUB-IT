using System.Text;
using Xunit;
using System.Text.Json;
using System.Text.Json.Nodes;
using Hub.Assistant.Server;
using Hub.Desktop.Interop;

namespace Hub.Desktop.Tests;

/// <summary>
/// Shared-project-location projection: the physical server working directory never reaches
/// a shared client in structured API/SSE metadata, while content, binary payloads and any
/// non-alias input pass through byte-for-byte.
/// </summary>
public sealed class SharedProjectLocationTests
{
    private const string Physical = @"C:\Server\physical\project";
    private const string Alias = @"C:\HUB\workspace";

    private static readonly IReadOnlyList<KeyValuePair<string, string>> JsonHeaders =
    [
        new("content-type", "application/json; charset=utf-8"),
        new("content-length", "999999"),
    ];

    private static readonly IReadOnlyList<KeyValuePair<string, string>> SseHeaders =
    [
        new("Content-Type", "TEXT/EVENT-STREAM"),
    ];

    private static SharedProjectLocation Create(string? directory = Physical) => new(() => directory);

    private static string Start(string requestId, IReadOnlyList<KeyValuePair<string, string>> headers) =>
        DesktopBridgeProtocol.CreateOpenCodeResponseStartMessage(requestId, 200, "OK", headers);

    private static string Data(string requestId, byte[] bytes) =>
        DesktopBridgeProtocol.CreateOpenCodeResponseDataMessage(requestId, bytes);

    private static string End(string requestId) =>
        DesktopBridgeProtocol.CreateOpenCodeResponseEndMessage(requestId);

    private static byte[] BodyOf(string message)
    {
        using var document = JsonDocument.Parse(message);
        return Convert.FromBase64String(document.RootElement.GetProperty("dataBase64").GetString()!);
    }

    private static List<string> Feed(SharedProjectLocation projection, params string[] messages)
    {
        var output = new List<string>();
        foreach (var message in messages)
        {
            output.AddRange(projection.Project(message));
        }

        return output;
    }

    [Fact]
    public void JsonLocationMetadataIsAliasedAcrossSplitChunks()
    {
        var projection = Create();
        var payload = JsonSerializer.Serialize(new
        {
            directory = Physical,
            worktree = Physical + @"\sub\dir",
            root = Physical.Replace('\\', '/') + "/fwd",
            cwd = Physical,
            path = Physical + @"\input\a.png",
            project = new { canonical = Physical },
            other = Physical,
        });
        var bytes = Encoding.UTF8.GetBytes(payload);
        var half = bytes.Length / 2;

        var output = Feed(
            projection,
            Start("req_json1", JsonHeaders),
            Data("req_json1", bytes[..half]),
            Data("req_json1", bytes[half..]),
            End("req_json1"));

        // responseStart (re-serialized) + exactly one data chunk + end.
        Assert.Equal(3, output.Count);

        using var start = JsonDocument.Parse(output[0]);
        var headers = start.RootElement.GetProperty("headers");
        foreach (var header in headers.EnumerateObject())
        {
            Assert.False(header.Name.Equals("content-length", StringComparison.OrdinalIgnoreCase), "content-length must be stripped");
        }

        var body = Encoding.UTF8.GetString(BodyOf(output[1]));
        using var parsed = JsonDocument.Parse(body);
        var root = parsed.RootElement;
        Assert.Equal(Alias, root.GetProperty("directory").GetString());
        Assert.Equal(Alias + @"\sub\dir", root.GetProperty("worktree").GetString());
        Assert.Equal(Alias + @"\fwd", root.GetProperty("root").GetString());
        Assert.Equal(Alias, root.GetProperty("project").GetProperty("canonical").GetString());
        // Non-location keys are never rewritten even when the value matches exactly.
        Assert.Equal(Physical, root.GetProperty("other").GetString());
        Assert.Equal("opencode.responseEnd", JsonDocument.Parse(output[2]).RootElement.GetProperty("type").GetString());
    }

    [Fact]
    public void OnlyTheBoundDirectoryIsMaskedInDisplayedText()
    {
        var projection = Create();
        var payload = JsonSerializer.Serialize(new
        {
            directory = Physical,
            text = "open the file in " + Physical + " please",
            message = new { text = Physical + @"\notes.txt" },
            note = new { text = @"ask about C:\Server\other\a.txt" },
        });
        var bytes = Encoding.UTF8.GetBytes(payload);

        var output = Feed(projection, Start("req_text", JsonHeaders), Data("req_text", bytes), End("req_text"));

        var body = Encoding.UTF8.GetString(BodyOf(output[1]));
        using var parsed = JsonDocument.Parse(body);
        Assert.Equal(Alias, parsed.RootElement.GetProperty("directory").GetString());
        Assert.Equal("open the file in " + Alias + " please", parsed.RootElement.GetProperty("text").GetString());
        Assert.Equal(Alias + @"\notes.txt", parsed.RootElement.GetProperty("message").GetProperty("text").GetString());
        Assert.Equal(@"ask about C:\Server\other\a.txt", parsed.RootElement.GetProperty("note").GetProperty("text").GetString());
    }

    [Fact]
    public void FileUriFieldsUnderTheWorkingDirectoryUseTheAliasPrefix()
    {
        var projection = Create();
        var uri = "file:///" + Physical.Replace('\\', '/') + "/input/ab12.png";
        var payload = JsonSerializer.Serialize(new { uri, directory = Physical });
        var bytes = Encoding.UTF8.GetBytes(payload);

        var output = Feed(projection, Start("req_uri", JsonHeaders), Data("req_uri", bytes), End("req_uri"));

        using var parsed = JsonDocument.Parse(BodyOf(output[1]));
        Assert.Equal("file:///C:/HUB/workspace/input/ab12.png", parsed.RootElement.GetProperty("uri").GetString());
    }

    [Fact]
    public void BinaryResponsesPassThroughUntouched()
    {
        var projection = Create();
        var binary = Encoding.UTF8.GetBytes(Physical + @"\secret\bytes" + "\0\0\0");
        var headers = new[] { new KeyValuePair<string, string>("content-type", "application/octet-stream") };

        var output = Feed(projection, Start("req_bin", headers), Data("req_bin", binary), End("req_bin"));

        Assert.Equal(3, output.Count);
        Assert.Equal(binary, BodyOf(output[1]));
    }

    [Fact]
    public void UnboundWorkingDirectoryLeavesEverythingUntouched()
    {
        var projection = Create(directory: null);
        var payload = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { directory = Physical }));

        var output = Feed(projection, Start("req_unbound", JsonHeaders), Data("req_unbound", payload), End("req_unbound"));

        Assert.Equal(payload, BodyOf(output[1]));
    }

    [Fact]
    public void InvalidJsonDropsTheBodyWithACorrelatedError()
    {
        var projection = Create();
        var garbage = Encoding.UTF8.GetBytes("this is not json but mentions " + Physical);

        var output = Feed(projection, Start("req_bad", JsonHeaders), Data("req_bad", garbage), End("req_bad"));

        // The already-streamed responseStart stands; the body is dropped and the terminal
        // frame is replaced by exactly one correlated error carrying no path content.
        Assert.Equal(2, output.Count);
        using var error = JsonDocument.Parse(output[1]);
        Assert.Equal("opencode.error", error.RootElement.GetProperty("type").GetString());
        Assert.Equal("req_bad", error.RootElement.GetProperty("requestId").GetString());
        Assert.Equal("projection-invalid", error.RootElement.GetProperty("code").GetString());
        Assert.DoesNotContain("physical", output[1], StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void OversizeJsonIsRejectedBeforeTheEnd()
    {
        var projection = Create();
        var chunk = new byte[16 * 1024];
        Array.Fill(chunk, (byte)'a');

        var output = new List<string>();
        output.AddRange(projection.Project(Start("req_big", JsonHeaders)));
        // 8 MiB of valid chunks produce no output at all (JSON is buffered until the end);
        // the chunk that crosses the bound produces exactly one correlated error.
        for (var fed = 0; fed < 8 * 1024 * 1024 / chunk.Length; fed++)
        {
            output.AddRange(projection.Project(Data("req_big", chunk)));
        }

        Assert.Single(output);
        output.AddRange(projection.Project(Data("req_big", chunk)));
        Assert.Equal(2, output.Count);
        using var error = JsonDocument.Parse(output[1]);
        Assert.Equal("opencode.error", error.RootElement.GetProperty("type").GetString());
        // Late chunks and the end frame of the dropped stream are swallowed, never relayed.
        Assert.Empty(Feed(projection, Data("req_big", chunk), End("req_big")));
    }

    [Fact]
    public void SseDataLinesAreProjectedPerLineWithKeepalivesIntact()
    {
        var projection = Create();
        var line1 = "data: {\"directory\":\"" + Physical.Replace("\\", "\\\\") + "\",\"text\":\"" + Physical.Replace("\\", "\\\\") + "\"}\n";
        var keepalive = ":ka\n";
        var line2 = "data: {\"path\":\"" + Physical.Replace("\\", "\\\\") + "\\\\f.txt\"}\n";
        var stream = line1 + keepalive + line2;
        var bytes = Encoding.UTF8.GetBytes(stream);
        // Split inside the second data line to prove line reassembly.
        var split = Encoding.UTF8.GetByteCount(line1 + keepalive) + 5;

        var output = Feed(
            projection,
            Start("req_sse", SseHeaders),
            Data("req_sse", bytes[..split]),
            Data("req_sse", bytes[split..]),
            End("req_sse"));

        var assembled = new MemoryStream();
        var sawEnd = false;
        foreach (var message in output)
        {
            using var document = JsonDocument.Parse(message);
            var type = document.RootElement.GetProperty("type").GetString();
            if (type == "opencode.responseData")
            {
                var chunk = Convert.FromBase64String(document.RootElement.GetProperty("dataBase64").GetString()!);
                assembled.Write(chunk);
            }
            else if (type == "opencode.responseEnd")
            {
                sawEnd = true;
            }
        }

        Assert.True(sawEnd);
        var text = Encoding.UTF8.GetString(assembled.ToArray());
        Assert.Contains(":ka\n", text);
        var aliased = Alias.Replace("\\", "\\\\");
        Assert.Contains("{\"directory\":\"" + aliased + "\"", text);
        // Free text is preserved except the exact bound directory substring, masked on display.
        Assert.Contains("\"text\":\"" + Alias.Replace("\\", "\\\\") + "\"", text);
        Assert.Contains("\"path\":\"" + aliased + "\\\\f.txt\"", text);
    }

    [Fact]
    public void SseTerminalTailWithoutNewlineIsFlushed()
    {
        var projection = Create();
        var tail = "data: {\"canonical\":\"" + Physical.Replace("\\", "\\\\") + "\"}";
        var bytes = Encoding.UTF8.GetBytes(tail);

        var output = Feed(projection, Start("req_tail", SseHeaders), Data("req_tail", bytes), End("req_tail"));

        var assembled = new MemoryStream();
        foreach (var message in output)
        {
            using var document = JsonDocument.Parse(message);
            if (document.RootElement.GetProperty("type").GetString() == "opencode.responseData")
            {
                assembled.Write(Convert.FromBase64String(document.RootElement.GetProperty("dataBase64").GetString()!));
            }
        }

        var text = Encoding.UTF8.GetString(assembled.ToArray());
        Assert.DoesNotContain("physical", text, StringComparison.OrdinalIgnoreCase);
        Assert.Contains(Alias.Replace("\\", "\\\\"), text);
    }

    [Fact]
    public void PrepareMapsTheExactAliasInEncodedQueries()
    {
        var projection = Create();
        var escapedAlias = Uri.EscapeDataString(Alias);
        var message = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenCodeApiRequest,
            OpenCodeApi: new OpenCodeApiRequestCommand(
                "req_in1", "inst", "GET",
                "/api/session?location[directory]=" + escapedAlias + "&limit=32",
                [], null));

        var prepared = projection.Prepare(message);

        Assert.Equal(
            "/api/session?location[directory]=" + Uri.EscapeDataString(Physical) + "&limit=32",
            prepared.OpenCodeApi!.Path);
    }

    [Fact]
    public void PrepareMapsPostSessionLocationAndPromptFileUris()
    {
        var projection = Create();

        var sessionBody = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { location = new { directory = Alias }, title = "x" }));
        var sessionMessage = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenCodeApiRequest,
            OpenCodeApi: new OpenCodeApiRequestCommand("req_in2", "inst", "POST", "/api/session", [], sessionBody));
        var preparedSession = projection.Prepare(sessionMessage);
        using var parsedSession = JsonDocument.Parse(preparedSession.OpenCodeApi!.Body!);
        Assert.Equal(Physical, parsedSession.RootElement.GetProperty("location").GetProperty("directory").GetString());

        var promptBody = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
        {
            text = "send " + Alias + @"\input\z.png",
            files = new[] { new { uri = "file:///C:/HUB/workspace/input/z.png" } },
        }));
        var sessionId = "ses_" + new string('a', 26);
        var promptMessage = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenCodeApiRequest,
            OpenCodeApi: new OpenCodeApiRequestCommand("req_in3", "inst", "POST", "/api/session/" + sessionId + "/prompt", [], promptBody));
        var preparedPrompt = projection.Prepare(promptMessage);
        using var parsedPrompt = JsonDocument.Parse(preparedPrompt.OpenCodeApi!.Body!);
        Assert.Equal(
            "file:///" + Physical.Replace('\\', '/') + "/input/z.png",
            parsedPrompt.RootElement.GetProperty("files")[0].GetProperty("uri").GetString());
        // Prompt text mentioning the alias is user content, never rewritten.
        Assert.Equal("send " + Alias + @"\input\z.png", parsedPrompt.RootElement.GetProperty("text").GetString());
    }

    [Fact]
    public void PrepareLeavesForeignPathsAndBodiesUntouched()
    {
        var projection = Create();
        var foreign = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { location = new { directory = @"D:\elsewhere" } }));
        var message = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenCodeApiRequest,
            OpenCodeApi: new OpenCodeApiRequestCommand("req_in4", "inst", "POST", "/api/session", [], foreign));

        var prepared = projection.Prepare(message);

        Assert.Equal(foreign, prepared.OpenCodeApi!.Body);

        var upload = new DesktopInboundMessage(
            DesktopInboundMessageType.OpenCodeApiRequest,
            OpenCodeApi: new OpenCodeApiRequestCommand("req_in5", "inst", "POST", "/api/hub-documents/upload", [], Encoding.UTF8.GetBytes(Alias)));
        var preparedUpload = projection.Prepare(upload);
        Assert.Equal(upload.OpenCodeApi!.Body, preparedUpload.OpenCodeApi!.Body);
    }
}

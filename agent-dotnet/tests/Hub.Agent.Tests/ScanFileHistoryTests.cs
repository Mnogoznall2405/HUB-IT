using System.Text.Json.Nodes;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Scan;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class ScanFileHistoryTests : IDisposable
{
    private readonly string _root;
    private readonly AgentLog _log;

    public ScanFileHistoryTests()
    {
        _root = Path.Combine(Path.GetTempPath(), "scan-file-history-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
        _log = AgentLog.Create(Path.Combine(_root, "test.log"), mirrorToConsole: false);
    }

    [Fact]
    public void ScopeMatchesPythonGoldenVectors()
    {
        Assert.Equal("all", ScanFileHistory.Scope(null, null));
        Assert.Equal("selection:0ee13606b835a436", ScanFileHistory.Scope(new HashSet<string> { "internal_use_only" }, new HashSet<string> { ".txt" }));
        Assert.Equal("selection:1bb987d87f313282", ScanFileHistory.Scope(new HashSet<string>(StringComparer.Ordinal), null));
        Assert.Equal(
            "selection:23c7e48aa3ac93d2",
            ScanFileHistory.Scope(new HashSet<string> { "x", "A<+", "\u0416", "\U00010000", "\uE000" }, new HashSet<string> { ".txt" }));
    }

    [Fact]
    public void CurrentRequiresPythonCompatibleEvidence()
    {
        var statePath = Path.Combine(_root, "state-current.json");
        var path = @"C:\Users\Test\Documents\a.txt";
        var key = path.ToLowerInvariant();
        var state = new JsonObject
        {
            ["files"] = new JsonObject
            {
                [key] = new JsonObject
                {
                    ["size"] = 10,
                    ["mtime"] = 100,
                    ["hash"] = "abc",
                    ["analysis_version"] = "v1",
                    ["analysis_scope"] = "selection:x",
                },
            },
            ["hashes"] = new JsonObject { ["abc"] = 100 },
        };
        File.WriteAllText(statePath, state.ToJsonString());
        var history = ScanFileHistory.Open(statePath, _log);

        Assert.True(history.IsCurrent(path, 10, 100, "v1", "selection:x"));
        Assert.False(history.IsCurrent(path, 11, 100, "v1", "selection:x"));
        Assert.False(history.IsCurrent(path, 10, 101, "v1", "selection:x"));
        Assert.False(history.IsCurrent(path, 10, 100, "v2", "selection:x"));
        Assert.False(history.IsCurrent(path, 10, 100, "v1", "all"));

        state["files"]![key]!["hash"] = "missing-from-hashes";
        File.WriteAllText(statePath, state.ToJsonString());
        Assert.False(ScanFileHistory.Open(statePath, _log).IsCurrent(path, 10, 100, "v1", "selection:x"));

        state = new JsonObject
        {
            ["files"] = new JsonObject { [key] = new JsonObject { ["size"] = 10, ["mtime"] = 100 } },
        };
        File.WriteAllText(statePath, state.ToJsonString());
        Assert.False(ScanFileHistory.Open(statePath, _log).IsCurrent(path, 10, 100, "v1", "all"));
    }

    [Fact]
    public void AcceptedPayloadMergesWithoutDroppingUnknownState()
    {
        var statePath = Path.Combine(_root, "state-merge.json");
        var path = @"C:\Users\Test\Documents\merge.txt";
        var key = path.ToLowerInvariant();
        var state = new JsonObject
        {
            ["unknown_root"] = new JsonObject { ["keep"] = true },
            ["files"] = new JsonObject
            {
                [key] = new JsonObject
                {
                    ["size"] = 1,
                    ["mtime"] = 10,
                    ["hash"] = "old-hash",
                    ["custom_row"] = "keep",
                },
                ["other"] = new JsonObject { ["size"] = 2, ["mtime"] = 20, ["custom"] = 7 },
            },
            ["hashes"] = new JsonObject { ["old-hash"] = 10 },
        };
        File.WriteAllText(statePath, state.ToJsonString());
        var history = ScanFileHistory.Open(statePath, _log);

        history.RecordAccepted(ValidPayload(path, 12, 200, "new-hash", "event-new"));
        history.SaveIfChanged();

        var saved = JsonNode.Parse(File.ReadAllText(statePath))!.AsObject();
        Assert.True(saved["unknown_root"]!["keep"]!.GetValue<bool>());
        Assert.Equal(7, saved["files"]!["other"]!["custom"]!.GetValue<int>());
        var row = saved["files"]![key]!.AsObject();
        Assert.Equal("keep", row["custom_row"]!.GetValue<string>());
        Assert.Equal(12, row["size"]!.GetValue<long>());
        Assert.Equal(200, row["mtime"]!.GetValue<long>());
        Assert.Equal("new-hash", row["hash"]!.GetValue<string>());
        Assert.Equal("event-new", row["event_id"]!.GetValue<string>());
        Assert.Equal("text", row["source_kind"]!.GetValue<string>());
        Assert.True(saved["hashes"]!.AsObject().ContainsKey("old-hash"));
        Assert.True(saved["hashes"]!.AsObject().ContainsKey("new-hash"));
    }

    [Theory]
    [InlineData("{not-json")]
    [InlineData("")]
    public void CorruptedHistoryIsNeverReplacedByCacheUpdate(string content)
    {
        var statePath = Path.Combine(_root, "state-corrupt-" + content.Length + ".json");
        if (content.Length == 0)
        {
            content = "{\"files\":{},\"hashes\":null}";
        }

        File.WriteAllText(statePath, content);
        var before = File.ReadAllBytes(statePath);
        var history = ScanFileHistory.Open(statePath, _log);

        history.RecordAccepted(ValidPayload(@"C:\Users\Test\new.txt", 1, 1, "hash", "event"));
        history.SaveIfChanged();

        Assert.Equal(before, File.ReadAllBytes(statePath));
    }

    [Fact]
    public void NoAcceptedUpdateDoesNotRewriteHistory()
    {
        var statePath = Path.Combine(_root, "state-nowrite.json");
        File.WriteAllText(statePath, "{\"files\":{},\"hashes\":{}}");
        var stamp = new DateTime(2001, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        File.SetLastWriteTimeUtc(statePath, stamp);
        var history = ScanFileHistory.Open(statePath, _log);

        history.SaveIfChanged();

        Assert.Equal(stamp, File.GetLastWriteTimeUtc(statePath));
    }

    [Fact]
    public void DelayedOlderAckDoesNotOverwriteNewerRow()
    {
        var statePath = Path.Combine(_root, "state-delayed.json");
        var path = @"C:\Users\Test\Documents\delayed.txt";
        var key = path.ToLowerInvariant();
        var state = new JsonObject
        {
            ["files"] = new JsonObject
            {
                [key] = new JsonObject
                {
                    ["size"] = 10,
                    ["mtime"] = 200,
                    ["hash"] = "newer",
                    ["event_id"] = "newer-event",
                },
            },
            ["hashes"] = new JsonObject { ["newer"] = 200 },
        };
        File.WriteAllText(statePath, state.ToJsonString());
        var history = ScanFileHistory.Open(statePath, _log);

        history.RecordAccepted(ValidPayload(path, 10, 100, "older", "older-event"));
        history.SaveIfChanged();

        var row = JsonNode.Parse(File.ReadAllText(statePath))!["files"]![key]!.AsObject();
        Assert.Equal(200, row["mtime"]!.GetValue<long>());
        Assert.Equal("newer", row["hash"]!.GetValue<string>());
        Assert.Equal("newer-event", row["event_id"]!.GetValue<string>());
        Assert.False(JsonNode.Parse(File.ReadAllText(statePath))!["hashes"]!.AsObject().ContainsKey("older"));
    }


    [Fact]
    public void UniqueMixedCaseLegacyRowMigratesWithoutDuplicate()
    {
        var statePath = Path.Combine(_root, "state-mixed-case.json");
        var path = @"C:\Users\Test\Documents\Mixed.TXT";
        var canonicalKey = path.ToLowerInvariant();
        var legacyKey = @"C:\Users\Test\Documents\Mixed.TXT";
        var state = new JsonObject
        {
            ["files"] = new JsonObject
            {
                [legacyKey] = new JsonObject
                {
                    ["size"] = 1,
                    ["mtime"] = 10,
                    ["hash"] = "old-hash",
                    ["python_extra"] = "preserve",
                },
                ["other"] = new JsonObject { ["size"] = 2, ["mtime"] = 20, ["custom"] = 7 },
            },
            ["hashes"] = new JsonObject { ["old-hash"] = 10 },
        };
        File.WriteAllText(statePath, state.ToJsonString());
        var history = ScanFileHistory.Open(statePath, _log);

        history.RecordAccepted(ValidPayload(path, 3, 30, "new-hash", "event-new"));
        history.SaveIfChanged();

        var files = JsonNode.Parse(File.ReadAllText(statePath))!["files"]!.AsObject();
        Assert.False(files.ContainsKey(legacyKey));
        Assert.True(files.ContainsKey(canonicalKey));
        Assert.Equal("preserve", files[canonicalKey]!["python_extra"]!.GetValue<string>());
        Assert.Equal("new-hash", files[canonicalKey]!["hash"]!.GetValue<string>());
        Assert.Equal(7, files["other"]!["custom"]!.GetValue<int>());
    }

    [Fact]
    public void InvalidTouchedRowIsPreservedWhileValidNeighbourUpdates()
    {
        var statePath = Path.Combine(_root, "state-invalid-row.json");
        var badPath = @"C:\Users\Test\bad.txt";
        var goodPath = @"C:\Users\Test\good.txt";
        var badKey = badPath.ToLowerInvariant();
        var goodKey = goodPath.ToLowerInvariant();
        var state = new JsonObject
        {
            ["files"] = new JsonObject
            {
                [badKey] = "corrupt-scalar",
            },
            ["hashes"] = new JsonObject(),
        };
        File.WriteAllText(statePath, state.ToJsonString());
        var history = ScanFileHistory.Open(statePath, _log);

        history.RecordAccepted(ValidPayload(badPath, 1, 10, "bad-hash", "bad-event"));
        history.RecordAccepted(ValidPayload(goodPath, 2, 20, "good-hash", "good-event"));
        history.SaveIfChanged();

        var files = JsonNode.Parse(File.ReadAllText(statePath))!["files"]!.AsObject();
        Assert.Equal("corrupt-scalar", files[badKey]!.GetValue<string>());
        Assert.Equal("good-hash", files[goodKey]!["hash"]!.GetValue<string>());
    }

    [Fact]
    public void WhitespaceAnalysisMetadataIsNotEvidence()
    {
        var statePath = Path.Combine(_root, "state-whitespace.json");
        var path = @"C:\Users\Test\whitespace.txt";
        var key = path.ToLowerInvariant();
        var state = new JsonObject
        {
            ["files"] = new JsonObject
            {
                [key] = new JsonObject
                {
                    ["size"] = 1,
                    ["mtime"] = 10,
                    ["hash"] = "hash",
                    ["analysis_version"] = " ",
                    ["analysis_scope"] = " ",
                },
            },
            ["hashes"] = new JsonObject { ["hash"] = 10 },
        };
        File.WriteAllText(statePath, state.ToJsonString());
        var history = ScanFileHistory.Open(statePath, _log);

        Assert.False(history.IsCurrent(path, 1, 10, " ", " "));

        var payload = ValidPayload(path, 1, 10, "hash", "event");
        payload["metadata"]!["analysis_version"] = " ";
        payload["metadata"]!["analysis_scope"] = " ";
        history.RecordAccepted(payload);
        history.SaveIfChanged();

        var row = JsonNode.Parse(File.ReadAllText(statePath))!["files"]![key]!.AsObject();
        Assert.False(row.ContainsKey("event_id"));
    }

    [Fact]
    public void CollectDeletedScopesMissingRowsWithoutRemovingThem()
    {
        var scanRoot = Path.Combine(_root, "deleted-root");
        Directory.CreateDirectory(scanRoot);
        var missingInside = Path.Combine(scanRoot, "missing.txt");
        var missingOutside = Path.Combine(_root, "outside.txt");
        var existingInside = Path.Combine(scanRoot, "existing.txt");
        File.WriteAllText(existingInside, "still here");
        var statePath = Path.Combine(_root, "state-collect-deleted.json");
        static JsonObject Row(string hash, string eventId) => new()
        {
            ["hash"] = hash,
            ["event_id"] = eventId,
            ["source_kind"] = "text",
            ["size"] = 1,
            ["mtime"] = 1,
        };
        var state = new JsonObject
        {
            ["files"] = new JsonObject
            {
                [missingInside.ToLowerInvariant()] = Row("inside-hash", "inside-event"),
                [missingOutside.ToLowerInvariant()] = Row("outside-hash", "outside-event"),
                [existingInside.ToLowerInvariant()] = Row("existing-hash", "existing-event"),
            },
            ["hashes"] = new JsonObject(),
        };
        File.WriteAllText(statePath, state.ToJsonString());
        var history = ScanFileHistory.Open(statePath, _log);
        var output = new List<ScanResolutionEvent>();

        history.CollectDeleted(new[] { scanRoot }, new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".txt" }, output);

        var item = Assert.Single(output);
        Assert.Equal("inside-event", item.EventId);
        Assert.Equal("inside-hash", item.FileHash);
        var savedFiles = JsonNode.Parse(File.ReadAllText(statePath))!["files"]!.AsObject();
        Assert.True(savedFiles.ContainsKey(missingInside.ToLowerInvariant()));
        Assert.True(savedFiles.ContainsKey(missingOutside.ToLowerInvariant()));

        output.Clear();
        history.CollectDeleted(new[] { scanRoot }, new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".log" }, output);
        Assert.Empty(output);
    }

    [Fact]
    public void ConfirmedDeletionRemovesOnlyMatchingMissingRowAndKeepsHashEvidence()
    {
        var scanRoot = Path.Combine(_root, "confirm-root");
        Directory.CreateDirectory(scanRoot);
        var missing = Path.Combine(scanRoot, "missing.txt");
        var mismatched = Path.Combine(scanRoot, "mismatched.txt");
        var unrelated = Path.Combine(scanRoot, "unrelated.txt");
        var statePath = Path.Combine(_root, "state-confirm-deleted.json");
        static JsonObject Row(string hash, string eventId) => new()
        {
            ["hash"] = hash,
            ["event_id"] = eventId,
            ["source_kind"] = "text",
        };
        var state = new JsonObject
        {
            ["files"] = new JsonObject
            {
                [missing.ToLowerInvariant()] = Row("missing-hash", "missing-event"),
                [mismatched.ToLowerInvariant()] = Row("new-hash", "new-event"),
                [unrelated.ToLowerInvariant()] = Row("unrelated-hash", "unrelated-event"),
            },
            ["hashes"] = new JsonObject
            {
                ["missing-hash"] = 1,
                ["new-hash"] = 1,
                ["unrelated-hash"] = 1,
            },
        };
        File.WriteAllText(statePath, state.ToJsonString());
        var history = ScanFileHistory.Open(statePath, _log);

        history.RemoveConfirmedDeleted(new[]
        {
            new ScanResolutionEvent(missing, "missing-hash", "missing-event", "text"),
            new ScanResolutionEvent(mismatched, "old-hash", "old-event", "text"),
        });
        history.SaveIfChanged();

        var saved = JsonNode.Parse(File.ReadAllText(statePath))!.AsObject();
        var files = saved["files"]!.AsObject();
        Assert.False(files.ContainsKey(missing.ToLowerInvariant()));
        Assert.True(files.ContainsKey(mismatched.ToLowerInvariant()));
        Assert.True(files.ContainsKey(unrelated.ToLowerInvariant()));
        Assert.True(saved["hashes"]!.AsObject().ContainsKey("missing-hash"));
    }

    private static JsonObject ValidPayload(string path, long size, long mtime, string hash, string eventId) => new()
    {
        ["file_path"] = path,
        ["file_hash"] = hash,
        ["file_size"] = size,
        ["event_id"] = eventId,
        ["source_kind"] = "text",
        ["metadata"] = new JsonObject
        {
            ["mtime"] = mtime,
            ["analysis_version"] = "scan-test",
            ["analysis_scope"] = "all",
        },
    };

    public void Dispose()
    {
        _log.Dispose();
        try
        {
            Directory.Delete(_root, recursive: true);
        }
        catch (Exception)
        {
        }
    }
}

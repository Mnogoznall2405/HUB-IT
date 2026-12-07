using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeAgentToolsAppContainerTests
{
    [Fact]
    public async Task AgentToolsCreatesAndExtractsXlsxInsideStandardAppContainerOverMcp()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal)) return;
        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        var fixture = Path.Combine(Path.GetTempPath(), "hub-agenttools-ac-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(fixture);
        AppContainerSession? container = null;
        IsolatedProcessPipeSet? pipes = null;
        IsolatedProcess? process = null;
        try
        {
            var staging = Path.Combine(fixture, "runtime");
            Directory.CreateDirectory(staging);
            File.Copy(artifacts.AgentToolsExe, Path.Combine(staging, "Hub.AgentTools.exe"));
            container = AppContainerSession.Create();
            var runtime = container.SealRuntimeCopyReadExecute(staging);
            var project = Path.Combine(container.WorkspacePath, "project");
            Directory.CreateDirectory(project);
            var environment = container.CreateBaseEnvironment().ToDictionary(x => x.Key, x => x.Value, StringComparer.OrdinalIgnoreCase);
            environment["HOME"] = container.WorkspacePath;
            environment["USERPROFILE"] = container.WorkspacePath;
            environment["HUB_AGENTTOOLS_DEBUG_PARSE_ERRORS"] = "1";
            pipes = new IsolatedProcessPipeSet();
            process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = runtime.GetExecutable("Hub.AgentTools.exe"),
                Arguments = ["--workspace", "."],
                WorkingDirectory = project,
                EnvironmentVariables = environment,
                Limits = new AgentIsolationLimits { ActiveProcessLimit = 2, ProcessMemoryLimitBytes = 1024L * 1024 * 1024, JobMemoryLimitBytes = 1024L * 1024 * 1024, PerProcessUserTimeLimit = TimeSpan.FromMinutes(2), PerJobUserTimeLimit = TimeSpan.FromMinutes(2) },
                AppContainer = container,
                StandardPipes = pipes,
                AppContainerMode = AppContainerIsolationMode.Standard,
            });

            var writer = new StreamWriter(pipes.InputWriter, new UTF8Encoding(false), leaveOpen: true);
            var reader = new StreamReader(pipes.OutputReader, Encoding.UTF8, leaveOpen: true);
            await WriteJsonLine(writer, new { jsonrpc = "2.0", id = 1, method = "initialize", @params = new { protocolVersion = "2025-03-26", capabilities = new { }, clientInfo = new { name = "appcontainer-test", version = "1.0" } } });
            using var initialize = await ReadJsonLine(reader, 1);
            Assert.Equal("Hub.AgentTools", initialize.RootElement.GetProperty("result").GetProperty("serverInfo").GetProperty("name").GetString());

            await WriteJsonLine(writer, new { jsonrpc = "2.0", method = "notifications/initialized", @params = new { } });
            await WriteJsonLine(writer, new { jsonrpc = "2.0", id = 2, method = "tools/list", @params = new { } });
            var list = await ReadJsonLine(reader, 2);
            var names = list.RootElement.GetProperty("result").GetProperty("tools").EnumerateArray().Select(x => x.GetProperty("name").GetString()).ToHashSet(StringComparer.Ordinal);
            Assert.True(names.Count >= 6, "Expected at least the original six document tools, got: " + string.Join(",", names.Order()));
            foreach (var expected in new[] { "read_document", "read_pages", "extract_tables", "validate_artifact", "create_docx", "create_xlsx" }) Assert.Contains(expected, names);

            await WriteJsonLine(writer, new
            {
                jsonrpc = "2.0",
                id = 3,
                method = "tools/call",
                @params = new
                {
                    name = "create_xlsx",
                    arguments = new
                    {
                        path = "output/probe.xlsx",
                        sheetName = "Sheet1",
                        rows = new[] { new[] { "a" }, new[] { "1" } },
                        hasHeader = true,
                    },
                },
            });
            var create = await ReadJsonLine(reader, 3);
            var structured = create.RootElement.GetProperty("result").GetProperty("structuredContent");
            Assert.True(structured.GetProperty("valid").GetBoolean(), "create_xlsx validation failed inside the standard AppContainer: " + create.RootElement.GetRawText());
            Assert.True(structured.GetProperty("reopenedOk").GetBoolean(), "create_xlsx did not reopen inside the standard AppContainer: " + create.RootElement.GetRawText());

            await WriteJsonLine(writer, new
            {
                jsonrpc = "2.0",
                id = 30,
                method = "tools/call",
                @params = new
                {
                    name = "create_xlsx",
                    arguments = new
                    {
                        path = "output/probe.xlsx",
                        rows = new[] { new[] { "duplicate" } },
                    },
                },
            });
            using var duplicate = await ReadJsonLine(reader, 30);
            Assert.Contains("Generated document already exists", duplicate.RootElement.GetRawText(), StringComparison.Ordinal);

            await WriteJsonLine(writer, new
            {
                jsonrpc = "2.0",
                id = 4,
                method = "tools/call",
                @params = new { name = "extract_tables", arguments = new { path = "output/probe.xlsx" } },
            });
            using var extract = await ReadJsonLine(reader, 4);
            var extracted = extract.RootElement.GetProperty("result");
            Assert.True(extracted.TryGetProperty("structuredContent", out var contents), extracted.GetRawText());
            Assert.Equal("1", contents.GetProperty("tables")[0].GetProperty("rows")[1][0].GetString());

            await WriteJsonLine(writer, new
            {
                jsonrpc = "2.0",
                id = 5,
                method = "tools/call",
                @params = new { name = "read_document", arguments = new { path = "output/probe.xlsx" } },
            });
            using var read = await ReadJsonLine(reader, 5);
            var result = read.RootElement.GetProperty("result");
            Assert.True(result.TryGetProperty("structuredContent", out var document), result.GetRawText());
            Assert.Contains("1", document.GetProperty("text").GetString()!.Split(Environment.NewLine));

            await WriteJsonLine(writer, new
            {
                jsonrpc = "2.0",
                id = 6,
                method = "tools/call",
                @params = new
                {
                    name = "create_docx",
                    arguments = new
                    {
                        path = "output/typed.docx",
                        planJson = "[{\"op\":\"changeText\",\"target\":{\"paraId\":\"auto-0000\",\"expect\":\"\",\"occurrence\":0},\"with\":\"Служебная записка\",\"mode\":\"Direct\"}]",
                    },
                },
            });
            using var typedDocx = await ReadJsonLine(reader, 6);
            Assert.DoesNotContain("\"isError\":true", typedDocx.RootElement.GetRawText(), StringComparison.Ordinal);
            Assert.True(File.Exists(Path.Combine(project, "output", "typed.docx")), typedDocx.RootElement.GetRawText());

            await WriteJsonLine(writer, new
            {
                jsonrpc = "2.0",
                id = 7,
                method = "tools/call",
                @params = new
                {
                    name = "create_xlsx",
                    arguments = new
                    {
                        path = "output/typed.xlsx",
                        planJson = "[{\"op\":\"setCell\",\"target\":{\"sheetId\":1,\"address\":\"A1\"},\"value\":\"Инвентарь\",\"valueKind\":\"String\"}]",
                    },
                },
            });
            using var typedXlsx = await ReadJsonLine(reader, 7);
            Assert.DoesNotContain("\"isError\":true", typedXlsx.RootElement.GetRawText(), StringComparison.Ordinal);
            Assert.True(File.Exists(Path.Combine(project, "output", "typed.xlsx")), typedXlsx.RootElement.GetRawText());

            await WriteJsonLine(writer, new
            {
                jsonrpc = "2.0",
                id = 8,
                method = "tools/call",
                @params = new
                {
                    name = "create_pptx",
                    arguments = new
                    {
                        path = "output/typed.pptx",
                        planJson = "[{\"op\":\"insertSlide\",\"slide\":{\"layout\":\"titleAndContent\",\"title\":\"Отчёт\",\"body\":[\"Первый пункт\"]}}]",
                    },
                },
            });
            using var typedPptx = await ReadJsonLine(reader, 8);
            Assert.DoesNotContain("\"isError\":true", typedPptx.RootElement.GetRawText(), StringComparison.Ordinal);
            Assert.True(File.Exists(Path.Combine(project, "output", "typed.pptx")), typedPptx.RootElement.GetRawText());

            pipes.InputWriter.Dispose();
            Assert.True(await process.WaitForExitAsync(TimeSpan.FromSeconds(8)), "AgentTools did not exit after stdin closed. stderr=" + pipes.GetErrorOutput());
        }
        catch (Exception exception)
        {
            throw new InvalidOperationException("AgentTools AppContainer stdio handshake failed. stderr=" + pipes?.GetErrorOutput(), exception);
        }
        finally
        {
            try { if (process is not null && !process.HasExited) process.Terminate(); } catch { }
            try { process?.Dispose(); } catch { }
            try { pipes?.Dispose(); } catch { }
            try { container?.Dispose(); } catch { }
            try { if (Directory.Exists(fixture)) Directory.Delete(fixture, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task BrokeredOcrRunsWorkerInSiblingContainerWhileMcpHostStaysInsideBrokerContainer()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal)) return;
        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        var repositoryRoot = FindRepositoryRoot();
        var ocrRoot = Path.Combine(artifacts.RuntimeRoot, "ocr");
        var scanFixture = Path.Combine(repositoryRoot, "desktop", "opencode-shim", "acceptance", "fixtures", "fixture-scanned.pdf");
        if (!Directory.Exists(ocrRoot) || !File.Exists(scanFixture)) return;
        var artifactManifest = OpenCodeShimTestArtifacts.ReadManifest(Path.Combine(repositoryRoot, "desktop", "opencode-shim", "artifact-manifest.json"));
        var workerHash = artifactManifest["ocr/worker/Hub.Documents.Worker.exe"].Sha256;
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(ocrRoot, OcrTreePinsOnly(artifactManifest));
        Assert.NotNull(executor);

        var fixture = Path.Combine(Path.GetTempPath(), "hub-agenttools-ocr-varA-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(fixture);
        AppContainerSession? container = null;
        IsolatedProcessPipeSet? pipes = null;
        IsolatedProcess? process = null;
        BrokeredOcrPipeServer? ocrServer = null;
        try
        {
            var staging = Path.Combine(fixture, "runtime");
            Directory.CreateDirectory(staging);
            File.Copy(artifacts.AgentToolsExe, Path.Combine(staging, "Hub.AgentTools.exe"));
            container = AppContainerSession.Create();
            var runtime = container.SealRuntimeCopyReadExecute(staging);
            var project = Path.Combine(container.WorkspacePath, "project");
            Directory.CreateDirectory(Path.Combine(project, "input"));
            File.Copy(scanFixture, Path.Combine(project, "input", "scan.pdf"));

            // The trusted side of the test composition is exactly the production shape: the pipe
            // server and executor run outside the container, while Hub.AgentTools runs inside it.
            ocrServer = BrokeredOcrPipeServer.Create(container, executor.ExecuteAsync);
            var environment = container.CreateBaseEnvironment().ToDictionary(x => x.Key, x => x.Value, StringComparer.OrdinalIgnoreCase);
            environment["HOME"] = container.WorkspacePath;
            environment["USERPROFILE"] = container.WorkspacePath;
            environment["HUB_DOCUMENTS_OCR_ENABLED"] = "1";
            environment["HUB_DOCUMENTS_OCR_BROKER_PIPE"] = ocrServer.PipeName;
            pipes = new IsolatedProcessPipeSet();
            process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = runtime.GetExecutable("Hub.AgentTools.exe"),
                Arguments = ["--workspace", "."],
                WorkingDirectory = project,
                EnvironmentVariables = environment,
                Limits = new AgentIsolationLimits
                {
                    ActiveProcessLimit = 4,
                    ProcessMemoryLimitBytes = 1024L * 1024 * 1024,
                    JobMemoryLimitBytes = 1024L * 1024 * 1024,
                    PerProcessUserTimeLimit = TimeSpan.FromMinutes(10),
                    PerJobUserTimeLimit = TimeSpan.FromMinutes(10),
                },
                AppContainer = container,
                StandardPipes = pipes,
                AppContainerMode = AppContainerIsolationMode.Standard,
            });

            var writer = new StreamWriter(pipes.InputWriter, new UTF8Encoding(false), leaveOpen: true);
            var reader = new StreamReader(pipes.OutputReader, Encoding.UTF8, leaveOpen: true);
            await WriteJsonLine(writer, new { jsonrpc = "2.0", id = 1, method = "initialize", @params = new { protocolVersion = "2025-03-26", capabilities = new { }, clientInfo = new { name = "ocr-variant-a-test", version = "1.0" } } });
            using var initialize = await ReadJsonLine(reader, 1);
            await WriteJsonLine(writer, new { jsonrpc = "2.0", method = "notifications/initialized", @params = new { } });
            await WriteJsonLine(writer, new
            {
                jsonrpc = "2.0",
                id = 2,
                method = "tools/call",
                @params = new { name = "read_pages", arguments = new { path = "input/scan.pdf", pages = "1", maxCharsPerPage = 8000 } },
            });
            using var response = await ReadJsonLine(reader, 2);
            var raw = response.RootElement.GetRawText();
            Assert.DoesNotContain("\"isError\":true", raw, StringComparison.Ordinal);
            var structured = response.RootElement.GetProperty("result").GetProperty("structuredContent");
            var text = structured.GetProperty("pages")[0].GetProperty("text").GetString() ?? "";
            var warnings = string.Join("\n", structured.GetProperty("warnings").EnumerateArray().Select(x => x.GetString()));
            Assert.True(text.Trim().Length > 20, "expected real brokered OCR text. raw=" + raw + " stderr=" + pipes.GetErrorOutput());
            Assert.Contains("ocr_applied:", warnings, StringComparison.Ordinal);
            Assert.DoesNotContain("ocr_failed", warnings, StringComparison.Ordinal);

            pipes.InputWriter.Dispose();
            Assert.True(await process.WaitForExitAsync(TimeSpan.FromSeconds(8)), "AgentTools did not exit after stdin closed. stderr=" + pipes.GetErrorOutput());
        }
        catch (Exception exception)
        {
            throw new InvalidOperationException("Variant A brokered OCR composition failed. stderr=" + pipes?.GetErrorOutput(), exception);
        }
        finally
        {
            try { if (process is not null && !process.HasExited) process.Terminate(); } catch { }
            try { process?.Dispose(); } catch { }
            try { pipes?.Dispose(); } catch { }
            try { if (ocrServer is not null) await ocrServer.DisposeAsync(); } catch { }
            try { container?.Dispose(); } catch { }
            try { if (Directory.Exists(fixture)) Directory.Delete(fixture, recursive: true); } catch { }
        }
    }

    private static IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> OcrTreePinsOnly(
        IReadOnlyDictionary<string, OpenCodeShimTestArtifacts.ManifestRuntimeFile> manifest)
    {
        var pins = new Dictionary<string, OpenCodeRuntimeArtifactManifestEntry>(StringComparer.OrdinalIgnoreCase);
        foreach (var pair in manifest)
        {
            if (pair.Key.StartsWith("ocr/", StringComparison.Ordinal))
            {
                pins[pair.Key] = new OpenCodeRuntimeArtifactManifestEntry(pair.Key, pair.Value.SizeBytes, pair.Value.Sha256);
            }
        }

        return pins;
    }

    private static string FindRepositoryRoot()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null)
        {
            if (File.Exists(Path.Combine(directory.FullName, "desktop", "Hub.Desktop.sln"))) return directory.FullName;
            directory = directory.Parent;
        }

        throw new InvalidOperationException("Could not locate the repository root.");
    }

    private static async Task WriteJsonLine(StreamWriter writer, object value)
    {
        await writer.WriteLineAsync(JsonSerializer.Serialize(value));
        await writer.FlushAsync();
    }

    private static async Task<JsonDocument> ReadJsonLine(StreamReader reader, int id)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        while (true)
        {
            var line = await reader.ReadLineAsync(timeout.Token) ?? throw new EndOfStreamException("AgentTools stdout closed.");
            if (line.Trim().Length == 0) continue;
            var document = JsonDocument.Parse(line);
            if (document.RootElement.TryGetProperty("id", out var responseId) && responseId.GetInt32() == id) return document;
        }
    }
}

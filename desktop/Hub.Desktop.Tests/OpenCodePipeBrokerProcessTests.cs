using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodePipeBrokerProcessTests
{
    [Fact]
    public async Task BrokerCanGetApiInfoFromRealPipeShimProcess()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var bun = Environment.GetEnvironmentVariable("HUB_TEST_BUN") ?? @"C:\Project\opencode-artifacts\buildev\bun-1.4.4\bun-windows-x64\bun.exe";
        var shim = Environment.GetEnvironmentVariable("HUB_TEST_PIPE_SHIM") ?? @"C:\Project\opencode-artifacts\pipe-shim-build\pipe-shim.js";
        Assert.True(File.Exists(bun), "The opt-in OpenCode shim test Bun runtime is missing: " + bun);
        Assert.True(File.Exists(shim), "The opt-in OpenCode shim test artifact is missing: " + shim);

        var workspace = Path.Combine(Path.GetTempPath(), "opencode-broker-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(workspace);
        using var process = new Process();
        process.StartInfo = new ProcessStartInfo(bun, shim)
        {
            WorkingDirectory = workspace,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        process.Start();
        try
        {
            using var handler = new OpenCodeEgressHttpMessageHandler();
            await using var broker = new OpenCodePipeBroker(
                process.StandardOutput.BaseStream,
                process.StandardInput.BaseStream,
                new ExactUriEgressPolicy([]),
                handler,
                () => { try { process.Kill(entireProcessTree: true); } catch { } },
                new OpenCodePipeBrokerOptions
                {
                    InitEnvironmentAllowlist = ["HOME", "USERPROFILE", "TEMP", "TMP", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"],
                    HandshakeTimeout = TimeSpan.FromSeconds(10),
                });
            await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(10));
            await using var stream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/info", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var metadata = await stream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(200, metadata.Status);
            var body = new MemoryStream();
            using var bodyTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await foreach (var chunk in stream.Body.ReadAllAsync(bodyTimeout.Token))
            {
                body.Write(chunk);
            }
            await stream.Completion.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Contains("2.4.2", Encoding.UTF8.GetString(body.ToArray()), StringComparison.Ordinal);
        }
        finally
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { }
            try { Directory.Delete(workspace, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task BrokerCanUseCoreApisFromShimInsideStandardAppContainerWithoutNetworkCapabilities()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var bun = Environment.GetEnvironmentVariable("HUB_TEST_BUN") ?? @"C:\Project\opencode-artifacts\buildev\bun-1.4.4\bun-windows-x64\bun.exe";
        var shim = Environment.GetEnvironmentVariable("HUB_TEST_PIPE_SHIM") ?? @"C:\Project\opencode-artifacts\pipe-shim-build\pipe-shim.js";
        var ptyPackage = Environment.GetEnvironmentVariable("HUB_TEST_PTY_PACKAGE") ?? @"C:\Project\opencode-upstream\node_modules\.bun\node_modules\@opencode\pty-win32-x64";
        Assert.True(File.Exists(bun), "The opt-in OpenCode shim test Bun runtime is missing: " + bun);
        Assert.True(File.Exists(shim), "The opt-in OpenCode shim test artifact is missing: " + shim);
        Assert.True(Directory.Exists(ptyPackage), "The opt-in OpenCode shim PTY dependency is missing: " + ptyPackage);

        using var fixture = new ShimFixture();
        using var container = AppContainerSession.Create();
        var staging = Path.Combine(fixture.Path, "runtime-source");
        Directory.CreateDirectory(staging);
        File.Copy(bun, Path.Combine(staging, "bun.exe"));
        foreach (var artifact in Directory.EnumerateFiles(Path.GetDirectoryName(shim)!))
        {
            File.Copy(artifact, Path.Combine(staging, Path.GetFileName(artifact)));
        }

        CopyDirectory(ptyPackage, Path.Combine(staging, "node_modules", "@opencode", "pty-win32-x64"));

        var runtime = container.SealRuntimeCopyReadExecute(staging);
        var executable = runtime.GetExecutable("bun.exe");
        var environment = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        foreach (var variable in container.CreateBaseEnvironment())
        {
            environment[variable.Key] = variable.Value;
        }

        environment["HOME"] = container.WorkspacePath;
        environment["USERPROFILE"] = container.WorkspacePath;
        environment["XDG_CACHE_HOME"] = Path.Combine(container.WorkspacePath, ".cache");
        environment["XDG_CONFIG_HOME"] = Path.Combine(container.WorkspacePath, ".config");
        environment["XDG_DATA_HOME"] = Path.Combine(container.WorkspacePath, ".local", "share");
        environment["XDG_STATE_HOME"] = Path.Combine(container.WorkspacePath, ".local", "state");

        using var pipes = new IsolatedProcessPipeSet();
        using var process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = executable,
            Arguments = [Path.Combine(runtime.RootPath, "pipe-shim.js")],
            WorkingDirectory = container.WorkspacePath,
            EnvironmentVariables = environment,
            Limits = new AgentIsolationLimits
            {
                ActiveProcessLimit = 4,
                ProcessMemoryLimitBytes = 1536L * 1024 * 1024,
                JobMemoryLimitBytes = 2048L * 1024 * 1024,
                PerProcessUserTimeLimit = TimeSpan.FromMinutes(2),
                PerJobUserTimeLimit = TimeSpan.FromMinutes(2),
            },
            AppContainer = container,
            StandardPipes = pipes,
            AppContainerMode = AppContainerIsolationMode.Standard,
        });

        try
        {
            using var handler = new OpenCodeEgressHttpMessageHandler();
            await using var broker = new OpenCodePipeBroker(
                pipes.OutputReader,
                pipes.InputWriter,
                new ExactUriEgressPolicy([]),
                handler,
                () => { try { process.Terminate(); } catch { } },
                new OpenCodePipeBrokerOptions
                {
                    InitEnvironmentAllowlist = ["HOME", "USERPROFILE", "TEMP", "TMP", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"],
                    HandshakeTimeout = TimeSpan.FromSeconds(15),
                },
                leaveOpen: true);
            await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(15));
            await using var stream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/info", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var metadata = await stream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(200, metadata.Status);
            var body = new MemoryStream();
            using var bodyTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await foreach (var chunk in stream.Body.ReadAllAsync(bodyTimeout.Token))
            {
                body.Write(chunk);
            }

            await stream.Completion.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Contains("2.4.2", Encoding.UTF8.GetString(body.ToArray()), StringComparison.Ordinal);

            await using var eventStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/event", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var eventMetadata = await eventStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(200, eventMetadata.Status);
            Assert.Contains("text/event-stream", eventMetadata.Headers.FirstOrDefault(header => string.Equals(header.Key, "content-type", StringComparison.OrdinalIgnoreCase)).Value, StringComparison.OrdinalIgnoreCase);

            using var eventReadTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var firstEventChunk = await eventStream.Body.ReadAsync(eventReadTimeout.Token);
            Assert.Contains("server.connected", Encoding.UTF8.GetString(firstEventChunk), StringComparison.Ordinal);

            await using var listStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/session", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var listBody = await ReadResponseBody(listStream);
            Assert.Equal(200, (await listStream.ResponseStart).Status);
            using (var listDocument = JsonDocument.Parse(listBody))
            {
                Assert.Equal(JsonValueKind.Array, listDocument.RootElement.GetProperty("data").ValueKind);
            }

            eventStream.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => eventStream.Completion);

            var createBody = Encoding.UTF8.GetBytes("{}");
            await using var createStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                "/api/session",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                createBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var createdBody = await ReadResponseBody(createStream);
            var createMetadata = await createStream.ResponseStart;
            Assert.True(createMetadata.Status is 200 or 201, "Unexpected session.create status " + createMetadata.Status + ": " + Encoding.UTF8.GetString(createdBody));
            using (var createdDocument = JsonDocument.Parse(createdBody))
            {
                Assert.False(string.IsNullOrWhiteSpace(createdDocument.RootElement.GetProperty("data").GetProperty("id").GetString()));
            }

            await broker.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(await process.WaitForExitAsync(TimeSpan.FromSeconds(5)), "The real shim process did not exit after the broker Shutdown frame. stderr=" + pipes.GetErrorOutput());
            await pipes.ErrorDrainCompleted.WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (Exception exception)
        {
            throw new InvalidOperationException("The AppContainer shim broker smoke failed. stderr=" + pipes.GetErrorOutput(), exception);
        }
        finally
        {
            try { if (!process.HasExited) process.Terminate(); } catch { }
        }
    }

    private static async Task<byte[]> ReadResponseBody(OpenCodeApiStream stream)
    {
        var body = new MemoryStream();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await foreach (var chunk in stream.Body.ReadAllAsync(timeout.Token))
        {
            body.Write(chunk);
        }

        await stream.Completion.WaitAsync(TimeSpan.FromSeconds(10));
        return body.ToArray();
    }

    private static void CopyDirectory(string source, string target)
    {
        Directory.CreateDirectory(target);
        foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories))
        {
            var relative = Path.GetRelativePath(source, file);
            var destination = Path.Combine(target, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
            File.Copy(file, destination, overwrite: true);
        }
    }

    private sealed class ShimFixture : IDisposable
    {
        public ShimFixture()
        {
            Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "opencode-shim-fixture-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Path);
        }

        public string Path { get; }

        public void Dispose()
        {
            try
            {
                Directory.Delete(Path, recursive: true);
            }
            catch (IOException)
            {
            }
            catch (UnauthorizedAccessException)
            {
            }
        }
    }

}

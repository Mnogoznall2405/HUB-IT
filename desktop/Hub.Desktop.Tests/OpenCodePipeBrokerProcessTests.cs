using System.Diagnostics;
using System.Text;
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
}

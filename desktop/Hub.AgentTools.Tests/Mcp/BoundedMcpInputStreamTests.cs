using System.Diagnostics;
using System.Text;
using Hub.AgentTools;
using Xunit;

namespace Hub.AgentTools.Tests.Mcp;

public sealed class BoundedMcpInputStreamTests
{
    [Fact]
    public async Task ReadAsync_RejectsSingleFrameAboveLimitBeforeItIsMaterialized()
    {
        var payload = new byte[BoundedMcpInputStream.MaxFrameBytes + 1];
        Array.Fill(payload, (byte)'x');
        await using var input = new MemoryStream(payload);
        using var bounded = new BoundedMcpInputStream(input);
        var buffer = new byte[16 * 1024];

        var exception = await Assert.ThrowsAsync<IOException>(async () =>
        {
            while (await bounded.ReadAsync(buffer) != 0)
            {
            }
        });

        Assert.Contains("frame", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ReadAsync_AllowsSeparateFramesAtTheLimit()
    {
        var line = new string('x', BoundedMcpInputStream.MaxFrameBytes) + "\n";
        await using var input = new MemoryStream(Encoding.UTF8.GetBytes(line + line));
        using var bounded = new BoundedMcpInputStream(input);
        var buffer = new byte[64 * 1024];
        var total = 0;

        while (true)
        {
            var read = await bounded.ReadAsync(buffer);
            if (read == 0)
            {
                break;
            }

            total += read;
        }

        Assert.Equal(input.Length, total);
    }

    [Fact]
    public async Task ReadAsync_RejectsExcessFrameCount()
    {
        var frame = "{}\n";
        await using var input = new MemoryStream(Encoding.UTF8.GetBytes(string.Concat(Enumerable.Repeat(frame, BoundedMcpInputStream.MaxFramesPerSession + 1))));
        using var bounded = new BoundedMcpInputStream(input);
        var buffer = new byte[4096];

        var exception = await Assert.ThrowsAsync<IOException>(async () =>
        {
            while (await bounded.ReadAsync(buffer) != 0)
            {
            }
        });

        Assert.Contains("frame limit", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task RealStdioServer_RejectsOversizeFrameWithoutWritingItToStdout()
    {
        using var fixture = new TestWorkspace();
        var executable = Path.Combine(AppContext.BaseDirectory, "Hub.AgentTools.exe");
        Assert.True(File.Exists(executable), executable);
        using var process = new Process();
        process.StartInfo = new ProcessStartInfo(executable)
        {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = fixture.RootPath,
        };
        process.StartInfo.ArgumentList.Add("--workspace");
        process.StartInfo.ArgumentList.Add(".");
        Assert.True(process.Start());
        var initializeResponseObserved = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stdoutTask = Task.Run(async () =>
        {
            var builder = new StringBuilder();
            var buffer = new char[4096];
            while (true)
            {
                var read = await process.StandardOutput.ReadAsync(buffer);
                if (read == 0)
                {
                    break;
                }

                builder.Append(buffer, 0, read);
                if (builder.ToString().Contains("serverInfo", StringComparison.Ordinal))
                {
                    initializeResponseObserved.TrySetResult();
                }
            }

            return builder.ToString();
        });
        var stderrTask = process.StandardError.ReadToEndAsync();

        const string initialize = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"clientInfo\":{\"name\":\"boundary-test\",\"version\":\"1.0\"}}}\n";
        const string initialized = "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n";
        var padding = new string('x', BoundedMcpInputStream.MaxFrameBytes);
        var oversizedToolList = "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\",\"params\":{\"padding\":\"" + padding + "\"}}\n";
        await process.StandardInput.WriteAsync(initialize + initialized);
        await initializeResponseObserved.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await process.StandardInput.WriteAsync(oversizedToolList);
        process.StandardInput.Close();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await process.WaitForExitAsync(timeout.Token);
        var stdout = await stdoutTask;
        var stderr = await stderrTask;

        Assert.True(stdout.Contains("serverInfo", StringComparison.Ordinal), $"stdout=<{stdout}> stderr=<{stderr}>");
        Assert.DoesNotContain("read_document", stdout, StringComparison.Ordinal);
        Assert.True(stdout.Length < 64 * 1024, $"stdoutLength={stdout.Length}");
    }
}



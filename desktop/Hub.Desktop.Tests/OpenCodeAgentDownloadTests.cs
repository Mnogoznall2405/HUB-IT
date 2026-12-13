using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed partial class OpenCodeAgentDownloadTests : IDisposable
{
    private const string Kit = "kit-20261212-120000-123abcde";
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("hub-agent-download-");
    private string Cache => Path.Combine(_root.FullName, "cache");
    private string Manifest => Path.Combine(_root.FullName, "artifact-manifest.json");

    private byte[] Package(bool ocr = false, string payload = "test")
    {
        var files = new[] { "bun.exe", "pipe-shim.js", "ocr/models/model.onnx" };
        var content = System.Text.Encoding.UTF8.GetBytes(payload);
        using var bytes = new MemoryStream();
        using (var zip = new ZipArchive(bytes, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var path in files.Where(path => path.StartsWith("ocr/", StringComparison.Ordinal) == ocr))
            {
                using var target = zip.CreateEntry(path).Open();
                target.Write(content);
            }
        }

        File.WriteAllText(Manifest, JsonSerializer.Serialize(new
        {
            kit = new { kitId = Kit },
            runtimeFiles = files.Select(path => new { path, sizeBytes = content.Length, sha256 = Convert.ToHexString(SHA256.HashData(content)) }),
        }));
        var component = ocr ? "OCR" : "Agent";
        File.WriteAllText(Path.Combine(_root.FullName, ocr ? "ocr-package.json" : "agent-package.json"), JsonSerializer.Serialize(new
        {
            schemaVersion = 1, kitId = Kit, fileName = $"HUB-{component}-{Kit}-win-x64.zip",
            sizeBytes = bytes.Length, sha256 = Convert.ToHexString(SHA256.HashData(bytes.ToArray())),
        }));
        return bytes.ToArray();
    }

    [Fact]
    public async Task LongProfileCanInstallAndReuseOcrWithoutLeavingTemporaryFiles()
    {
        var cache = Path.Combine(_root.FullName, new string('u', Math.Max(1, 143 - _root.FullName.Length)));
        var bytes = Package(ocr: true);
        var source = new LocalPackage(() => new ByteArrayContent(bytes));
        using var client = new HttpClient(source);
        var ocr = new OpenCodeAgentDownload(_root.FullName, cache, Kit, client, ocr: true);
        await ocr.InstallAsync((_, _, _) => { }, default);
        Assert.True(ocr.IsInstalled());
        await ocr.InstallAsync((_, _, _) => { }, default);
        Assert.Equal(1, source.Requests);
        Assert.Equal(ocr.RuntimeRoot, Assert.Single(Directory.EnumerateDirectories(cache)));
        Assert.Empty(Directory.EnumerateFiles(cache, "*.zip"));
    }

    [Theory]
    [InlineData(false, "bun.exe")]
    [InlineData(false, "pipe-shim.js")]
    [InlineData(true, "ocr/models/model.onnx")]
    public async Task ExplicitRepairReplacesOnlyTheBrokenComponent(bool repairOcr, string file)
    {
        var agentBytes = Package();
        var ocrBytes = Package(ocr: true);
        var agentSource = new LocalPackage(() => new ByteArrayContent(agentBytes));
        var ocrSource = new LocalPackage(() => new ByteArrayContent(ocrBytes));
        using var agentClient = new HttpClient(agentSource);
        using var ocrClient = new HttpClient(ocrSource);
        var agent = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, agentClient);
        var ocr = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, ocrClient, ocr: true);
        await agent.InstallAsync((_, _, _) => { }, default);
        await ocr.InstallAsync((_, _, _) => { }, default);
        var damaged = repairOcr ? ocr : agent;
        Assert.True(damaged.IsInstalled());
        var path = Path.Combine(damaged.RuntimeRoot, file);
        if (file == "pipe-shim.js") File.WriteAllText(path, "oops");
        else File.Delete(path);
        Assert.False(damaged.IsInstalled());
        await damaged.InstallAsync((_, _, _) => { }, default);
        Assert.True(damaged.IsInstalled());
        Assert.Equal("test", File.ReadAllText(path));
        Assert.Equal(repairOcr ? 1 : 2, agentSource.Requests);
        Assert.Equal(repairOcr ? 2 : 1, ocrSource.Requests);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("{")]
    [InlineData("{}")]
    [InlineData("{\"sizeBytes\":\"unknown\"}")]
    public async Task BrokenOcrDescriptorDoesNotPreventUsingAssistant(string? descriptor)
    {
        var original = Package();
        if (descriptor is not null) File.WriteAllText(Path.Combine(_root.FullName, "ocr-package.json"), descriptor);
        Assert.Null(OpenCodeAgentDownload.TryGetOptionalOcr(_root.FullName, Kit));
        using var client = new HttpClient(new LocalPackage(() => new ByteArrayContent(original)));
        var agent = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, client);
        await agent.InstallAsync((_, _, _) => { }, default);
        Assert.True(agent.IsInstalled());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RepairWaitsForBusyFilesWithoutDownloadingAgain(bool cancel)
    {
        var bytes = Package();
        var source = new LocalPackage(() => new ByteArrayContent(bytes));
        using var client = new HttpClient(source);
        var agent = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, client);
        await agent.InstallAsync((_, _, _) => { }, default);
        var path = Path.Combine(agent.RuntimeRoot, "bun.exe");
        File.WriteAllText(path, "old");
        using var stop = new CancellationTokenSource();
        var extracting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task repair;
        using (File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            repair = agent.InstallAsync((stage, _, _) =>
            {
                if (stage == "extract") extracting.TrySetResult();
            }, stop.Token);
            await extracting.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Task.WhenAny(repair, Task.Delay(250));
            if (cancel)
            {
                stop.Cancel();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => repair);
                Assert.Equal("old", File.ReadAllText(path));
                Assert.Empty(Directory.EnumerateFileSystemEntries(Cache, ".install-*"));
            }
        }
        if (!cancel)
        {
            await repair;
            Assert.True(agent.IsInstalled());
            Assert.Equal("test", File.ReadAllText(path));
        }
        Assert.Equal(2, source.Requests);
    }

    [Fact]
    public async Task UnsuccessfulRepairPreservesTheOldTree()
    {
        var original = Package();
        var response = original;
        using var client = new HttpClient(new LocalPackage(() => new ByteArrayContent(response)));
        var agent = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, client);
        await agent.InstallAsync((_, _, _) => { }, default);
        var path = Path.Combine(agent.RuntimeRoot, "bun.exe");
        File.WriteAllText(path, "old");
        response = original[..^1];
        await Assert.ThrowsAsync<InvalidDataException>(() => agent.InstallAsync((_, _, _) => { }, default));
        Assert.Equal("old", File.ReadAllText(path));
    }

    [Fact]
    public async Task PackageStatusTracksTheBoundSessionAndRechecksForRepairOnNextOpen()
    {
        var bytes = Package();
        using var client = new HttpClient(new LocalPackage(() => new ByteArrayContent(bytes)));
        var agent = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, client);
        Task<OpenCodeBrokerBindResult> NoBind() => throw new InvalidOperationException("Unexpected bind");
        var missing = await OpenCodeInstanceCoordinator.ResolvePackageStatusAsync(agent, null, null, NoBind);
        Assert.False(missing.AgentInstalled);
        Assert.Null(missing.BindResult);
        await agent.InstallAsync((_, _, _) => { }, default);
        var setup = await OpenCodeInstanceCoordinator.ResolvePackageStatusAsync(agent, null, "agent", NoBind);
        Assert.True(setup.AgentInstalled);
        Assert.Null(setup.BindResult);
        var bound = OpenCodeBrokerBindResult.Success("workspace");
        var current = await OpenCodeInstanceCoordinator.ResolvePackageStatusAsync(agent, null, null, () =>
        {
            Assert.True(agent.IsInstalled());
            // The running session owns its verified copy, not this subsequently modified cache.
            File.WriteAllText(Path.Combine(agent.RuntimeRoot, "pipe-shim.js"), "oops");
            return Task.FromResult(bound);
        });
        Assert.Same(bound, current.BindResult);
        Assert.True(current.AgentInstalled);
        Assert.False(current.OcrInstalled);
        var failure = OpenCodeBrokerBindResult.Failure(OpenCodeBrokerHostState.Unavailable, "relay-unavailable", "invalid");
        var next = await OpenCodeInstanceCoordinator.ResolvePackageStatusAsync(agent, null, null, () => Task.FromResult(failure));
        Assert.False(next.AgentInstalled);
        Assert.Same(failure, next.BindResult);
    }

    [Theory]
    [InlineData(false, "pipe-shim.js")]
    [InlineData(true, "ocr/models/model.onnx")]
    public async Task UpdatedComponentRequiresAnExplicitDownloadAndKeepsThePreviousCopy(bool ocr, string file)
    {
        var response = Package(ocr);
        var source = new LocalPackage(() => new ByteArrayContent(response));
        using var client = new HttpClient(source);
        var first = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, client, ocr);
        await first.InstallAsync((_, _, _) => { }, default);
        response = Package(ocr, "update");
        const string nextKit = "kit-20261213-120000-123abcdf";
        var descriptor = Path.Combine(_root.FullName, ocr ? "ocr-package.json" : "agent-package.json");
        foreach (var path in new[] { descriptor, Manifest })
            File.WriteAllText(path, File.ReadAllText(path).Replace(Kit, nextKit, StringComparison.Ordinal));
        var next = new OpenCodeAgentDownload(_root.FullName, Cache, nextKit, client, ocr);
        Assert.False(next.IsInstalled());
        Assert.Equal(1, source.Requests);
        await next.InstallAsync((_, _, _) => { }, default);
        Assert.True(next.IsInstalled());
        Assert.Equal(2, source.Requests);
        Assert.Equal("update", File.ReadAllText(Path.Combine(next.RuntimeRoot, file)));
        Assert.Equal("test", File.ReadAllText(Path.Combine(first.RuntimeRoot, file)));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task UnchangedZipSurvivesShellUpdateWithoutNetwork(bool ocr)
    {
        var bytes = Package(ocr);
        var source = new LocalPackage(() => new ByteArrayContent(bytes));
        using var client = new HttpClient(source);
        var first = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, client, ocr);
        await first.InstallAsync((_, _, _) => { }, default);
        const string nextKit = "kit-20261213-120000-123abcdf";
        var descriptor = Path.Combine(_root.FullName, ocr ? "ocr-package.json" : "agent-package.json");
        foreach (var path in new[] { descriptor, Manifest })
        {
            File.WriteAllText(path, File.ReadAllText(path).Replace(Kit, nextKit, StringComparison.Ordinal));
        }
        var next = new OpenCodeAgentDownload(_root.FullName, Cache, nextKit, client, ocr);
        Assert.True(next.IsInstalled());
        await next.InstallAsync((_, _, _) => { }, default);
        Assert.Equal(1, source.Requests);
    }

    [Fact]
    public async Task ConcurrentOpensShareOneDownloadAndAnOfflineReopenReusesTheValidatedTree()
    {
        var bytes = Package();
        var handler = new LocalPackage(() => new ByteArrayContent(bytes));
        using var client = new HttpClient(handler);
        var agent = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, client);
        var stages = new List<string>();
        var first = agent.InstallAsync((stage, _, _) => stages.Add(stage), CancellationToken.None);
        var second = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, client);
        await Task.WhenAll(first, second.InstallAsync((_, _, _) => { }, CancellationToken.None));
        await agent.InstallAsync((_, _, _) => { }, CancellationToken.None);
        Assert.Equal(1, handler.Requests);
        Assert.Equal($"https://hubit.zsgp.ru/desktop-updates/agents/HUB-Agent-{Kit}-win-x64.zip", handler.Uri);
        Assert.Contains("download", stages);
        Assert.Equal("extract", stages.Last());
        var set = OpenCodeRuntimeArtifactValidator.Validate(agent.RuntimeRoot, Manifest, separateOcr: true);
        Assert.Equal(Kit, set.KitId);
        Assert.Single(set.OcrTreePins!);
        File.WriteAllText(set.PipeShimJs, "oops");
        Assert.Throws<InvalidOperationException>(() => OpenCodeRuntimeArtifactValidator.Validate(agent.RuntimeRoot, Manifest, separateOcr: true));
    }

    [Theory]
    [InlineData("short")]
    [InlineData("corrupt")]
    [InlineData("redirect")]
    [InlineData("cancel")]
    public async Task FailedDownloadNeverPublishesPartialFilesAndCanRetry(string mode)
    {
        var original = Package();
        var input = mode == "short" ? original[..^1] : original.ToArray();
        if (mode == "corrupt") input[^1] ^= 1;
        var handler = new LocalPackage(() => new ByteArrayContent(input),
            mode == "redirect" ? HttpStatusCode.Redirect : HttpStatusCode.OK);
        using var client = new HttpClient(handler);
        var agent = new OpenCodeAgentDownload(_root.FullName, Cache, Kit, client);
        using var abort = new CancellationTokenSource();
        var error = await Record.ExceptionAsync(() => agent.InstallAsync((stage, _, _) =>
        {
            if (mode == "cancel" && stage == "download") abort.Cancel();
        }, abort.Token));
        if (mode == "cancel") Assert.IsAssignableFrom<OperationCanceledException>(error);
        else Assert.IsType<InvalidDataException>(error);
        Assert.False(Directory.Exists(agent.RuntimeRoot));
        Assert.Empty(Directory.EnumerateFiles(Cache, "*.zip"));
        using var retry = new HttpClient(new LocalPackage(() => new ByteArrayContent(original)));
        await new OpenCodeAgentDownload(_root.FullName, Cache, Kit, retry)
            .InstallAsync((_, _, _) => { }, CancellationToken.None);
        Assert.True(File.Exists(Path.Combine(agent.RuntimeRoot, "bun.exe")));
    }

    [Fact]
    public void IncompatibleShellFailsBeforeAnyHttpRequest()
    {
        Package();
        var handler = new LocalPackage(() => throw new InvalidOperationException());
        using var client = new HttpClient(handler);
        Assert.Throws<OpenCodeKitCompatibilityException>(() =>
            new OpenCodeAgentDownload(_root.FullName, Cache, "kit-20261212-120001-123abcde", client));
        Assert.Equal(0, handler.Requests);
    }

    private sealed class SplitReleaseFactAttribute : FactAttribute
    {
        public SplitReleaseFactAttribute()
        {
            if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("HUB_TEST_SPLIT_RELEASE")))
                Skip = "Set HUB_TEST_SPLIT_RELEASE to the win-x64 build containing publish and package.";
        }
    }

    private sealed class LoopbackRoute(string fileName, IPEndPoint endpoint) : DelegatingHandler(
        new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false, UseCookies = false })
    {
        private int _requests;
        public int Requests => Volatile.Read(ref _requests);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Assert.Equal(HttpMethod.Get, request.Method);
            Assert.Equal($"https://hubit.zsgp.ru/desktop-updates/agents/{fileName}", request.RequestUri?.AbsoluteUri);
            Assert.Null(request.Headers.Authorization);
            Assert.True(Interlocked.Increment(ref _requests) <= 2, "Unexpected package retry");
            request.RequestUri = new Uri($"http://{endpoint}/desktop-updates/agents/{fileName}");
            return base.SendAsync(request, cancellationToken);
        }
    }

    private static async Task ServePackageAsync(TcpListener listener, string path, bool interrupt, CancellationToken token)
    {
        using var connection = await listener.AcceptTcpClientAsync(token);
        using var stream = connection.GetStream();
        using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
        Assert.Equal($"GET /desktop-updates/agents/{Path.GetFileName(path)} HTTP/1.1", await reader.ReadLineAsync(token));
        while (await reader.ReadLineAsync(token) is { Length: > 0 }) { }
        await using var file = File.OpenRead(path);
        var headers = $"HTTP/1.1 200 OK\r\nContent-Length: {file.Length}\r\nContent-Type: application/zip\r\nConnection: close\r\n\r\n";
        await stream.WriteAsync(Encoding.ASCII.GetBytes(headers), token);
        if (interrupt)
        {
            var prefix = new byte[64 * 1024];
            Assert.True(file.Length > prefix.Length);
            await file.ReadExactlyAsync(prefix, token);
            await stream.WriteAsync(prefix, token);
            return;
        }
        await file.CopyToAsync(stream, token);
    }

    private async Task<string> InstallReleaseComponentAsync(string output, string kit, bool ocr)
    {
        var component = ocr ? "OCR" : "Agent";
        var name = $"HUB-{component}-{kit}-win-x64.zip";
        var path = Path.Combine(output, "package", name);
        var root = Path.Combine(output, "publish", "opencode");
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var route = new LoopbackRoute(name, (IPEndPoint)listener.LocalEndpoint);
        using var client = new HttpClient(route);
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
        var token = timeout.Token;
        var download = new OpenCodeAgentDownload(root, Cache, kit, client, ocr);
        Assert.False(download.IsInstalled());
        Assert.Equal(0, route.Requests);

        // Advertise the real Content-Length, then close the connection mid-body.
        var stages = new List<string>();
        await Task.WhenAll(ServePackageAsync(listener, path, interrupt: true, token),
            Assert.ThrowsAnyAsync<IOException>(() => download.InstallAsync((stage, _, _) => stages.Add(stage), token)));
        Assert.Contains("download", stages);
        Assert.DoesNotContain("extract", stages);
        Assert.Equal(1, route.Requests);
        Assert.False(Directory.Exists(download.RuntimeRoot));
        Assert.Empty(Directory.EnumerateDirectories(Cache, ".install-*"));
        Assert.Empty(Directory.EnumerateDirectories(Cache, Path.GetFileName(download.RuntimeRoot) + ".*"));
        Assert.Empty(Directory.EnumerateFiles(Cache, "*.zip"));

        long downloaded = 0;
        await Task.WhenAll(ServePackageAsync(listener, path, interrupt: false, token),
            download.InstallAsync((stage, received, _) =>
            {
                if (stage == "download") downloaded = received;
            }, token));
        Assert.Equal(new FileInfo(path).Length, downloaded);
        Assert.True(download.IsInstalled());
        listener.Stop();
        var reopened = new OpenCodeAgentDownload(root, Cache, kit, client, ocr);
        await reopened.InstallAsync((_, _, _) => { }, token);
        Assert.Equal(2, route.Requests);
        Assert.True(reopened.IsInstalled());
        return reopened.RuntimeRoot;
    }

    [SplitReleaseFact]
    public async Task ReleasePackagesStartAssistantWithoutOcrThenReadScannedPdfFromSeparateDownload()
    {
        var output = Environment.GetEnvironmentVariable("HUB_TEST_SPLIT_RELEASE");
        Assert.False(string.IsNullOrWhiteSpace(output));

        var root = Path.Combine(output, "publish", "opencode");
        var manifest = Path.Combine(root, "artifact-manifest.json");
        var kit = OpenCodeRuntimeArtifactValidator.ReadKitId(manifest)!;
        Assert.False(Directory.Exists(Path.Combine(root, "runtime")));
        var agentRoot = await InstallReleaseComponentAsync(output, kit, ocr: false);
        // Resolve the OCR location before its explicit install, without acquiring either ZIP.
        using var offline = new HttpClient(new LocalPackage(() => throw new InvalidOperationException("Unexpected network")));
        var ocr = new OpenCodeAgentDownload(root, Cache, kit, offline, ocr: true);
        var provider = new SplitRuntime(agentRoot, manifest, Path.Combine(ocr.RuntimeRoot, "ocr"));
        var artifacts = provider.ResolveAndValidate();
        Assert.NotNull(artifacts.SeparateOcrRoot);
        Assert.False(Directory.Exists(artifacts.SeparateOcrRoot));
        var desktop = new DirectoryInfo(output).Parent!.Parent!.Parent!.Parent!.Parent!;
        var fixtures = Path.Combine(desktop.FullName, "opencode-shim", "acceptance", "fixtures");
        var gateway = new TemplateGateway();
        using var server = new OpenCodePipeBrokerProcessTests.MockOpenAiServer { Responder = gateway.Respond };
        var options = new OpenCodeBrokerRuntimeOptions
        {
            PersistentDataRoot = Path.Combine(_root.FullName, "sessions"),
            DocumentReceiptRoot = Path.Combine(_root.FullName, "receipts"),
            ResolveDocuments = () => Path.Combine(_root.FullName, "Documents"),
            AllowAutomaticDocumentExport = _ => false,
            AssistantRuntime = OpenCodeAssistantRuntimeFactory.Create(new Uri($"http://127.0.0.1:{server.Port}"),
                new OpenCodeAssistantGrantEvidence("hubag1.claims.signature", "2099-01-01T00:00:00Z", "auto", ["auto"])),
        };
        await using (var host = new OpenCodeBrokerHost(provider, new DefaultOpenCodeBrokerSessionFactory(options),
            new StructuredOpenCodeUserBindingIssuer(), Environment.UserName))
        {
            await VerifyTemplateHandoffAsync(host, gateway, fixtures, options.ResolveDocuments());
        }

        Assert.False(ocr.IsInstalled());
        Assert.Equal(ocr.RuntimeRoot, await InstallReleaseComponentAsync(output, kit, ocr: true));
        Assert.True(new OpenCodeAgentDownload(root, Cache, kit, offline).IsInstalled());
        Assert.False(File.Exists(Path.Combine(ocr.RuntimeRoot, "bun.exe")));
        using var executor = LazyBrokeredOcrExecutor.TryCreate(
            artifacts.SeparateOcrRoot, artifacts.OcrModelManifestSha256, artifacts.OcrTreePins);
        Assert.NotNull(executor);
        var input = await File.ReadAllBytesAsync(Path.Combine(fixtures, "fixture-scanned.pdf"));
        var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
        var result = await executor.ExecuteAsync(new BrokeredOcrRequest(hash, "fast", [1], input.Length, 120_000),
            input, CancellationToken.None);
        // A skipped or failed page also has a page number. Verify the identifier printed on the scan.
        using var page = JsonDocument.Parse(result.OutputBytes);
        Assert.Equal(1, page.RootElement.GetProperty("page").GetInt32());
        Assert.False(page.RootElement.GetProperty("partial").GetBoolean());
        Assert.Contains("9021", page.RootElement.GetProperty("text").GetString(), StringComparison.Ordinal);
    }

    private sealed class LocalPackage(Func<HttpContent> content, HttpStatusCode status = HttpStatusCode.OK) : HttpMessageHandler
    {
        public int Requests { get; private set; }
        public string? Uri { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests++;
            Uri = request.RequestUri?.AbsoluteUri;
            Assert.Null(request.Headers.Authorization);
            await Task.Delay(20, cancellationToken);
            return new HttpResponseMessage(status) { Content = content() };
        }
    }

    public void Dispose() => _root.Delete(recursive: true);
}

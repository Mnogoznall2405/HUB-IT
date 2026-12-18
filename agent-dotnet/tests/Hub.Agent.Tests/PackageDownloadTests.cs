using System.Net;
using System.Net.Http.Headers;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Scan;
using Hub.Agent.Core.Support;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class PackageDownloadTests : IDisposable
{
    private const string ScanKey = "scan-download-key-000000000000000000000000";
    private readonly string _root;
    private readonly AgentLog _log;

    public PackageDownloadTests()
    {
        _root = Path.Combine(Path.GetTempPath(), "hub-agent-download-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
        _log = AgentLog.Create(Path.Combine(_root, "test.log"), mirrorToConsole: false);
    }

    [Fact]
    public async Task SameOriginResumeUsesRangeAndCurrentScanKey()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var target = Path.Combine(_root, "package.bin");
        File.WriteAllBytes(target, new byte[] { 1, 2, 3, 4, 5 });
        var handler = new DownloadHandler(request =>
        {
            Assert.Equal("https://server.test/api/v1/scan/install-package?package=test", request.RequestUri?.ToString());
            Assert.Equal(ScanKey, request.Headers.GetValues("X-API-Key").Single());
            Assert.Equal("bytes=5-", request.Headers.Range?.ToString());
            var response = new HttpResponseMessage(HttpStatusCode.PartialContent)
            {
                Content = new ByteArrayContent(new byte[] { 6, 7, 8, 9, 10 }),
            };
            response.Content.Headers.ContentRange = new ContentRangeHeaderValue(5, 9, 10);
            return response;
        });
        using var service = CreateService(paths, handler);

        await service.DownloadPackageAsync("install-package?package=test", target, CancellationToken.None);

        Assert.Equal(new byte[] { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 }, File.ReadAllBytes(target));
        Assert.Single(handler.Requests);
    }

    [Fact]
    public async Task InterruptedDownloadPreservesPartialAndResumesFromByteCount()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var target = Path.Combine(_root, "resumed.bin");
        var attempts = 0;
        var handler = new DownloadHandler(request =>
        {
            attempts++;
            if (attempts == 1)
            {
                Assert.False(request.Headers.Contains("Range"));
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StreamContent(new ThrowAfterEndStream(new byte[] { 1, 2, 3, 4, 5 })),
                };
            }

            Assert.Equal("bytes=5-", request.Headers.Range?.ToString());
            var response = new HttpResponseMessage(HttpStatusCode.PartialContent)
            {
                Content = new ByteArrayContent(new byte[] { 6, 7, 8, 9, 10 }),
            };
            response.Content.Headers.ContentRange = new ContentRangeHeaderValue(5, 9, 10);
            return response;
        });
        using var service = CreateService(paths, handler);

        await service.DownloadPackageAsync("agent-package", target, CancellationToken.None);

        Assert.Equal(new byte[] { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 }, File.ReadAllBytes(target));
        Assert.Equal(2, attempts);
    }

    [Fact]
    public async Task RelativePackageUrlCannotEscapeScanApiBase()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var handler = new DownloadHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new ByteArrayContent(new byte[] { 1 }),
        });
        using var service = CreateService(paths, handler);

        await Assert.ThrowsAsync<ArgumentException>(() => service.DownloadPackageAsync("../outside-package", Path.Combine(_root, "x.bin"), CancellationToken.None));

        Assert.Empty(handler.Requests);
    }

    [Fact]
    public async Task CrossOriginRedirectDropsScanCredential()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var target = Path.Combine(_root, "package.bin");
        var payload = new byte[] { 42, 43 };
        var handler = new DownloadHandler(request =>
        {
            if (request.RequestUri?.Host == "server.test")
            {
                Assert.Equal(ScanKey, request.Headers.GetValues("X-API-Key").Single());
                var redirect = new HttpResponseMessage(HttpStatusCode.Redirect);
                redirect.Headers.Location = new Uri("https://cdn.example.test/package.bin");
                return redirect;
            }

            Assert.Equal("cdn.example.test", request.RequestUri?.Host);
            Assert.False(request.Headers.Contains("X-API-Key"));
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(payload),
            };
        });
        using var service = CreateService(paths, handler);

        await service.DownloadPackageAsync("agent-package", target, CancellationToken.None);

        Assert.Equal(payload, File.ReadAllBytes(target));
        Assert.Equal(2, handler.Requests.Count);
    }

    [Fact]
    public async Task RequestedRangeNotSatisfiableKeepsCompletePartialForHashValidation()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var target = Path.Combine(_root, "complete.bin");
        var payload = new byte[] { 10, 11, 12, 13 };
        File.WriteAllBytes(target, payload);
        var handler = new DownloadHandler(request =>
        {
            Assert.Equal("bytes=4-", request.Headers.Range?.ToString());
            return new HttpResponseMessage(HttpStatusCode.RequestedRangeNotSatisfiable);
        });
        using var service = CreateService(paths, handler);

        await service.DownloadPackageAsync("agent-package", target, CancellationToken.None);

        Assert.Equal(payload, File.ReadAllBytes(target));
        Assert.Single(handler.Requests);
    }

    [Fact]
    public async Task InvalidContentRangeDoesNotAppendAndPreservesPartial()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var target = Path.Combine(_root, "package.bin");
        var original = new byte[] { 1, 2, 3 };
        File.WriteAllBytes(target, original);
        var handler = new DownloadHandler(_ =>
        {
            var response = new HttpResponseMessage(HttpStatusCode.PartialContent)
            {
                Content = new ByteArrayContent(new byte[] { 4, 5 }),
            };
            response.Content.Headers.ContentRange = new ContentRangeHeaderValue(0, 1, 5);
            return response;
        });
        using var service = CreateService(paths, handler);

        await Assert.ThrowsAnyAsync<InvalidOperationException>(() => service.DownloadPackageAsync("agent-package", target, CancellationToken.None));

        Assert.Equal(original, File.ReadAllBytes(target));
    }

    [Fact]
    public async Task FullResponseAfterPartialTruncatesAndResumeCapIsEnforcedBeforeNetwork()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var target = Path.Combine(_root, "package.bin");
        File.WriteAllBytes(target, new byte[] { 9, 9, 9 });
        var handler = new DownloadHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new ByteArrayContent(new byte[] { 7 }),
        });
        using var service = CreateService(paths, handler);

        await service.DownloadPackageAsync("agent-package", target, CancellationToken.None);
        Assert.Equal(new byte[] { 7 }, File.ReadAllBytes(target));

        var capped = Path.Combine(_root, "capped.bin");
        using (var stream = new FileStream(capped, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            stream.SetLength(513L * 1024L * 1024L);
        }

        var beforeRequests = handler.Requests.Count;
        await Assert.ThrowsAnyAsync<InvalidOperationException>(() => service.DownloadPackageAsync("agent-package", capped, CancellationToken.None));
        Assert.Equal(beforeRequests, handler.Requests.Count);
    }

    private ScanAgentService CreateService(AgentPaths paths, HttpMessageHandler handler)
    {
        var env = Path.Combine(paths.AgentRoot, ".env");
        Directory.CreateDirectory(paths.AgentRoot);
        File.WriteAllText(env, string.Empty);
        return new ScanAgentService(paths, _log, null, handler,
            "https://server.test/api/v1/scan", ScanKey, env, null);
    }

    private sealed class ThrowAfterEndStream : MemoryStream
    {
        private bool _thrown;

        public ThrowAfterEndStream(byte[] bytes)
            : base(bytes)
        {
        }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            var read = await base.ReadAsync(buffer, cancellationToken);
            if (read == 0 && !_thrown)
            {
                _thrown = true;
                throw new IOException("simulated interruption");
            }

            return read;
        }
    }

    private sealed class DownloadHandler : HttpMessageHandler
    {
        private readonly Func<HttpRequestMessage, HttpResponseMessage> _respond;

        public DownloadHandler(Func<HttpRequestMessage, HttpResponseMessage> respond)
        {
            _respond = respond;
        }

        public List<Uri?> Requests { get; } = new();

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Add(request.RequestUri);
            return Task.FromResult(_respond(request));
        }
    }

    public void Dispose()
    {
        _log.Dispose();
        try
        {
            Directory.Delete(_root, recursive: true);
        }
        catch (IOException)
        {
        }
    }
}

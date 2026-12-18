using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Scan;
using Hub.Agent.Core.Support;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class InstallPackageTests : IDisposable
{
    private readonly string _root;
    private readonly AgentLog _log;

    public InstallPackageTests()
    {
        _root = Path.Combine(Path.GetTempPath(), "hub-agent-install-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
        _log = AgentLog.Create(Path.Combine(_root, "test.log"), mirrorToConsole: false);
    }

    [Fact]
    public async Task AlreadyInstalledVersionReturnsBeforeDownloadOrLaunch()
    {
        var bytes = Encoding.UTF8.GetBytes("synthetic package");
        var handler = new DownloadHandler(bytes);
        using var service = CreateService(UnsecuredPaths("already"), handler);
        var launches = 0;

        var result = await service.RunInstallPackageAsync(
            Payload(bytes, version: "2.10"),
            CancellationToken.None,
            _ => "2.10.1",
            (_, _, _) =>
            {
                launches++;
                return 0;
            });

        Assert.Equal("already_installed", result["phase"]!.GetValue<string>());
        Assert.Equal("2.10.1", result["installed_version"]!.GetValue<string>());
        Assert.True(result["verified"]!.GetValue<bool>());
        Assert.Equal(0, handler.GetRequests);
        Assert.Equal(0, launches);
    }

    [Fact]
    public async Task SuccessfulMsiUsesFixedArgumentsAndVerifiesObservedVersion()
    {
        var bytes = Encoding.UTF8.GetBytes("synthetic msi");
        var paths = SecuredPaths("msi-success");
        var handler = new DownloadHandler(bytes);
        using var service = CreateService(paths, handler);
        string? launched = null;
        string[]? arguments = null;
        var reads = new Queue<string>(new[] { "2.9", "2.10" });
        var payload = Payload(bytes, version: "2.10");
        payload["args"] = new JsonArray("/quiet", "INSTALLLEVEL=3");

        var result = await service.RunInstallPackageAsync(
            payload,
            CancellationToken.None,
            _ => reads.Dequeue(),
            (file, args, _) =>
            {
                launched = file;
                arguments = args.ToArray();
                return 3010;
            });

        Assert.Equal("installed", result["phase"]!.GetValue<string>());
        Assert.Equal("2.9", result["previous_version"]!.GetValue<string>());
        Assert.Equal("2.10", result["installed_version"]!.GetValue<string>());
        Assert.True(result["verified"]!.GetValue<bool>());
        Assert.Equal(3010, result["exit_code"]!.GetValue<int>());
        Assert.True(result["reboot_required"]!.GetValue<bool>());
        Assert.Equal(Path.Combine(Environment.SystemDirectory, "msiexec.exe"), launched);
        var captured = Assert.IsType<string[]>(arguments);
        Assert.Equal(6, captured.Length);
        Assert.Equal("/i", captured[0]);
        Assert.EndsWith("package.msi", captured[1], StringComparison.OrdinalIgnoreCase);
        Assert.Equal("/qn", captured[2]);
        Assert.Equal("/norestart", captured[3]);
        Assert.Equal("/l*v", captured[4]);
        Assert.EndsWith(".log", captured[5], StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("/quiet", captured);
        Assert.DoesNotContain("INSTALLLEVEL=3", captured);
        Assert.Equal(1, handler.GetRequests);
    }

    [Fact]
    public async Task SuccessfulExitWithoutExpectedRegistryVersionIsNotVerified()
    {
        var bytes = Encoding.UTF8.GetBytes("synthetic unchanged");
        var handler = new DownloadHandler(bytes);
        using var service = CreateService(SecuredPaths("unchanged"), handler);
        var reads = new Queue<string>(new[] { "2.9", "2.9" });

        var result = await service.RunInstallPackageAsync(
            Payload(bytes, version: "2.10"),
            CancellationToken.None,
            _ => reads.Dequeue(),
            (_, _, _) => 0);

        Assert.Equal("installed", result["phase"]!.GetValue<string>());
        Assert.Equal("2.9", result["installed_version"]!.GetValue<string>());
        Assert.False(result["verified"]!.GetValue<bool>());
    }

    [Fact]
    public async Task InstallerFailureReportsActualVersionsAndExitCode()
    {
        var bytes = Encoding.UTF8.GetBytes("synthetic failure");
        var handler = new DownloadHandler(bytes);
        using var service = CreateService(SecuredPaths("failure"), handler);
        var reads = new Queue<string>(new[] { "2.9", "2.9" });

        var result = await service.RunInstallPackageAsync(
            Payload(bytes, version: "2.10"),
            CancellationToken.None,
            _ => reads.Dequeue(),
            (_, _, _) => 1603);

        Assert.Equal("failed", result["phase"]!.GetValue<string>());
        Assert.Equal(1603, result["exit_code"]!.GetValue<int>());
        Assert.Equal("2.9", result["previous_version"]!.GetValue<string>());
        Assert.Equal("2.9", result["installed_version"]!.GetValue<string>());
        Assert.False(result["verified"]!.GetValue<bool>());
        Assert.False(result["reboot_required"]!.GetValue<bool>());
    }

    [Fact]
    public async Task ExePassesOnlyNonemptyStringArguments()
    {
        var bytes = Encoding.UTF8.GetBytes("synthetic exe");
        var handler = new DownloadHandler(bytes);
        using var service = CreateService(SecuredPaths("exe-args"), handler);
        string? launched = null;
        string[]? arguments = null;
        var payload = Payload(bytes, kind: "exe", version: "1.2");
        payload["args"] = new JsonArray("/quiet", "", 42, null, "/norestart");

        await service.RunInstallPackageAsync(
            payload,
            CancellationToken.None,
            _ => string.Empty,
            (file, args, _) =>
            {
                launched = file;
                arguments = args.ToArray();
                return 0;
            });

        Assert.EndsWith("package.exe", launched, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(new[] { "/quiet", "/norestart" }, arguments);
    }

    [Theory]
    [InlineData("2.10", "2.9", 1)]
    [InlineData("2.9", "2.10", -1)]
    [InlineData("2.10", "2.10", 0)]
    [InlineData("2.9.1", "2.9", 1)]
    [InlineData("202602120001", "202602120002", -1)]
    [InlineData("0002.010", "2.10", 0)]
    [InlineData("2.10-rc2", "2.10-rc1", 1)]
    public void VersionCompareUsesNumericSegments(string left, string right, int expected)
    {
        Assert.Equal(expected, Math.Sign(InstalledProgramVersion.Compare(left, right)));
    }

    private ScanAgentService CreateService(AgentPaths paths, DownloadHandler handler)
    {
        var env = Path.Combine(paths.AgentRoot, ".env");
        Directory.CreateDirectory(paths.AgentRoot);
        File.WriteAllText(env, string.Empty);
        return new ScanAgentService(paths, _log, null, handler,
            "http://scan.test/api/v1/scan", "scan-test-key-000000000000000000000000", env, null);
    }

    private AgentPaths UnsecuredPaths(string name)
        => new AgentPaths(Path.Combine(_root, "data", name)).EnsureWritable();

    private AgentPaths SecuredPaths(string name)
    {
        var paths = UnsecuredPaths(name);
        var staging = Path.Combine(paths.ProgramDataRoot, "AgentInstall");
        Directory.CreateDirectory(staging);
        SecureDirectories(paths.ProgramDataRoot, staging);
        return paths;
    }

    private static JsonObject Payload(byte[] bytes, string kind = "msi", string version = "2.10") => new()
    {
        ["package_id"] = "test-package",
        ["url"] = "install-package?id=test-package",
        ["sha256"] = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant(),
        ["kind"] = kind,
        ["version"] = version,
        ["display_name"] = "Synthetic Test Package",
        ["filename"] = "package." + kind,
    };

    private static void SecureDirectories(params string[] directories)
    {
        var trustedSids = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "S-1-5-18",
            "S-1-5-32-544",
        };
        using (var identity = System.Security.Principal.WindowsIdentity.GetCurrent())
        {
            if (!string.IsNullOrEmpty(identity.User?.Value))
            {
                trustedSids.Add(identity.User.Value);
            }
        }

        foreach (var directory in directories)
        {
            var security = new System.Security.AccessControl.DirectorySecurity();
            security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            foreach (var sid in trustedSids)
            {
                security.AddAccessRule(new System.Security.AccessControl.FileSystemAccessRule(
                    new System.Security.Principal.SecurityIdentifier(sid),
                    System.Security.AccessControl.FileSystemRights.FullControl,
                    System.Security.AccessControl.InheritanceFlags.ContainerInherit
                    | System.Security.AccessControl.InheritanceFlags.ObjectInherit,
                    System.Security.AccessControl.PropagationFlags.None,
                    System.Security.AccessControl.AccessControlType.Allow));
            }

            new DirectoryInfo(directory).SetAccessControl(security);
        }
    }

    private sealed class DownloadHandler : HttpMessageHandler
    {
        private readonly byte[] _bytes;

        public DownloadHandler(byte[] bytes)
        {
            _bytes = bytes;
        }

        public int GetRequests { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.Method == HttpMethod.Get && request.RequestUri?.AbsolutePath.Contains("/install-package", StringComparison.Ordinal) == true)
            {
                GetRequests++;
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(_bytes),
                });
            }

            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        }
    }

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
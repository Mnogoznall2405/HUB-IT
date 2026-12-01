using Hub.Assistant.Preflight.Checks;
using Hub.Assistant.Preflight.Core;
using Xunit;

namespace Hub.Assistant.Preflight.Tests;

public sealed class JobPipeCanaryOptInTests
{
    [Fact]
    public async Task AppContainerJobPipeSelfReexecCanaryPassesOnThisMachineWhenOptedIn()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_PREFLIGHT_CANARY"), "1", StringComparison.Ordinal))
        {
            return; // Opt-in integration probe, mirroring the repository's HUB_RUN_OPENCODE_SHIM_TESTS pattern.
        }

        var executable = LocatePreflightExecutable();
        var check = new JobPipeCanaryCheck();
        var outcome = await check.RunAsync(TestContext.Create(executable), CancellationToken.None);

        Assert.Equal(CheckStatus.Pass, outcome.Status);
        Assert.NotNull(outcome.Evidence);
        var evidence = outcome.Evidence!;
        Assert.True(Assert.IsType<bool>(evidence["echoMatched"]));
        Assert.Equal(42, Assert.IsType<int>(evidence["exitCode"]));
        Assert.True(Assert.IsType<bool>(evidence["tokenVerifiedBeforeResume"]));
        Assert.True(Assert.IsType<bool>(evidence["jobMembershipVerifiedBeforeResume"]));
        Assert.True(Assert.IsType<bool>(evidence["appContainerNoResidue"]));
        Assert.False(Assert.IsType<bool>(evidence["forcedTermination"]));
    }

    private static string LocatePreflightExecutable()
    {
        var overridePath = Environment.GetEnvironmentVariable("HUBIT_PREFLIGHT_EXE");
        if (!string.IsNullOrWhiteSpace(overridePath))
        {
            Assert.True(File.Exists(overridePath), $"HUBIT_PREFLIGHT_EXE does not exist: {overridePath}");
            return Path.GetFullPath(overridePath);
        }

        var baseDirectory = AppContext.BaseDirectory;
        var configuration = baseDirectory.Contains($"{Path.DirectorySeparatorChar}Release{Path.DirectorySeparatorChar}", StringComparison.OrdinalIgnoreCase)
            ? "Release"
            : "Debug";
        var testProjectRoot = Path.GetFullPath(Path.Combine(baseDirectory, "..", "..", "..", ".."));
        var preflightProjectRoot = Path.GetFullPath(Path.Combine(testProjectRoot, "..", "Hub.Assistant.Preflight"));
        var candidate = Path.Combine(
            preflightProjectRoot,
            "bin",
            configuration,
            "net8.0-windows10.0.17763.0",
            "win-x64",
            "HUBIT.Assistant.Preflight.exe");
        Assert.True(File.Exists(candidate), $"Preflight apphost was not built at {candidate}. Build desktop/Hub.Assistant.Preflight first or set HUBIT_PREFLIGHT_EXE.");
        return candidate;
    }
}

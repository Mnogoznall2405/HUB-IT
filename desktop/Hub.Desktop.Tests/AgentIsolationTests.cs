using System.Diagnostics;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using Microsoft.Win32.SafeHandles;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class AgentIsolationTests
{
    [Fact]
    public void LauncherStartsSuspendedAssignsJobAndReturnsControlledProcessExit()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var marker = WorkspaceFile(container, "normal.txt");
        using var process = StartHost(
            container,
            fixture,
            ["write-file", marker, "ok"],
            Limits());

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The controlled process did not exit.");
        Assert.Equal(42, process.ExitCode);
        Assert.Equal("ok", File.ReadAllText(marker));
    }

    [Fact]
    public void SameAppContainerChildLaunchIsTokenVerifiedAndJobControlled()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var marker = WorkspaceFile(container, "same-container-child.txt");
        using var process = StartHost(
            container,
            fixture,
            ["same-container-launch", container.WorkspacePath, marker],
            Limits(activeProcessLimit: 4), appContainerMode: AppContainerIsolationMode.Standard);

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(15)), "The same-container launcher probe did not finish.");
        var exceptionFile = WorkspaceFile(container, "same-container-exception.txt");
        var diagnostic = File.Exists(marker + ".error") ? File.ReadAllText(marker + ".error")
            : File.Exists(exceptionFile) ? File.ReadAllText(exceptionFile)
            : "exit=" + process.ExitCode;
        Assert.True(File.Exists(marker), "The same-container child did not complete: " + diagnostic);
        Assert.Equal(0, process.ExitCode);
        Assert.Equal("same-container-child", File.ReadAllText(marker));
    }


    [Fact]
    public void ActiveProcessLimitOnePreventsChildProcessExecution()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create(AppContainerCapabilities.RegistryRead);
        var controlMarker = WorkspaceFile(container, "child-control.txt");
        using (var control = StartHost(
            container,
            fixture,
            ["spawn-child-write", controlMarker],
            Limits(activeProcessLimit: 16)))
        {
            Assert.True(control.WaitForExit(TimeSpan.FromSeconds(10)), "The positive-control parent did not finish.");
            var controlError = File.Exists(controlMarker + ".parent-error") ? File.ReadAllText(controlMarker + ".parent-error") : "no parent diagnostic";
            Assert.True(File.Exists(controlMarker), "Positive control failed: the child could not execute even without the restrictive limit. " + controlError);
        }

        var marker = WorkspaceFile(container, "child.txt");
        using var process = StartHost(
            container,
            fixture,
            ["spawn-child-write", marker],
            Limits(activeProcessLimit: 1));

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The limited parent process did not finish.");
        Assert.False(File.Exists(marker), "A child process executed despite the active-process limit.");
    }

    [Fact]
    public void ProcessMemoryLimitStopsAllocationBeforeMarkerWrite()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var controlMarker = WorkspaceFile(container, "allocation-control.txt");
        using (var control = StartHost(
            container,
            fixture,
            ["allocate-megabytes", "256", controlMarker],
            Limits()))
        {
            Assert.True(control.WaitForExit(TimeSpan.FromSeconds(10)), "The positive-control allocation did not finish.");
            Assert.True(File.Exists(controlMarker), "Positive control failed: the full-size allocation could not complete without the restrictive limit.");
        }

        var marker = WorkspaceFile(container, "allocation.txt");
        using var process = StartHost(
            container,
            fixture,
            ["allocate-megabytes", "256", marker],
            Limits(processMemoryMegabytes: 96, jobMemoryMegabytes: 128));

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The allocation process did not finish.");
        Assert.False(File.Exists(marker), "The process survived a memory allocation above the job limit.");
    }

    [Fact]
    public void UserTimeLimitStopsCpuBusyProcessBeforeMarkerWrite()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var controlMarker = WorkspaceFile(container, "busy-control.txt");
        using (var control = StartHost(
            container,
            fixture,
            ["busy-write", "100", controlMarker],
            Limits()))
        {
            Assert.True(control.WaitForExit(TimeSpan.FromSeconds(10)), "The positive-control CPU probe did not finish.");
            Assert.True(File.Exists(controlMarker), "Positive control failed: a short CPU probe could not complete without the restrictive limit.");
        }

        var marker = WorkspaceFile(container, "busy.txt");
        using var process = StartHost(
            container,
            fixture,
            ["busy-write", "30000", marker],
            Limits(perProcessUserTime: TimeSpan.FromSeconds(1), perJobUserTime: TimeSpan.FromSeconds(2)));

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(20)), "The CPU-busy process was not stopped by the user-time limit.");
        Assert.False(File.Exists(marker), "The CPU-busy process survived past the user-time limit.");
    }

    [Fact]
    public void ClosingJobKillsChildProcessTree()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create(AppContainerCapabilities.RegistryRead);
        var pidFile = WorkspaceFile(container, "child.pid");
        int childPid;
        using (var process = StartHost(
            container,
            fixture,
            ["spawn-sleeping-child", pidFile],
            Limits(activeProcessLimit: 4)))
        {
            Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The parent process did not start the child and exit.");
            childPid = int.Parse(File.ReadAllText(pidFile));
            Assert.True(ProcessExists(childPid), "The child process should still be running while the job handle is open.");
        }

        var deadline = Environment.TickCount64 + 5000;
        while (Environment.TickCount64 < deadline && ProcessExists(childPid))
        {
            Thread.Sleep(50);
        }

        Assert.False(ProcessExists(childPid), "Closing the job did not kill the child process tree.");
    }


    [Fact]
    public void WorkspaceWriteSucceedsButRuntimeAndOutsideWritesAreDenied()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var workspaceMarker = WorkspaceFile(container, "workspace-write.txt");
        using (var positive = StartHost(
            container,
            fixture,
            ["write-file", workspaceMarker, "allowed"],
            Limits()))
        {
            Assert.True(positive.WaitForExit(TimeSpan.FromSeconds(10)), "The workspace positive control did not finish.");
            Assert.Equal("allowed", File.ReadAllText(workspaceMarker));
        }

        var runtimeWrite = Path.Combine(fixture.PathFor("runtime"), "runtime-write.txt");
        using (var runtimeAttempt = StartHost(
            container,
            fixture,
            ["write-file", runtimeWrite, "denied"],
            Limits()))
        {
            Assert.True(runtimeAttempt.WaitForExit(TimeSpan.FromSeconds(10)), "The runtime write probe did not finish.");
            Assert.False(File.Exists(runtimeWrite), "The sandboxed process wrote into the read-only runtime tree.");
        }

        var outsideWrite = fixture.PathFor("outside-write.txt");
        using var outsideAttempt = StartHost(
            container,
            fixture,
            ["write-file", outsideWrite, "denied"],
            Limits());
        Assert.True(outsideAttempt.WaitForExit(TimeSpan.FromSeconds(10)), "The outside write probe did not finish.");
        Assert.False(File.Exists(outsideWrite), "The sandboxed process wrote outside its workspace.");
    }

    [Fact]
    public void WorkspaceReadSucceedsButOutsideWorkspaceReadIsDenied()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var insideInput = WorkspaceFile(container, "inside-input.txt");
        var insideOutput = WorkspaceFile(container, "inside-output.txt");
        File.WriteAllText(insideInput, "inside-value");
        using (var positive = StartHost(
            container,
            fixture,
            ["read-file", insideInput, insideOutput],
            Limits()))
        {
            Assert.True(positive.WaitForExit(TimeSpan.FromSeconds(10)), "The workspace read positive control did not finish.");
            Assert.Equal("inside-value", File.ReadAllText(insideOutput));
        }

        var outsideInput = fixture.PathFor("outside-secret.txt");
        var outsideOutput = WorkspaceFile(container, "outside-output.txt");
        File.WriteAllText(outsideInput, "outside-secret");
        using var attempt = StartHost(
            container,
            fixture,
            ["read-file", outsideInput, outsideOutput],
            Limits());
        Assert.True(attempt.WaitForExit(TimeSpan.FromSeconds(10)), "The outside read probe did not finish.");
        Assert.False(File.Exists(outsideOutput) && File.ReadAllText(outsideOutput).Contains("outside-secret"), "The sandboxed process read a file outside its workspace.");
    }


    [Fact]
    public void HostEnvironmentSecretsAreNotInherited()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var variable = "HUB_OC1_SECRET_" + Guid.NewGuid().ToString("N");
        var output = WorkspaceFile(container, "env-value.txt");
        Environment.SetEnvironmentVariable(variable, "host-secret");
        try
        {
            using var process = StartHost(
                container,
                fixture,
                ["write-env", variable, output],
                Limits());
            Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The environment probe did not finish.");
            Assert.Equal("<missing>", File.ReadAllText(output));
        }
        finally
        {
            Environment.SetEnvironmentVariable(variable, null);
        }
    }

    [Fact]
    public void LoopbackConnectionIsDeniedWithoutNetworkCapabilities()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        using (var controlClient = new System.Net.Sockets.TcpClient())
        {
            controlClient.Connect(IPAddress.Loopback, port);
        }

        var marker = WorkspaceFile(container, "loopback-connected.txt");
        using var process = StartHost(
            container,
            fixture,
            ["connect-write", "127.0.0.1", port.ToString(), "750", marker],
            Limits());

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(5)), "The loopback probe did not finish.");
        Assert.False(File.Exists(marker), "The sandboxed process connected to a host loopback listener without network capabilities.");
    }


    [Fact]
    public void StandardAppContainerCompatibilityModeStillDeniesHostLoopback()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        using (var controlClient = new System.Net.Sockets.TcpClient())
        {
            controlClient.Connect(IPAddress.Loopback, port);
        }

        var marker = WorkspaceFile(container, "standard-loopback-connected.txt");
        using var process = StartHost(
            container,
            fixture,
            ["connect-write", "127.0.0.1", port.ToString(), "750", marker],
            Limits(),
            pipes: null,
            AppContainerIsolationMode.Standard);

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(5)), "The standard-AppContainer loopback probe did not finish.");
        Assert.False(File.Exists(marker), "The standard-AppContainer process connected to a host loopback listener without network capabilities.");
    }


    [Fact]
    public void ProfileRootOutsideWorkspaceIsNotWritable()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var scratch = Path.Combine(container.ProfilePath, "scratch-write.txt");
        using var process = StartHost(
            container,
            fixture,
            ["write-file", scratch, "scratch"],
            Limits());

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The profile-root write probe did not finish.");
        Assert.False(File.Exists(scratch), "The sandbox could write directly into the profile root outside the workspace.");
    }

    [Fact]
    public void ProfileRootDoesNotAllowDirectoryReplacement()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var target = Path.Combine(container.ProfilePath, "replace-target");
        var replacement = Path.Combine(container.ProfilePath, "replace-target-renamed");
        Directory.CreateDirectory(target);
        var marker = WorkspaceFile(container, "replace-marker.txt");
        using var process = StartHost(
            container,
            fixture,
            ["rename-path", target, replacement, marker],
            Limits());

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The directory replacement probe did not finish.");
        Assert.False(File.Exists(marker), "The sandbox replaced a directory directly under the profile root.");
        Assert.True(Directory.Exists(target), "The probe target disappeared even though replacement should have been denied.");
        Assert.False(Directory.Exists(replacement), "The sandbox created the replacement directory name under the profile root.");
    }

    [Fact]
    public void RuntimeRootCannotBeReplacedThroughProfileParent()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var testHostDirectory = Path.GetDirectoryName(TestHostPath())
            ?? throw new InvalidOperationException("Test host directory is unavailable.");
        var victimRuntime = container.SealRuntimeCopyReadExecute(testHostDirectory);
        var victimExecutable = victimRuntime.GetExecutable(Path.GetFileName(TestHostPath()));
        var victimRoot = Path.GetDirectoryName(victimExecutable.FullPath)
            ?? throw new InvalidOperationException("The victim runtime root is unavailable.");
        var replacement = victimRoot + "-renamed";
        var marker = WorkspaceFile(container, "runtime-root-replaced.txt");
        using var process = StartHost(
            container,
            fixture,
            ["rename-path", victimRoot, replacement, marker],
            Limits());

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The runtime-root replacement probe did not finish.");
        Assert.False(File.Exists(marker), "The sandbox replaced a sealed runtime root through its parent directory.");
        Assert.True(Directory.Exists(victimRoot), "The victim runtime root disappeared despite the replacement denial.");
        Assert.False(Directory.Exists(replacement), "The sandbox created the replacement runtime directory name.");
    }

    [Fact]
    public void RuntimeSealingRemovesInheritedPackageWriteAccess()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var sourceDirectory = fixture.PathFor("runtime-source");
        var testHostDirectory = Path.GetDirectoryName(TestHostPath())
            ?? throw new InvalidOperationException("Test host directory is unavailable.");
        CopyDirectory(testHostDirectory, sourceDirectory);
        var insecure = new DirectorySecurity();
        insecure.AddAccessRule(new FileSystemAccessRule(
            new System.Security.Principal.SecurityIdentifier(container.PackageSid),
            FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None,
            AccessControlType.Allow));
        new DirectoryInfo(sourceDirectory).SetAccessControl(insecure);

        var runtime = container.SealRuntimeCopyReadExecute(sourceDirectory);
        var executable = runtime.GetExecutable(Path.GetFileName(TestHostPath()));
        var runtimeDirectory = Path.GetDirectoryName(executable.FullPath)
            ?? throw new InvalidOperationException("The sealed executable has no parent directory.");
        var workspaceMarker = WorkspaceFile(container, "sealed-runtime-control.txt");
        using (var positive = StartExecutable(container, executable, ["write-file", workspaceMarker, "runtime-executed"], Limits()))
        {
            Assert.True(positive.WaitForExit(TimeSpan.FromSeconds(10)), "The sealed-runtime positive control did not finish.");
            Assert.Equal("runtime-executed", File.ReadAllText(workspaceMarker));
        }

        var runtimeWrite = Path.Combine(runtimeDirectory, "inherited-write.txt");
        using var attempt = StartExecutable(container, executable, ["write-file", runtimeWrite, "denied"], Limits());
        Assert.True(attempt.WaitForExit(TimeSpan.FromSeconds(10)), "The sealed-runtime write probe did not finish.");
        Assert.False(File.Exists(runtimeWrite), "Runtime sealing left inherited package write access in place.");
    }

    [Fact]
    public void WorkspaceOutputAccessReadsRegularFileAndSkipsReparsePoints()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var output = Path.Combine(container.WorkspacePath, "result.txt");
        File.WriteAllText(output, "safe-output");
        var outside = fixture.PathFor("outside");
        Directory.CreateDirectory(outside);
        File.WriteAllText(Path.Combine(outside, "secret.txt"), "secret");
        var junction = Path.Combine(container.WorkspacePath, "linked-output");
        Directory.CreateSymbolicLink(junction, outside);
        var access = container.CreateOutputAccess();

        Assert.Equal("safe-output", System.Text.Encoding.UTF8.GetString(access.ReadAllBytes("result.txt", 1024)));
        Assert.DoesNotContain(access.EnumerateFiles(), path => path.Contains("linked-output", StringComparison.Ordinal));
        Assert.Throws<UnsafeWorkspaceOutputException>(() => access.OpenFileRead(Path.Combine("linked-output", "secret.txt")));
    }

    [Fact]
    public void SessionDisposeRemovesDisposableProfileDirectory()
    {
        var container = AppContainerSession.Create();
        var profilePath = container.ProfilePath;
        File.WriteAllText(Path.Combine(container.WorkspacePath, "leftover.txt"), "cleanup");

        container.Dispose();

        Assert.False(Directory.Exists(profilePath), "The disposable AppContainer profile directory was left behind.");
    }

    [Fact]
    public void SessionDisposeIsRejectedWhileIsolatedProcessLeaseIsActive()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var process = StartHost(
            container,
            fixture,
            ["sleep-ms", "5000"],
            Limits());

        Assert.Throws<InvalidOperationException>(() => container.Dispose());
        process.Terminate();
    }


    [Fact]
    public void AllApplicationPackagesAccessDoesNotSatisfyLpacOptOut()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var workspaceInput = WorkspaceFile(container, "lpac-control-input.txt");
        var workspaceOutput = WorkspaceFile(container, "lpac-control-output.txt");
        File.WriteAllText(workspaceInput, "workspace-readable");
        using (var positive = StartHost(
            container,
            fixture,
            ["read-file", workspaceInput, workspaceOutput],
            Limits()))
        {
            Assert.True(positive.WaitForExit(TimeSpan.FromSeconds(10)), "The LPAC positive control did not finish.");
            Assert.Equal("workspace-readable", File.ReadAllText(workspaceOutput));
        }

        var allPackagesFile = fixture.PathFor("all-packages-only.txt");
        File.WriteAllText(allPackagesFile, "all-packages-secret");
        var security = new FileSecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(
            new System.Security.Principal.SecurityIdentifier("S-1-15-2-1"),
            FileSystemRights.ReadAndExecute,
            InheritanceFlags.None,
            PropagationFlags.None,
            AccessControlType.Allow));
        security.AddAccessRule(new FileSystemAccessRule(
            new System.Security.Principal.SecurityIdentifier(System.Security.Principal.WindowsIdentity.GetCurrent().User!.Value),
            FileSystemRights.FullControl,
            InheritanceFlags.None,
            PropagationFlags.None,
            AccessControlType.Allow));
        new FileInfo(allPackagesFile).SetAccessControl(security);

        var output = WorkspaceFile(container, "all-packages-output.txt");
        using var attempt = StartHost(
            container,
            fixture,
            ["read-file", allPackagesFile, output],
            Limits());
        Assert.True(attempt.WaitForExit(TimeSpan.FromSeconds(10)), "The LPAC opt-out probe did not finish.");
        Assert.False(File.Exists(output) && File.ReadAllText(output).Contains("all-packages-secret"), "A file ACLed only for ALL APPLICATION PACKAGES was readable despite the LPAC opt-out.");
    }


    [Fact]
    public async Task InheritedPipesRoundTripWithoutLoopback()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var pipes = new IsolatedProcessPipeSet();
        using var process = StartHost(
            container,
            fixture,
            ["pipe-echo"],
            Limits(),
            pipes);
        await using var writer = new StreamWriter(pipes.InputWriter, leaveOpen: true);
        using var reader = new StreamReader(pipes.OutputReader, leaveOpen: true);
        await writer.WriteLineAsync("broker-message");
        await writer.FlushAsync();
        var readTask = reader.ReadLineAsync();
        var completed = await Task.WhenAny(readTask, Task.Delay(TimeSpan.FromSeconds(5)));
        Assert.Same(readTask, completed);
        Assert.Equal("pipe:broker-message", await readTask);
        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(5)), "The pipe echo process did not exit.");
        await pipes.ErrorDrainCompleted.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Contains("stderr:broker-message", pipes.GetErrorOutput(), StringComparison.Ordinal);
    }


    [Fact]
    public void SameContainerLoopbackRequiresPrivateNetworkCapability()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create(AppContainerCapabilities.RegistryRead | AppContainerCapabilities.PrivateNetworkClientServer);
        var ready = WorkspaceFile(container, "listener.ready");
        var marker = WorkspaceFile(container, "same-container-loopback.txt");
        using var process = StartHost(
            container,
            fixture,
            ["spawn-listener-connect", "0", ready, marker],
            Limits(activeProcessLimit: 4));

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The same-container loopback probe did not finish.");
        var diagnostic = File.Exists(marker + ".error") ? File.ReadAllText(marker + ".error") : "no diagnostic";
        Assert.True(File.Exists(marker), "The same-container loopback probe failed: " + diagnostic);
    }


    [Fact]
    public void SameContainerLoopbackBindIsDeniedWithoutNetworkCapability()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create(AppContainerCapabilities.RegistryRead);
        var ready = WorkspaceFile(container, "listener-zero.ready");
        var marker = WorkspaceFile(container, "same-container-loopback-zero.txt");
        using var process = StartHost(
            container,
            fixture,
            ["spawn-listener-connect", "0", ready, marker],
            Limits(activeProcessLimit: 4));

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The zero-network loopback probe did not finish.");
        Assert.False(File.Exists(marker), "A zero-capability LPAC child unexpectedly completed same-container loopback.");
        Assert.True(File.Exists(ready + ".error"), "The zero-capability listener did not report its bind failure.");
        Assert.Contains("10013", File.ReadAllText(ready + ".error"), StringComparison.Ordinal);
    }

    [Fact]
    public async Task InheritedPipeFramesRoundTripLargeBinaryPayload()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var pipes = new IsolatedProcessPipeSet();
        using var process = StartHost(
            container,
            fixture,
            ["pipe-frame-echo"],
            Limits(),
            pipes);
        var payload = new byte[768 * 1024];
        for (var index = 0; index < payload.Length; index++)
        {
            payload[index] = (byte)(index % 251);
        }

        var writer = new PipeFrameWriter(pipes.InputWriter);
        var reader = new PipeFrameReader(pipes.OutputReader);
        var writeTask = writer.WriteAsync(new PipeFrame(PipeFrameType.ResponseData, 77, payload)).AsTask();
        var readTask = reader.ReadAsync().AsTask();
        await Task.WhenAll(writeTask, readTask);
        var frame = await readTask;
        Assert.NotNull(frame);
        Assert.Equal(PipeFrameType.ResponseData, frame.Value.Type);
        Assert.Equal(77u, frame.Value.StreamId);
        Assert.True(payload.AsSpan().SequenceEqual(frame.Value.Payload.Span));
        pipes.InputWriter.Close();
        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(5)), "The frame echo process did not exit after input EOF.");
    }


    [Fact]
    public void UnlistedInheritableHostHandleIsNotInherited()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var pipes = new IsolatedProcessPipeSet();
        var secretPath = Path.Combine(fixture.Path, "host-handle-secret.txt");
        File.WriteAllText(secretPath, "host-handle-secret");
        var security = new SecurityAttributes { InheritHandle = true };
        using var hostHandle = CreateFileInheritable(secretPath, ref security);
        Assert.True(GetHandleInformation(hostHandle.DangerousGetHandle(), out var handleFlags), "GetHandleInformation failed for the positive-control host handle.");
        Assert.NotEqual(0u, handleFlags & 1u); // HANDLE_FLAG_INHERIT
        Assert.True(GetFileInformationByHandle(hostHandle.DangerousGetHandle(), out var expectedInformation), "The parent could not query the expected file identity.");
        var expectedIdentity = FileIdentity(expectedInformation);
        var handleValue = unchecked((ulong)hostHandle.DangerousGetHandle().ToInt64()).ToString();

        var positiveStarted = Path.Combine(fixture.Path, "positive-started.txt");
        var positiveResult = Path.Combine(fixture.Path, "positive-result.txt");
        RunPositiveFileHandleProbe(handleValue, positiveStarted, positiveResult);
        Assert.Equal(expectedIdentity, File.ReadAllText(positiveResult));

        var started = WorkspaceFile(container, "inherited-handle-started.txt");
        var result = WorkspaceFile(container, "inherited-handle-result.txt");
        using var process = StartHost(
            container,
            fixture,
            ["probe-file-handle", handleValue, started, result],
            Limits(),
            pipes);
        pipes.InputWriter.Close();
        pipes.OutputReader.Close();

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(5)), "The inherited-handle probe did not finish.");
        Assert.True(File.Exists(started), "The probe process did not reach the inherited-handle test.");
        Assert.True(File.Exists(result), "The probe did not report a machine-readable handle result. Exit=" + process.ExitCode + "; stderr=" + pipes.GetErrorOutput());
        var actual = File.ReadAllText(result);
        Assert.True(actual.StartsWith("error:", StringComparison.Ordinal) || actual.StartsWith("file:", StringComparison.Ordinal) || actual.StartsWith("type:", StringComparison.Ordinal) || actual.StartsWith("exception:", StringComparison.Ordinal), "Unexpected handle probe result: " + actual);
        Assert.NotEqual(expectedIdentity, actual);
    }

    [Fact]
    public async Task WaitForExitAsyncHonorsCancellationWithoutWaitingForTimeout()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var process = StartHost(container, fixture, ["sleep-ms", "10000"], Limits());
        using var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));
        var started = Environment.TickCount64;

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => process.WaitForExitAsync(TimeSpan.FromSeconds(30), cancellation.Token));

        Assert.True(Environment.TickCount64 - started < 3000, "Cancellation did not interrupt the asynchronous process wait promptly.");
    }

    [Fact]
    public async Task ErrorOutputIsDrainedWithoutBlockingNoisyChild()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var pipes = new IsolatedProcessPipeSet();
        var marker = WorkspaceFile(container, "stderr-flood-done.txt");
        using var process = StartHost(
            container,
            fixture,
            ["stderr-flood", marker],
            Limits(),
            pipes);

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "A noisy child was blocked by an undrained stderr pipe.");
        await pipes.ErrorDrainCompleted.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.True(File.Exists(marker), "The noisy child did not reach the post-stderr marker.");
        Assert.True(pipes.IsErrorOutputTruncated(), "The bounded diagnostic buffer did not record truncation.");
    }

    [Fact]
    public void PipeSetCannotBeReusedForASecondProcess()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var pipes = new IsolatedProcessPipeSet();
        using (var first = StartHost(container, fixture, ["write-file", WorkspaceFile(container, "first.txt"), "ok"], Limits(), pipes))
        {
            pipes.InputWriter.Close();
            Assert.True(first.WaitForExit(TimeSpan.FromSeconds(5)), "The first pipe process did not exit.");
        }

        var exception = Assert.Throws<InvalidOperationException>(() => StartHost(
            container,
            fixture,
            ["write-file", WorkspaceFile(container, "second.txt"), "bad"],
            Limits(),
            pipes));
        Assert.Contains("exactly one process launch", exception.Message, StringComparison.Ordinal);
        Assert.False(File.Exists(WorkspaceFile(container, "second.txt")), "A second process unexpectedly started from a consumed pipe set.");
    }

    [Fact]
    public void PipeSetDisposeIsDeferredUntilLaunchFinalizes()
    {
        using var pipes = new IsolatedProcessPipeSet();
        _ = pipes.BeginOneShotInheritance();

        pipes.Dispose();
        pipes.InputWriter.WriteByte(1);

        pipes.MarkClientHandlesInherited();
        Assert.NotNull(Record.Exception(() => pipes.InputWriter.WriteByte(2)));
        Assert.Throws<ObjectDisposedException>(() => _ = pipes.BeginOneShotInheritance());
    }

    [Fact]
    public void RuntimeExecutableRejectsParentTraversal()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var sourceDirectory = Path.GetDirectoryName(TestHostPath())
            ?? throw new InvalidOperationException("Test host directory is unavailable.");
        var runtime = container.SealRuntimeCopyReadExecute(sourceDirectory);

        var exception = Assert.Throws<ArgumentException>(() => runtime.GetExecutable(Path.Combine("..", "escape.exe")));
        Assert.Contains("parent traversal", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void RuntimeTokenCannotBeUsedWithAnotherAppContainerSession()
    {
        using var fixture = new TempDirectory();
        using var runtimeContainer = AppContainerSession.Create();
        using var launchContainer = AppContainerSession.Create();
        var executable = CopyTestHostIntoRuntime(runtimeContainer, fixture);

        var exception = Assert.Throws<ArgumentException>(() => IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = executable,
            Arguments = ["write-file", WorkspaceFile(launchContainer, "wrong-runtime.txt"), "bad"],
            WorkingDirectory = launchContainer.WorkspacePath,
            EnvironmentVariables = launchContainer.CreateBaseEnvironment(),
            Limits = Limits(),
            AppContainer = launchContainer,
        }));
        Assert.Contains("different AppContainer session", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void LauncherRejectsExecutableWithoutSealedRuntimeToken()
    {
        using var container = AppContainerSession.Create();
        var exception = Assert.Throws<ArgumentException>(() => IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = default,
            Arguments = [],
            WorkingDirectory = container.WorkspacePath,
            EnvironmentVariables = container.CreateBaseEnvironment(),
            Limits = Limits(),
            AppContainer = container,
        }));
        Assert.Contains("sealed isolated-runtime token", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void UnknownAppContainerModeIsRejected()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var exception = Assert.Throws<ArgumentException>(() => IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = CopyTestHostIntoRuntime(container, fixture),
            Arguments = [],
            WorkingDirectory = container.WorkspacePath,
            EnvironmentVariables = container.CreateBaseEnvironment(),
            Limits = Limits(),
            AppContainer = container,
            AppContainerMode = (AppContainerIsolationMode)999,
        }));
        Assert.Contains("Unknown AppContainer isolation mode", exception.Message, StringComparison.Ordinal);
    }

    private static IsolatedProcess StartExecutable(AppContainerSession container, IsolatedRuntimeExecutable executable, string[] arguments, AgentIsolationLimits limits)
    {
        return IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = executable,
            Arguments = arguments,
            WorkingDirectory = container.WorkspacePath,
            EnvironmentVariables = container.CreateBaseEnvironment(),
            Limits = limits,
            AppContainer = container,
        });
    }

    private static IsolatedProcess StartHost(AppContainerSession container, TempDirectory fixture, string[] arguments, AgentIsolationLimits limits, IsolatedProcessPipeSet? pipes = null, AppContainerIsolationMode appContainerMode = AppContainerIsolationMode.LessPrivilege)
    {
        return IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = CopyTestHostIntoRuntime(container, fixture),
            Arguments = arguments,
            WorkingDirectory = container.WorkspacePath,
            EnvironmentVariables = container.CreateBaseEnvironment(),
            Limits = limits,
            AppContainer = container,
            StandardPipes = pipes,
            AppContainerMode = appContainerMode,
        });
    }


    private static IsolatedRuntimeExecutable CopyTestHostIntoRuntime(AppContainerSession container, TempDirectory fixture)
    {
        var sourceDirectory = Path.GetDirectoryName(TestHostPath())
            ?? throw new InvalidOperationException("Test host directory is unavailable.");
        var runtime = container.SealRuntimeCopyReadExecute(sourceDirectory);
        return runtime.GetExecutable(Path.GetFileName(TestHostPath()));
    }

    private static void CopyDirectory(string sourceDirectory, string targetDirectory)
    {
        Directory.CreateDirectory(targetDirectory);
        foreach (var file in Directory.EnumerateFiles(sourceDirectory, "*", SearchOption.AllDirectories))
        {
            var relative = Path.GetRelativePath(sourceDirectory, file);
            var target = Path.Combine(targetDirectory, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target, overwrite: true);
        }
    }

    private static string WorkspaceFile(AppContainerSession container, string name)
    {
        return Path.Combine(container.WorkspacePath, name);
    }

    private static AgentIsolationLimits Limits(
        int activeProcessLimit = 1,
        long processMemoryMegabytes = 512,
        long jobMemoryMegabytes = 768,
        TimeSpan? perProcessUserTime = null,
        TimeSpan? perJobUserTime = null)
    {
        return new AgentIsolationLimits
        {
            ActiveProcessLimit = activeProcessLimit,
            ProcessMemoryLimitBytes = processMemoryMegabytes * 1024 * 1024,
            JobMemoryLimitBytes = jobMemoryMegabytes * 1024 * 1024,
            PerProcessUserTimeLimit = perProcessUserTime ?? TimeSpan.FromSeconds(10),
            PerJobUserTimeLimit = perJobUserTime ?? TimeSpan.FromSeconds(20),
        };
    }

    private static string TestHostPath()
    {
        var desktopRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
        var configuration = AppContext.BaseDirectory.Contains($"{Path.DirectorySeparatorChar}Release{Path.DirectorySeparatorChar}", StringComparison.OrdinalIgnoreCase)
            ? "Release"
            : "Debug";
        var path = Path.Combine(
            desktopRoot,
            "Hub.AgentIsolation.TestHost",
            "bin",
            configuration,
            "net8.0-windows10.0.17763",
            "win-x64",
            "Hub.AgentIsolation.TestHost.exe");
        Assert.True(File.Exists(path), $"Isolation test host was not built at {path}.");
        return path;
    }

    private static bool ProcessExists(int processId)
    {
        try
        {
            using var process = Process.GetProcessById(processId);
            return !process.HasExited;
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    private static SafeFileHandle CreateFileInheritable(string path, ref SecurityAttributes securityAttributes)
    {
        securityAttributes.Length = Marshal.SizeOf<SecurityAttributes>();
        var handle = CreateFileW(
            path,
            0x80000000, // GENERIC_READ
            FileShare.Read,
            ref securityAttributes,
            3, // OPEN_EXISTING
            0,
            IntPtr.Zero);
        if (handle.IsInvalid)
        {
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }

        return handle;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string fileName,
        uint desiredAccess,
        FileShare shareMode,
        ref SecurityAttributes securityAttributes,
        uint creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int Length;
        public IntPtr SecurityDescriptor;
        public bool InheritHandle;
    }

    private static string FileIdentity(ByHandleFileInformation information)
    {
        return "file:" + information.VolumeSerialNumber.ToString("x") + ":" + information.FileIndexHigh.ToString("x") + ":" + information.FileIndexLow.ToString("x");
    }

    private static void RunPositiveFileHandleProbe(string handleValue, string started, string result)
    {
        var commandLine = new System.Text.StringBuilder();
        commandLine.Append('"').Append(TestHostPath()).Append('"');
        foreach (var argument in new[] { "probe-file-handle", handleValue, started, result })
        {
            commandLine.Append(' ').Append('"').Append(argument).Append('"');
        }

        var startup = new PositiveStartupInfo { cb = Marshal.SizeOf<PositiveStartupInfo>() };
        if (!CreatePositiveProcessW(
                null,
                commandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                bInheritHandles: true,
                0,
                IntPtr.Zero,
                null,
                ref startup,
                out var processInformation))
        {
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Positive-control process creation failed.");
        }

        try
        {
            Assert.Equal(0u, WaitForSingleObject(processInformation.hProcess, 10_000));
            Assert.True(GetExitCodeProcess(processInformation.hProcess, out var exitCode), "GetExitCodeProcess failed for the positive-control process.");
            Assert.Equal(0u, exitCode);
        }
        finally
        {
            CloseHandle(processInformation.hThread);
            CloseHandle(processInformation.hProcess);
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetHandleInformation(IntPtr hObject, out uint lpdwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(IntPtr hFile, out ByHandleFileInformation lpFileInformation);

    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreatePositiveProcessW(
        string? applicationName,
        System.Text.StringBuilder commandLine,
        IntPtr processAttributes,
        IntPtr threadAttributes,
        bool bInheritHandles,
        uint creationFlags,
        IntPtr environment,
        string? currentDirectory,
        ref PositiveStartupInfo startupInfo,
        out PositiveProcessInformation processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public uint CreationTimeLow;
        public uint CreationTimeHigh;
        public uint LastAccessTimeLow;
        public uint LastAccessTimeHigh;
        public uint LastWriteTimeLow;
        public uint LastWriteTimeHigh;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PositiveStartupInfo
    {
        public int cb;
        public string? lpReserved;
        public string? lpDesktop;
        public string? lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PositiveProcessInformation
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    private sealed class TempDirectory : IDisposable
    {
        public TempDirectory()
        {
            Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "hub-agent-isolation-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Path);
        }

        public string Path { get; }

        public string PathFor(string name) => System.IO.Path.Combine(Path, name);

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

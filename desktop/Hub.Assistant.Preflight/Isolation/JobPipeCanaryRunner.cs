using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using Hub.Assistant.Preflight.Core;

namespace Hub.Assistant.Preflight.Isolation;

internal static class JobPipeCanaryRunner
{
    private const int ExpectedChildExitCode = 42;

    public static async Task<CheckOutcome> RunAsync(string selfExecutablePath, CancellationToken cancellationToken)
    {
        var evidence = new Dictionary<string, object?>
        {
            ["mode"] = "standard AppContainer (no LPAC opt-out), job object, inherited anonymous stdin/stdout/stderr pipes",
            ["expectedChildExitCode"] = ExpectedChildExitCode,
            ["selfExecutable"] = selfExecutablePath,
        };
        var errorCodes = new List<string>();
        CheckOutcome? outcome = null;
        PreflightAppContainerSession? session = null;
        WindowsJobObject? job = null;
        CanaryPipeSet? pipes = null;
        LaunchedCanaryProcess? process = null;
        Task<string>? stderrDrain = null;
        JobUsageSnapshot? finalJobUsage = null;
        AppContainerCleanupResult? cleanup = null;
        var forcedTermination = false;

        try
        {
            if (!File.Exists(selfExecutablePath))
            {
                throw new FileNotFoundException("The preflight executable used for re-exec does not exist.", selfExecutablePath);
            }

            if (!string.Equals(Path.GetFileName(selfExecutablePath), "HUBIT.Assistant.Preflight.exe", StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("The canary must re-exec HUBIT.Assistant.Preflight.exe; running through dotnet.exe or another host is not supported.");
            }

            var sourceDirectory = Path.GetDirectoryName(selfExecutablePath)
                ?? throw new InvalidOperationException("The preflight executable directory is unavailable.");
            session = PreflightAppContainerSession.Create();
            evidence["profileName"] = session.ProfileName;
            evidence["packageSid"] = session.PackageSid;
            evidence["profilePath"] = session.ProfilePath;
            evidence["packageRootPath"] = session.PackageRootPath;
            evidence["derivedSidMatchesCreatedSid"] = string.Equals(session.PackageSid, session.DerivedPackageSid, StringComparison.OrdinalIgnoreCase);

            var copyStopwatch = Stopwatch.StartNew();
            var runtimeTarget = Path.Combine(session.ProfilePath, "runtime");
            var copy = RuntimeCopy.CopySelfContainedApplication(sourceDirectory, runtimeTarget, Path.GetFileName(selfExecutablePath));
            copyStopwatch.Stop();
            evidence["copiedFileCount"] = copy.FileCount;
            evidence["copiedBytes"] = copy.BytesCopied;
            evidence["runtimeCopyMs"] = copyStopwatch.ElapsedMilliseconds;

            var sealStopwatch = Stopwatch.StartNew();
            AppContainerDirectorySecurity.SealRuntimeTreeReadExecute(runtimeTarget, session.PackageSid);
            sealStopwatch.Stop();
            evidence["runtimeAclSealMs"] = sealStopwatch.ElapsedMilliseconds;

            job = WindowsJobObject.Create(new JobLimits(
                ActiveProcessLimit: 1,
                ProcessMemoryLimitBytes: 256UL * 1024 * 1024,
                JobMemoryLimitBytes: 384UL * 1024 * 1024,
                PerProcessUserTimeLimit: TimeSpan.FromSeconds(15),
                PerJobUserTimeLimit: TimeSpan.FromSeconds(30)));
            pipes = new CanaryPipeSet();
            stderrDrain = DrainErrorAsync(pipes.ErrorReader);

            var launchStopwatch = Stopwatch.StartNew();
            process = CanaryProcessLauncher.Start(
                copy.ExecutablePath,
                ["--canary-child"],
                session.WorkspacePath,
                session.CreateBaseEnvironment(),
                session,
                job,
                pipes);
            evidence["processId"] = process.ProcessId;
            evidence["launchReturnedMs"] = launchStopwatch.ElapsedMilliseconds;
            evidence["tokenVerifiedBeforeResume"] = true;
            evidence["jobMembershipVerifiedBeforeResume"] = true;

            using var stdoutReader = new StreamReader(pipes.OutputReader, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 4096, leaveOpen: true);
            using var stdinWriter = new StreamWriter(pipes.InputWriter, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false), bufferSize: 4096, leaveOpen: true)
            {
                AutoFlush = true,
                NewLine = "\n",
            };

            var readyLine = await ReadLineWithTimeoutAsync(stdoutReader, TimeSpan.FromSeconds(12), cancellationToken).ConfigureAwait(false);
            evidence["launchToReadyMs"] = launchStopwatch.ElapsedMilliseconds;
            if (readyLine is null || !readyLine.StartsWith("HUBIT-CANARY-READY ", StringComparison.Ordinal))
            {
                throw new InvalidOperationException("The canary child did not emit the expected ready handshake line.");
            }

            evidence["readyLine"] = readyLine;
            var nonce = Guid.NewGuid().ToString("N");
            var ping = "HUBIT-CANARY-PING " + nonce;
            await stdinWriter.WriteLineAsync(ping).ConfigureAwait(false);
            var echoLine = await ReadLineWithTimeoutAsync(stdoutReader, TimeSpan.FromSeconds(8), cancellationToken).ConfigureAwait(false);
            var expectedEcho = "HUBIT-CANARY-ECHO " + ping;
            evidence["echoMatched"] = string.Equals(echoLine, expectedEcho, StringComparison.Ordinal);
            if (!string.Equals(echoLine, expectedEcho, StringComparison.Ordinal))
            {
                throw new InvalidOperationException("The canary child echo handshake did not match the expected payload.");
            }

            stdinWriter.Close();
            if (!process.WaitForExit(TimeSpan.FromSeconds(10)))
            {
                throw new TimeoutException("The canary child did not exit after completing the pipe handshake.");
            }

            evidence["exitCode"] = process.ExitCode;
            if (process.ExitCode != ExpectedChildExitCode)
            {
                throw new InvalidOperationException($"The canary child exited with {process.ExitCode}, not the expected controlled exit code {ExpectedChildExitCode}.");
            }

            outcome = CheckOutcome.Passed("Self-reexec inside AppContainer+job completed the anonymous-pipe handshake and exited cleanly.", evidence);
        }
        catch (HResultException exception)
        {
            errorCodes.Add(exception.ErrorCode);
            evidence["hresult"] = HResultException.FormatHResult(exception.HResultValue);
            evidence["operation"] = exception.Operation;
            evidence["exceptionMessage"] = exception.Message;
            outcome = CheckOutcome.BlockedByPolicy(
                "Windows returned an exact HRESULT while creating or validating the AppContainer canary profile.",
                evidence,
                errorCodes.ToArray());
        }
        catch (Win32Exception exception)
        {
            var win32Code = "WIN32:" + exception.NativeErrorCode.ToString(System.Globalization.CultureInfo.InvariantCulture);
            errorCodes.Add(win32Code);
            evidence["win32Error"] = exception.NativeErrorCode;
            evidence["win32ErrorHex"] = "0x" + unchecked((uint)exception.NativeErrorCode).ToString("X8", System.Globalization.CultureInfo.InvariantCulture);
            evidence["exceptionMessage"] = exception.Message;
            outcome = IsPolicyOrAccessWin32Error(exception.NativeErrorCode)
                ? CheckOutcome.BlockedByPolicy("Windows/policy denied the AppContainer+job+pipe canary process launch.", evidence, errorCodes.ToArray())
                : CheckOutcome.Failed("The AppContainer+job+pipe canary process launch failed.", evidence, errorCodes.ToArray());
        }
        catch (UnauthorizedAccessException exception)
        {
            errorCodes.Add("UNAUTHORIZED_ACCESS");
            evidence["exceptionType"] = exception.GetType().FullName;
            evidence["exceptionMessage"] = exception.Message;
            outcome = CheckOutcome.BlockedByPolicy("Access control prevented the AppContainer+job+pipe canary.", evidence, errorCodes.ToArray());
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            errorCodes.Add("CANARY:" + exception.GetType().Name);
            evidence["exceptionType"] = exception.GetType().FullName;
            evidence["exceptionMessage"] = exception.Message;
            outcome = CheckOutcome.Failed("The AppContainer+job+pipe canary did not complete its handshake/exit contract.", evidence, errorCodes.ToArray());
        }
        finally
        {
            try
            {
                if (process is not null && !process.WaitForExit(TimeSpan.Zero))
                {
                    forcedTermination = true;
                    try
                    {
                        job?.Terminate(1);
                    }
                    catch
                    {
                        try
                        {
                            process.Terminate();
                        }
                        catch
                        {
                        }
                    }

                    _ = process.WaitForExit(TimeSpan.FromSeconds(2));
                }

                if (job is not null)
                {
                    try
                    {
                        finalJobUsage = job.QueryUsage();
                    }
                    catch (Exception exception) when (exception is Win32Exception or ObjectDisposedException)
                    {
                        evidence["jobUsageQueryError"] = exception.Message;
                    }
                }
            }
            catch (Exception exception) when (exception is Win32Exception or InvalidOperationException or ObjectDisposedException)
            {
                evidence["terminationDiagnostic"] = exception.Message;
            }
            finally
            {
                process?.Dispose();
                job?.Dispose();
                if (stderrDrain is not null)
                {
                    try
                    {
                        var stderr = await stderrDrain.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
                        if (!string.IsNullOrWhiteSpace(stderr))
                        {
                            evidence["stderrTail"] = Tail(stderr, 4096);
                        }
                    }
                    catch (TimeoutException)
                    {
                        evidence["stderrDrainTimeout"] = true;
                    }
                    catch (Exception exception) when (exception is IOException or ObjectDisposedException)
                    {
                        evidence["stderrDrainError"] = exception.Message;
                    }
                }

                pipes?.Dispose();
                if (session is not null)
                {
                    cleanup = session.Cleanup();
                    evidence["appContainerProfileDeleteSucceeded"] = cleanup.ProfileDeleteSucceeded;
                    evidence["appContainerFolderRemoved"] = cleanup.FolderRemoved;
                    evidence["appContainerNoResidue"] = cleanup.NoResidue;
                    if (cleanup.LastDeleteHResult.HasValue)
                    {
                        evidence["appContainerDeleteHResult"] = HResultException.FormatHResult(cleanup.LastDeleteHResult.Value);
                    }

                    if (!string.IsNullOrWhiteSpace(cleanup.Error))
                    {
                        evidence["appContainerCleanupError"] = cleanup.Error;
                    }
                }

                if (finalJobUsage is not null)
                {
                    evidence["jobTotalProcesses"] = finalJobUsage.TotalProcesses;
                    evidence["jobActiveProcessesAtEnd"] = finalJobUsage.ActiveProcesses;
                    evidence["jobPeakProcessMemoryBytes"] = finalJobUsage.PeakProcessMemoryBytes;
                    evidence["jobPeakJobMemoryBytes"] = finalJobUsage.PeakJobMemoryBytes;
                    evidence["jobTotalUserTimeMs"] = finalJobUsage.TotalUserTime.TotalMilliseconds;
                    evidence["jobTotalKernelTimeMs"] = finalJobUsage.TotalKernelTime.TotalMilliseconds;
                }

                evidence["forcedTermination"] = forcedTermination;
            }
        }

        if (outcome is null)
        {
            outcome = CheckOutcome.Failed("The canary ended without producing a result.", evidence, "CANARY:NoOutcome");
        }

        if (cleanup is not null && !cleanup.NoResidue && outcome.Status is not CheckStatus.Blocked)
        {
            outcome = new CheckOutcome(
                CheckStatus.Fail,
                outcome.Detail + " AppContainer cleanup left residue.",
                evidence,
                [.. outcome.ErrorCodes ?? [], "CLEANUP:APP_CONTAINER_RESIDUE"]);
        }

        if (forcedTermination && outcome.Status == CheckStatus.Pass)
        {
            outcome = new CheckOutcome(CheckStatus.Fail, "The canary required forced termination after the handshake.", evidence, ["CANARY:ForcedTermination"]);
        }

        return outcome;
    }

    private static bool IsPolicyOrAccessWin32Error(int error)
    {
        return error is 5 or 740 or 1223 or 1260 or 1314;
    }

    private static async Task<string?> ReadLineWithTimeoutAsync(StreamReader reader, TimeSpan timeout, CancellationToken cancellationToken)
    {
        var readTask = reader.ReadLineAsync();
        try
        {
            return await readTask.WaitAsync(timeout, cancellationToken).ConfigureAwait(false);
        }
        catch (TimeoutException exception)
        {
            _ = readTask.ContinueWith(task => _ = task.Exception, CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
            throw new TimeoutException("Timed out waiting for the canary child pipe handshake.", exception);
        }
    }

    private static async Task<string> DrainErrorAsync(Stream stream)
    {
        var builder = new StringBuilder();
        var buffer = new char[4096];
        try
        {
            using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 4096, leaveOpen: true);
            for (;;)
            {
                var count = await reader.ReadAsync(buffer.AsMemory(0, buffer.Length)).ConfigureAwait(false);
                if (count == 0)
                {
                    break;
                }

                builder.Append(buffer, 0, count);
                if (builder.Length > 8192)
                {
                    builder.Remove(0, builder.Length - 8192);
                }
            }
        }
        catch (IOException)
        {
        }
        catch (ObjectDisposedException)
        {
        }

        return builder.ToString();
    }

    private static string Tail(string value, int maxLength)
    {
        return value.Length <= maxLength ? value : value[^maxLength..];
    }
}

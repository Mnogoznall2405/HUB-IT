using System.ComponentModel;
using System.Diagnostics;
using System.Security.Cryptography;
using Hub.Assistant.Preflight.Core;

namespace Hub.Assistant.Preflight.Checks;

public sealed class FileSystemAclCheck : IPreflightCheck
{
    public string Id => "filesystem.acl-probe";

    public string Name => "Filesystem and ACL write/read/execute probe";

    public async Task<CheckOutcome> RunAsync(PreflightRunContext context, CancellationToken cancellationToken)
    {
        var evidence = new Dictionary<string, object?>
        {
            ["tempRoot"] = Path.GetTempPath(),
            ["outputDirectory"] = context.OutputDirectory,
        };
        var probeRoot = Path.Combine(Path.GetTempPath(), "HUBIT.Preflight.FS." + Guid.NewGuid().ToString("N"));
        evidence["probeRoot"] = probeRoot;
        var created = false;
        var deleted = false;
        CheckOutcome? outcome = null;
        try
        {
            Directory.CreateDirectory(Path.Combine(probeRoot, "nested", "tree"));
            created = true;
            var payloadPath = Path.Combine(probeRoot, "nested", "tree", "payload.bin");
            var payload = new byte[64 * 1024];
            for (var index = 0; index < payload.Length; index++)
            {
                payload[index] = (byte)((index * 31 + 17) % 251);
            }

            await File.WriteAllBytesAsync(payloadPath, payload, cancellationToken).ConfigureAwait(false);
            var readBack = await File.ReadAllBytesAsync(payloadPath, cancellationToken).ConfigureAwait(false);
            var expectedHash = Convert.ToHexString(SHA256.HashData(payload));
            var actualHash = Convert.ToHexString(SHA256.HashData(readBack));
            evidence["writeReadBytes"] = payload.Length;
            evidence["writeReadHashMatched"] = string.Equals(expectedHash, actualHash, StringComparison.Ordinal);
            if (!string.Equals(expectedHash, actualHash, StringComparison.Ordinal))
            {
                outcome = CheckOutcome.Failed("Temporary payload bytes changed between write and read.", evidence, "FS:HASH_MISMATCH");
            }
            else
            {
                var executionEvidence = await RunExecuteProbeAsync(probeRoot, cancellationToken).ConfigureAwait(false);
                foreach (var pair in executionEvidence)
                {
                    evidence[pair.Key] = pair.Value;
                }

                var executionStatus = executionEvidence.TryGetValue("executionStatus", out var statusValue) ? statusValue as string : "unknown";
                if (string.Equals(executionStatus, "blocked", StringComparison.Ordinal))
                {
                    var errorCode = executionEvidence.TryGetValue("win32Error", out var code) && code is int integer
                        ? "WIN32:" + integer.ToString(System.Globalization.CultureInfo.InvariantCulture)
                        : "EXECUTE:BLOCKED";
                    outcome = CheckOutcome.BlockedByPolicy("Filesystem write/read succeeded, but executing a copied binary from the user temp tree was denied.", evidence, errorCode);
                }
                else if (!string.Equals(executionStatus, "pass", StringComparison.Ordinal))
                {
                    outcome = CheckOutcome.Failed("Filesystem write/read succeeded, but the execute probe did not complete successfully.", evidence, "EXECUTE:FAILED");
                }
                else
                {
                    outcome = CheckOutcome.Passed("Temporary tree creation, binary write/read verification, copied-binary execution and deletion all succeeded.", evidence);
                }
            }
        }
        catch (UnauthorizedAccessException exception)
        {
            evidence["exceptionType"] = exception.GetType().FullName;
            evidence["exceptionMessage"] = exception.Message;
            outcome = CheckOutcome.BlockedByPolicy("Access control denied the filesystem/ACL probe.", evidence, "FS:ACCESS_DENIED");
        }
        catch (IOException exception)
        {
            evidence["exceptionType"] = exception.GetType().FullName;
            evidence["exceptionMessage"] = exception.Message;
            outcome = CheckOutcome.Failed("The filesystem/ACL probe hit an I/O failure.", evidence, "FS:IO_ERROR");
        }
        finally
        {
            if (created)
            {
                try
                {
                    NormalizeAttributesAndDelete(probeRoot);
                }
                catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
                {
                    evidence["cleanupError"] = exception.Message;
                }
            }

            deleted = !Directory.Exists(probeRoot);
            evidence["probeTreeDeleted"] = deleted;
            evidence["noResidue"] = deleted;
        }

        outcome ??= CheckOutcome.Failed("The filesystem/ACL probe ended without producing a result.", evidence, "FS:NO_OUTCOME");
        if (!deleted && outcome.Status is not CheckStatus.Blocked)
        {
            outcome = new CheckOutcome(
                CheckStatus.Fail,
                outcome.Detail + " The probe tree could not be deleted completely.",
                evidence,
                [.. outcome.ErrorCodes ?? [], "FS:CLEANUP_RESIDUE"]);
        }

        return outcome;
    }

    private static async Task<IReadOnlyDictionary<string, object?>> RunExecuteProbeAsync(string probeRoot, CancellationToken cancellationToken)
    {
        var evidence = new Dictionary<string, object?>();
        var systemWhoAmI = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "whoami.exe");
        var copiedExe = Path.Combine(probeRoot, "execute-probe.exe");
        evidence["executeProbeSource"] = systemWhoAmI;
        evidence["executeProbeCopy"] = copiedExe;
        if (!File.Exists(systemWhoAmI))
        {
            evidence["executionStatus"] = "skipped-source-missing";
            return evidence;
        }

        File.Copy(systemWhoAmI, copiedExe, overwrite: false);
        var startInfo = new ProcessStartInfo
        {
            FileName = copiedExe,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        try
        {
            using var process = Process.Start(startInfo);
            if (process is null)
            {
                evidence["executionStatus"] = "failed-start";
                return evidence;
            }

            evidence["executeProbePid"] = process.Id;
            var stdoutTask = process.StandardOutput.ReadToEndAsync(cancellationToken);
            var stderrTask = process.StandardError.ReadToEndAsync(cancellationToken);
            var waitTask = process.WaitForExitAsync(cancellationToken);
            var completed = await Task.WhenAny(waitTask, Task.Delay(TimeSpan.FromSeconds(5), cancellationToken)).ConfigureAwait(false);
            if (!ReferenceEquals(completed, waitTask))
            {
                try
                {
                    process.Kill(entireProcessTree: true);
                }
                catch
                {
                }

                evidence["executionStatus"] = "timeout";
                return evidence;
            }

            await waitTask.ConfigureAwait(false);
            _ = await stdoutTask.ConfigureAwait(false);
            _ = await stderrTask.ConfigureAwait(false);
            evidence["executeProbeExitCode"] = process.ExitCode;
            evidence["executionStatus"] = process.ExitCode == 0 ? "pass" : "failed-exit-code";
        }
        catch (Win32Exception exception)
        {
            evidence["win32Error"] = exception.NativeErrorCode;
            evidence["win32ErrorHex"] = "0x" + unchecked((uint)exception.NativeErrorCode).ToString("X8", System.Globalization.CultureInfo.InvariantCulture);
            evidence["executeStartError"] = exception.Message;
            evidence["executionStatus"] = exception.NativeErrorCode is 5 or 740 or 1223 or 1260 or 1314 ? "blocked" : "failed-start";
        }

        return evidence;
    }

    private static void NormalizeAttributesAndDelete(string root)
    {
        if (!Directory.Exists(root))
        {
            return;
        }

        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            File.SetAttributes(file, FileAttributes.Normal);
        }

        foreach (var directory in Directory.EnumerateDirectories(root, "*", SearchOption.AllDirectories))
        {
            File.SetAttributes(directory, FileAttributes.Normal);
        }

        File.SetAttributes(root, FileAttributes.Normal);
        Directory.Delete(root, recursive: true);
    }
}

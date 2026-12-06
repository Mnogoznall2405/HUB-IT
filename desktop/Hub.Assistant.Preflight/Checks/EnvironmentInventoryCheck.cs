using System.Runtime.InteropServices;
using System.Security.Principal;
using Hub.Assistant.Preflight.Core;
using Hub.Assistant.Preflight.Isolation;
using Microsoft.Win32;

namespace Hub.Assistant.Preflight.Checks;

public sealed class EnvironmentInventoryCheck : IPreflightCheck
{
    public string Id => "environment.inventory";

    public string Name => "Windows environment and policy inventory";

    public Task<CheckOutcome> RunAsync(PreflightRunContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var identity = WindowsIdentity.GetCurrent();
        var principal = new WindowsPrincipal(identity);
        var integritySid = AppContainerTokenVerifier.TryGetCurrentProcessIntegritySid();
        var windowsRegistry = ReadWindowsRegistryEvidence();
        var defenderService = QueryServiceState("WinDefend");
        var appIdService = QueryServiceState("AppIDSvc");
        var appLocker = ReadAppLockerIndicators();
        var wdac = ReadWdacIndicators();

        var policyEvidence = new Dictionary<string, object?>
        {
            ["authoritative"] = false,
            ["warning"] = "Best-effort service/registry indicators only. They do not prove AppLocker/WDAC enforcement or exemption; black-box canaries and event correlation are authoritative.",
            ["appLocker"] = appLocker,
            ["wdac"] = wdac,
            ["appIdService"] = ServiceEvidence(appIdService),
        };

        var evidence = new Dictionary<string, object?>
        {
            ["windows"] = new Dictionary<string, object?>
            {
                ["osDescription"] = RuntimeInformation.OSDescription,
                ["osVersion"] = Environment.OSVersion.Version.ToString(),
                ["osArchitecture"] = RuntimeInformation.OSArchitecture.ToString(),
                ["is64BitOperatingSystem"] = Environment.Is64BitOperatingSystem,
                ["registry"] = windowsRegistry,
            },
            ["identity"] = new Dictionary<string, object?>
            {
                ["user"] = identity.Name,
                ["userSid"] = identity.User?.Value,
                ["isAuthenticated"] = identity.IsAuthenticated,
                ["isSystem"] = identity.IsSystem,
                ["isInAdministratorsRole"] = principal.IsInRole(WindowsBuiltInRole.Administrator),
                ["integritySid"] = integritySid,
                ["integrityLabel"] = IntegrityLabel(integritySid),
            },
            ["paths"] = new Dictionary<string, object?>
            {
                ["machineName"] = Environment.MachineName,
                ["userProfile"] = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ["localApplicationData"] = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                ["applicationData"] = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                ["temp"] = Path.GetTempPath(),
                ["currentDirectory"] = Environment.CurrentDirectory,
                ["outputDirectory"] = context.OutputDirectory,
            },
            ["defender"] = new Dictionary<string, object?>
            {
                ["serviceName"] = "WinDefend",
                ["bestEffort"] = true,
                ["state"] = ServiceEvidence(defenderService),
            },
            ["applicationControlIndicators"] = policyEvidence,
        };

        var applicationControlSignal = HasApplicationControlSignal(appLocker, wdac);
        var detail = applicationControlSignal
            ? "Inventory completed; non-authoritative AppLocker/WDAC indicators are present and require canary/event evidence."
            : "Inventory completed; no definitive AppLocker/WDAC enforcement inference is available from best-effort indicators.";
        var outcome = applicationControlSignal
            ? CheckOutcome.Warning(detail, evidence)
            : CheckOutcome.Passed(detail, evidence);
        return Task.FromResult(outcome);
    }

    private static string IntegrityLabel(string? integritySid)
    {
        return integritySid switch
        {
            "S-1-16-4096" => "low",
            "S-1-16-8192" => "medium",
            "S-1-16-12288" => "high",
            "S-1-16-16384" => "system",
            null => "unknown",
            _ => "other",
        };
    }

    private static bool HasApplicationControlSignal(IReadOnlyDictionary<string, object?> appLocker, IReadOnlyDictionary<string, object?> wdac)
    {
        if (appLocker.TryGetValue("collections", out var collectionsValue) && collectionsValue is IReadOnlyDictionary<string, object?> collections)
        {
            foreach (var value in collections.Values)
            {
                if (value is IReadOnlyDictionary<string, object?> collection
                    && collection.TryGetValue("enforceMode", out var mode)
                    && mode is int integerMode
                    && integerMode is 1 or 2)
                {
                    return true;
                }
            }
        }

        return wdac.TryGetValue("activeCipFileCount", out var countValue) && countValue is int count && count > 0;
    }

    private static IReadOnlyDictionary<string, object?> ReadWindowsRegistryEvidence()
    {
        var evidence = new Dictionary<string, object?>();
        try
        {
            using var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
            if (key is null)
            {
                evidence["available"] = false;
                return evidence;
            }

            evidence["available"] = true;
            foreach (var name in new[] { "ProductName", "DisplayVersion", "CurrentBuild", "CurrentBuildNumber", "UBR", "EditionID", "InstallationType" })
            {
                evidence[name] = key.GetValue(name)?.ToString();
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            evidence["available"] = false;
            evidence["error"] = exception.Message;
        }

        return evidence;
    }

    private static IReadOnlyDictionary<string, object?> ReadAppLockerIndicators()
    {
        var evidence = new Dictionary<string, object?>
        {
            ["authoritative"] = false,
        };
        try
        {
            using var root = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Policies\Microsoft\Windows\SrpV2");
            evidence["policyKeyPresent"] = root is not null;
            var collections = new Dictionary<string, object?>();
            if (root is not null)
            {
                foreach (var collectionName in root.GetSubKeyNames())
                {
                    using var collectionKey = root.OpenSubKey(collectionName);
                    if (collectionKey is null)
                    {
                        continue;
                    }

                    var valueNames = collectionKey.GetValueNames();
                    collections[collectionName] = new Dictionary<string, object?>
                    {
                        ["enforceMode"] = collectionKey.GetValue("EnforcementMode") as int?,
                        ["ruleValueCount"] = valueNames.Count(name => !string.Equals(name, "EnforcementMode", StringComparison.OrdinalIgnoreCase)),
                    };
                }
            }

            evidence["collections"] = collections;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            evidence["error"] = exception.Message;
        }

        return evidence;
    }

    private static IReadOnlyDictionary<string, object?> ReadWdacIndicators()
    {
        var evidence = new Dictionary<string, object?>
        {
            ["authoritative"] = false,
        };
        try
        {
            using var policyKey = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\CI\Policy");
            evidence["ciPolicyKeyPresent"] = policyKey is not null;
            evidence["ciPolicyValueCount"] = policyKey?.ValueCount ?? 0;
            evidence["ciPolicySubKeyCount"] = policyKey?.SubKeyCount ?? 0;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            evidence["ciPolicyReadError"] = exception.Message;
        }

        try
        {
            var activeDirectory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "CodeIntegrity", "CiPolicies", "Active");
            evidence["activeCipDirectory"] = activeDirectory;
            evidence["activeCipFileCount"] = Directory.Exists(activeDirectory)
                ? Directory.EnumerateFiles(activeDirectory, "*.cip", SearchOption.TopDirectoryOnly).Count()
                : 0;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            evidence["activeCipReadError"] = exception.Message;
        }

        try
        {
            using var deviceGuard = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\DeviceGuard");
            evidence["deviceGuardKeyPresent"] = deviceGuard is not null;
            if (deviceGuard is not null)
            {
                var values = new Dictionary<string, object?>();
                foreach (var name in new[] { "EnableVirtualizationBasedSecurity", "RequirePlatformSecurityFeatures", "HVCIMATRequired", "RequireMicrosoftSignedBootChain" })
                {
                    values[name] = deviceGuard.GetValue(name) as int?;
                }

                evidence["deviceGuardValues"] = values;
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            evidence["deviceGuardReadError"] = exception.Message;
        }

        return evidence;
    }

    private static IReadOnlyDictionary<string, object?> ServiceEvidence(ServiceQueryResult result)
    {
        var evidence = new Dictionary<string, object?>
        {
            ["queried"] = result.Queried,
            ["state"] = result.State,
        };
        if (result.Win32Error.HasValue)
        {
            evidence["win32Error"] = result.Win32Error.Value;
        }

        if (!string.IsNullOrWhiteSpace(result.Error))
        {
            evidence["error"] = result.Error;
        }

        return evidence;
    }

    private static ServiceQueryResult QueryServiceState(string serviceName)
    {
        var manager = IntPtr.Zero;
        var service = IntPtr.Zero;
        try
        {
            manager = OpenSCManagerW(null, null, 0x0001); // SC_MANAGER_CONNECT
            if (manager == IntPtr.Zero)
            {
                var error = Marshal.GetLastWin32Error();
                return new ServiceQueryResult(false, "unknown", error, "OpenSCManager failed.");
            }

            service = OpenServiceW(manager, serviceName, 0x0004); // SERVICE_QUERY_STATUS
            if (service == IntPtr.Zero)
            {
                var error = Marshal.GetLastWin32Error();
                return new ServiceQueryResult(false, "unknown", error, "OpenService failed.");
            }

            if (!QueryServiceStatus(service, out var status))
            {
                var error = Marshal.GetLastWin32Error();
                return new ServiceQueryResult(false, "unknown", error, "QueryServiceStatus failed.");
            }

            return new ServiceQueryResult(true, ServiceStateName(status.dwCurrentState), null, null);
        }
        finally
        {
            if (service != IntPtr.Zero)
            {
                _ = CloseServiceHandle(service);
            }

            if (manager != IntPtr.Zero)
            {
                _ = CloseServiceHandle(manager);
            }
        }
    }

    private static string ServiceStateName(uint state)
    {
        return state switch
        {
            1 => "stopped",
            2 => "start-pending",
            3 => "stop-pending",
            4 => "running",
            5 => "continue-pending",
            6 => "pause-pending",
            7 => "paused",
            _ => "unknown-" + state.ToString(System.Globalization.CultureInfo.InvariantCulture),
        };
    }

    private sealed record ServiceQueryResult(bool Queried, string State, int? Win32Error, string? Error);

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceStatus
    {
        internal uint dwServiceType;
        internal uint dwCurrentState;
        internal uint dwControlsAccepted;
        internal uint dwWin32ExitCode;
        internal uint dwServiceSpecificExitCode;
        internal uint dwCheckPoint;
        internal uint dwWaitHint;
    }

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenSCManagerW(string? machineName, string? databaseName, uint desiredAccess);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenServiceW(IntPtr scmHandle, string serviceName, uint desiredAccess);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceStatus(IntPtr serviceHandle, out ServiceStatus serviceStatus);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseServiceHandle(IntPtr serviceHandle);
}

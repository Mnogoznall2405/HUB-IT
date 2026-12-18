using System.Diagnostics;
using System.Text.Json;
using Microsoft.Win32;
using Hub.Agent.Core.Configuration;
using Hub.Agent.Core.Support;
using Query = System.Func<string, string, System.Collections.Generic.List<System.Collections.Generic.Dictionary<string, object?>>>;

namespace Hub.Agent.Core.Inventory.Collectors;

internal sealed class SecurityTimings
{
    private readonly Dictionary<string, long> _elapsed = new();
    private string? _current;
    private long _started;

    internal T Measure<T>(string name, Func<T> read)
    {
        lock (_elapsed)
        {
            _current = name;
            _started = Stopwatch.GetTimestamp();
        }

        try
        {
            return read();
        }
        finally
        {
            lock (_elapsed)
            {
                _elapsed[name] = (long)Stopwatch.GetElapsedTime(_started).TotalMilliseconds;
                _current = null;
            }
        }
    }

    internal void CopyTo(Dictionary<string, object?> runtime)
    {
        lock (_elapsed)
        {
            var snapshot = new Dictionary<string, long>(_elapsed);
            if (_current is not null)
            {
                snapshot[_current] = (long)Stopwatch.GetElapsedTime(_started).TotalMilliseconds;
                runtime["security_pending"] = _current;
            }

            if (snapshot.Count != 0)
            {
                runtime["security_ms"] = snapshot;
            }
        }
    }
}

/// <summary>Antivirus, BitLocker, firewall, Defender, RDP, local admins, Secure Boot and TPM.</summary>
public static class SecurityCollector
{
    private static readonly Dictionary<long, string> ProtectionStatusNames = new()
    {
        [0] = "Off",
        [1] = "On",
        [2] = "Unknown",
    };

    private static readonly Dictionary<long, string> ConversionStatusNames = new()
    {
        [0] = "FullyDecrypted",
        [1] = "FullyEncrypted",
        [2] = "EncryptionInProgress",
        [3] = "DecryptionInProgress",
        [4] = "EncryptionPaused",
        [5] = "DecryptionPaused",
    };

    public static Dictionary<string, object?> Collect(AgentConfig config)
        => Collect(config, new SecurityTimings(), Wmi.Query, ReadMembership);

    internal static Dictionary<string, object?> Collect(AgentConfig config, SecurityTimings timings)
        => Collect(config, timings, Wmi.Query, ReadMembership);

    internal static Dictionary<string, object?> Collect(
        AgentConfig config,
        SecurityTimings timings,
        Query query,
        Func<int, (int ExitCode, string Stdout, string Stderr)> readMembership)
        => Collect(config, timings, query, readMembership, TryReadDword);

    internal static Dictionary<string, object?> Collect(
        AgentConfig config,
        SecurityTimings timings,
        Query query,
        Func<int, (int ExitCode, string Stdout, string Stderr)> readMembership,
        Func<RegistryHive, string, string, long?> readDword)
    {
        var antivirus = timings.Measure("antivirus", () => Antivirus(query));
        var volumes = timings.Measure("bitlocker", () => query(
            Wmi.VolumeEncryption,
            "SELECT DriveLetter,ProtectionStatus,ConversionStatus FROM Win32_EncryptableVolume"));
        var security = new Dictionary<string, object?>
        {
            ["antivirus"] = antivirus,
            ["bitlocker"] = SystemDriveBitLocker(volumes),
        };

        if (!config.SecurityPostureEnabled)
        {
            return security;
        }

        foreach (var (key, value) in Posture(
                     volumes,
                     timings,
                     query,
                     () => LocalAdmins(readMembership(Math.Clamp(config.RunCommandTimeoutSec, 1, 6))),
                     readDword))
        {
            security[key] = value;
        }

        return security;
    }

    private static List<Dictionary<string, object?>> Antivirus(Query query)
    {
        var items = new List<Dictionary<string, object?>>();
        foreach (var row in query(Wmi.SecurityCenter2, "SELECT displayName,productState FROM AntiVirusProduct"))
        {
            items.Add(new Dictionary<string, object?>
            {
                ["display_name"] = Wmi.Str(row, "displayName"),
                ["product_state"] = Wmi.Str(row, "productState"),
            });
        }

        return items;
    }

    private static Dictionary<string, object?> SystemDriveBitLocker(List<Dictionary<string, object?>> volumes)
    {
        var result = new Dictionary<string, object?>
        {
            ["system_drive_protection"] = "unknown",
            ["system_drive_status"] = string.Empty,
        };

        var volume = volumes.FirstOrDefault(row =>
            string.Equals(Text.Sanitize(Wmi.Str(row, "DriveLetter")), "C:", StringComparison.OrdinalIgnoreCase));
        if (volume is null)
        {
            return result;
        }

        var protection = Wmi.Long(volume, "ProtectionStatus") ?? 2;
        result["system_drive_protection"] = ProtectionStatusNames.TryGetValue(protection, out var protectionName) ? protectionName : "unknown";
        var conversion = Wmi.Long(volume, "ConversionStatus");
        result["system_drive_status"] = conversion is { } value && ConversionStatusNames.TryGetValue(value, out var conversionName)
            ? conversionName
            : string.Empty;
        return result;
    }

    private static Dictionary<string, object?> Posture(
        List<Dictionary<string, object?>> volumes,
        SecurityTimings timings,
        Query query,
        Func<List<string>> localAdmins,
        Func<RegistryHive, string, string, long?> readDword)
    {
        var posture = new Dictionary<string, object?>();

        var firewall = timings.Measure("firewall", () => query(Wmi.StandardCimv2, "SELECT Name,Enabled FROM MSFT_NetFirewallProfile"));
        if (firewall.Count > 0)
        {
            posture["firewall"] = firewall
                .Select(row => new Dictionary<string, object?>
                {
                    ["name"] = Wmi.Str(row, "Name"),
                    ["enabled"] = Wmi.Long(row, "Enabled") is 1,
                })
                .ToList();
        }
        else
        {
            var fallback = FirewallFromRegistry(readDword);
            if (fallback.Count > 0)
            {
                posture["firewall"] = fallback;
            }
        }

        var defender = timings.Measure("defender", () => query(
            Wmi.Defender,
            "SELECT RealTimeProtectionEnabled,AntivirusSignatureLastUpdated,AntivirusSignatureVersion FROM MSFT_MpComputerStatus"));
        if (defender.Count > 0)
        {
            var row = defender[0];
            var updated = Wmi.Date(row, "AntivirusSignatureLastUpdated");
            if (updated is not null)
            {
                posture["defender"] = new Dictionary<string, object?>
                {
                    ["realtime"] = Wmi.BoolOr(row, "RealTimeProtectionEnabled", false),
                    ["signature_updated"] = updated.Value.ToString("yyyy-MM-ddTHH:mm:ss"),
                    ["signature_version"] = Wmi.Str(row, "AntivirusSignatureVersion"),
                };
            }
        }

        if (readDword(RegistryHive.LocalMachine, @"SYSTEM\CurrentControlSet\Control\Terminal Server", "fDenyTSConnections") is { } deny)
        {
            posture["rdp_enabled"] = deny == 0;
        }

        posture["local_admins"] = timings.Measure("local_admins", localAdmins);

        if (readDword(RegistryHive.LocalMachine, @"SYSTEM\CurrentControlSet\Control\SecureBoot\State", "UEFISecureBootEnabled") is { } secureBoot)
        {
            posture["secure_boot"] = secureBoot == 1;
        }

        var tpm = timings.Measure("tpm", () => query(Wmi.Tpm, "SELECT IsPresent,IsEnabled_InitialValue,IsActivated_InitialValue FROM Win32_Tpm"));
        if (tpm.Count > 0)
        {
            var row = tpm[0];
            posture["tpm"] = new Dictionary<string, object?>
            {
                ["present"] = Wmi.BoolOr(row, "IsPresent", false),
                ["ready"] = Wmi.BoolOr(row, "IsEnabled_InitialValue", false) && Wmi.BoolOr(row, "IsActivated_InitialValue", false),
            };
        }
        else
        {
            // No Win32_Tpm instance means the platform exposes no TPM; Get-Tpm
            // reports the same pair on such machines.
            posture["tpm"] = new Dictionary<string, object?>
            {
                ["present"] = false,
                ["ready"] = false,
            };
        }

        if (volumes.Count > 0)
        {
            posture["bitlocker_volumes"] = volumes
                .Select(row =>
                {
                    var mount = Text.Sanitize(Wmi.Str(row, "DriveLetter"));
                    if (mount.Length == 2 && mount[1] == ':')
                    {
                        mount += "\\";
                    }

                    var protection = Wmi.Long(row, "ProtectionStatus") ?? 2;
                    var conversion = Wmi.Long(row, "ConversionStatus") ?? 2;
                    return new Dictionary<string, object?>
                    {
                        ["mount"] = mount,
                        ["protection"] = ProtectionStatusNames.TryGetValue(protection, out var protectionName) ? protectionName : "Unknown",
                        ["status"] = ConversionStatusNames.TryGetValue(conversion, out var conversionName) ? conversionName : string.Empty,
                    };
                })
                .ToList();
        }

        return posture;
    }

    private static List<Dictionary<string, object?>> FirewallFromRegistry(Func<RegistryHive, string, string, long?> readDword)
    {
        var result = new List<Dictionary<string, object?>>();
        var profiles = new (string Name, string Path)[]
        {
            ("Domain", @"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\DomainProfile"),
            ("Private", @"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\StandardProfile"),
            ("Public", @"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\PublicProfile"),
        };

        foreach (var (name, path) in profiles)
        {
            if (readDword(RegistryHive.LocalMachine, path, "EnableFirewall") is not { } enabled)
            {
                continue;
            }

            result.Add(new Dictionary<string, object?>
            {
                ["name"] = name,
                ["enabled"] = enabled != 0,
            });
        }

        return result;
    }

    private static (int ExitCode, string Stdout, string Stderr) ReadMembership(int seconds)
    {
        const string command = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; " +
            "$names=@(Microsoft.PowerShell.LocalAccounts\\Get-LocalGroupMember -SID S-1-5-32-544 | ForEach-Object { [string]$_.Name }); " +
            "ConvertTo-Json -InputObject $names -Compress";
        var shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
        return ProcessRunner.RunResult(shell, new[] { "-NoProfile", "-NonInteractive", "-Command", command }, seconds);
    }

    private static List<string> LocalAdmins((int ExitCode, string Stdout, string Stderr) result)
    {
        if (result.ExitCode != 0 && result.Stderr == "timeout")
        {
            throw new TimeoutException();
        }

        if (result.ExitCode != 0 || string.IsNullOrWhiteSpace(result.Stdout))
        {
            throw new InvalidDataException();
        }

        var names = JsonSerializer.Deserialize<string[]>(result.Stdout.TrimStart('\uFEFF'));
        if (names is null || names.Any(string.IsNullOrWhiteSpace))
        {
            throw new InvalidDataException();
        }

        return names.Select(name => name.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(value => value, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    private static long? TryReadDword(RegistryHive hive, string path, string name)
    {
        try
        {
            using var baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Registry64);
            using var key = baseKey.OpenSubKey(path);
            if (key?.GetValue(name) is int value)
            {
                return value;
            }
        }
        catch (Exception)
        {
            // best effort
        }

        return null;
    }
}

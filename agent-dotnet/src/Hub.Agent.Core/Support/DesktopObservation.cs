using Microsoft.Win32;

namespace Hub.Agent.Core.Support;

internal static class DesktopObservation
{
    internal static Dictionary<string, object?> Read() => Observe(view =>
    {
        using var hive = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view);
        using var key = hive.OpenSubKey(@"Software\HUB-IT\Desktop", false);
        return key is null ? null : key.GetValue("InstallerVersion", "", RegistryValueOptions.DoNotExpandEnvironmentNames) as string ?? "";
    }, DateTimeOffset.UtcNow.ToUnixTimeSeconds());

    internal static Dictionary<string, object?> Observe(Func<RegistryView, string?> lookup, long now)
    {
        var unknown = false;
        Version? best = null;
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            try
            {
                var raw = lookup(view)?.Trim();
                if (raw is null) continue;
                if (!Version.TryParse(raw, out var value) || value.Build < 0 || raw.Length > 23)
                {
                    unknown = true;
                    continue;
                }
                if (best is null || value.CompareTo(best) > 0) best = value;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.SecurityException or PlatformNotSupportedException)
            {
                unknown = true;
            }
        }
        return new()
        {
            ["checked_at"] = now,
            ["state"] = unknown ? "unknown" : best is null ? "not_registered" : "installed",
            ["version"] = unknown ? null : best?.ToString(),
        };
    }
}

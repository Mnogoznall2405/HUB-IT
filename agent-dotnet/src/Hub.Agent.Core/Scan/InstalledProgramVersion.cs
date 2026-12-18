using Microsoft.Win32;

namespace Hub.Agent.Core.Scan;

internal static class InstalledProgramVersion
{
    private const string UninstallKeyPath = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";

    internal static string Read(string displayName)
    {
        var needle = (displayName ?? string.Empty).Trim();
        if (needle.Length == 0)
        {
            return string.Empty;
        }

        var best = string.Empty;
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            try
            {
                using var baseKey = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view);
                using var uninstall = baseKey.OpenSubKey(UninstallKeyPath, writable: false);
                if (uninstall is null)
                {
                    continue;
                }

                foreach (var subkeyName in uninstall.GetSubKeyNames())
                {
                    try
                    {
                        using var item = uninstall.OpenSubKey(subkeyName, writable: false);
                        if (item is null)
                        {
                            continue;
                        }

                        var name = item.GetValue("DisplayName") as string;
                        if (string.IsNullOrWhiteSpace(name) || !name.StartsWith(needle, StringComparison.OrdinalIgnoreCase))
                        {
                            continue;
                        }

                        var version = (item.GetValue("DisplayVersion") as string ?? string.Empty).Trim();
                        if (version.Length > 0 && Compare(version, best) > 0)
                        {
                            best = version;
                        }
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.SecurityException)
                    {
                        // inaccessible uninstall rows are not evidence
                    }
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.SecurityException)
            {
                // this registry view is unavailable
            }
        }

        return best;
    }

    internal static int Compare(string left, string right)
    {
        var leftParts = NumericParts(left);
        var rightParts = NumericParts(right);
        var count = Math.Min(leftParts.Length, rightParts.Length);
        for (var index = 0; index < count; index++)
        {
            var comparison = CompareNumeric(leftParts[index], rightParts[index]);
            if (comparison != 0)
            {
                return comparison;
            }
        }

        return leftParts.Length.CompareTo(rightParts.Length);
    }

    private static string[] NumericParts(string value)
        => (value ?? string.Empty)
            .Split(new[] { '.', '-' }, StringSplitOptions.None)
            .Select(part => new string(part.Where(char.IsDigit).ToArray()))
            .ToArray();

    private static int CompareNumeric(string left, string right)
    {
        var normalizedLeft = left.TrimStart('0');
        var normalizedRight = right.TrimStart('0');
        if (normalizedLeft.Length != normalizedRight.Length)
        {
            return normalizedLeft.Length.CompareTo(normalizedRight.Length);
        }

        return string.CompareOrdinal(normalizedLeft, normalizedRight);
    }
}
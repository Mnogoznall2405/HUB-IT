using System.Diagnostics;
using System.Reflection.PortableExecutable;
using System.Text;
using System.Text.Json.Serialization;

namespace Hub.Agent.Core.Inventory.Collectors;

internal static class PortableSoftwareCollector
{
    internal sealed record ProgramInfo(
        [property: JsonPropertyName("display_name")] string Name,
        [property: JsonPropertyName("display_version")] string Version,
        [property: JsonPropertyName("publisher")] string Publisher);

    internal sealed record Snapshot(
        [property: JsonPropertyName("items")] IReadOnlyList<ProgramInfo> Items,
        [property: JsonPropertyName("truncated")] bool Truncated);

    private const int MaxSources = 32;
    private const int MaxEntries = 2048;
    private const int MaxPrograms = 256;

    public static Snapshot Collect(string sources)
    {
        var programs = new Dictionary<(string Name, string Version, string Publisher), ProgramInfo>();
        var paths = sources.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.OrdinalIgnoreCase).Take(MaxSources + 1).ToList();
        var visited = 0;
        var truncated = paths.Count > MaxSources;

        foreach (var source in paths.Take(MaxSources))
        {
            if (visited > MaxEntries || (truncated && programs.Count == MaxPrograms)) break;
            try
            {
                var path = Environment.ExpandEnvironmentVariables(source);
                if (!IsLocalPath(path)) continue;
                path = Path.GetFullPath(path);
                if (!Directory.Exists(path))
                {
                    if (path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                        Add(ReadExecutable(path));
                    continue;
                }

                if (ReadPackage(path) is { } package)
                {
                    Add(package);
                    continue;
                }

                foreach (var entry in new DirectoryInfo(path).EnumerateFileSystemInfos("*", new EnumerationOptions
                         { IgnoreInaccessible = true, AttributesToSkip = FileAttributes.ReparsePoint }))
                {
                    if (truncated && programs.Count == MaxPrograms) break;
                    if (++visited > MaxEntries)
                    {
                        truncated = true;
                        break;
                    }
                    if (entry is DirectoryInfo child) Add(ReadPackage(child.FullName, child.Name));
                    else if (entry.Extension.Equals(".exe", StringComparison.OrdinalIgnoreCase)) Add(ReadExecutable(entry.FullName));
                }
            }
            catch (Exception ex) when (IsUnreadable(ex))
            {
                // A missing source (e.g. a removed USB drive) must not hide installed software.
            }
        }

        return new Snapshot(programs.Values.OrderBy(p => p.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(p => p.Version, StringComparer.Ordinal).ThenBy(p => p.Publisher, StringComparer.Ordinal).ToList(), truncated);

        void Add(ProgramInfo? program)
        {
            if (program is null) return;
            var key = (program.Name.ToUpperInvariant(), program.Version, program.Publisher.ToUpperInvariant());
            if (programs.Count < MaxPrograms) programs.TryAdd(key, program);
            else if (!programs.ContainsKey(key)) truncated = true;
        }
    }

    private static ProgramInfo? ReadPackage(string directory, string? folderName = null)
    {
        try
        {
            var manifest = Path.Combine(directory, "App", "AppInfo", "appinfo.ini");
            try
            {
                if (!IsLocalPath(manifest)) return null;
            }
            catch (IOException ex) when (folderName is not null && (ex is FileNotFoundException or DirectoryNotFoundException))
            {
                // Only a missing manifest permits a loose launcher, not a broken or unreadable package.
                return ReadFolderLauncher(directory, folderName);
            }
            using var file = File.OpenRead(manifest);
            if (file.Length is 0 or > 65536) return null;
            using var reader = new StreamReader(file, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
            var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var section = string.Empty;
            while (reader.ReadLine() is { } line)
            {
                line = line.Trim();
                var equals = line.IndexOf('=');
                if (line.StartsWith('[') && line.EndsWith(']')) section = line[1..^1].Trim();
                else if (!line.StartsWith(';') && !line.StartsWith('#') && equals > 0)
                    values[$"{section}.{line[..equals].Trim()}"] = line[(equals + 1)..].Trim();
            }

            if (!string.Equals(values.GetValueOrDefault("Format.Type"), "PortableApps.comFormat", StringComparison.OrdinalIgnoreCase)
                || Clean(values.GetValueOrDefault("Details.Name")) is not { Length: > 0 } name) return null;
            var launcher = values.GetValueOrDefault("Control.Start");
            if (string.IsNullOrEmpty(launcher)) launcher = values.GetValueOrDefault("Details.AppID") + ".exe";
            if (launcher == ".exe" || Path.GetFileName(launcher) != launcher
                || !IsLocalPath(Path.Combine(directory, launcher)) || !File.Exists(Path.Combine(directory, launcher))) return null;
            var version = Clean(values.GetValueOrDefault("Version.DisplayVersion"));
            return new ProgramInfo(name, version.Length > 0 ? version : Clean(values.GetValueOrDefault("Version.PackageVersion")),
                Clean(values.GetValueOrDefault("Details.Publisher")));
        }
        catch (Exception ex) when (IsUnreadable(ex))
        {
            return null;
        }
    }

    private static ProgramInfo? ReadFolderLauncher(string directory, string folderName)
    {
        // Probe at most two names; never walk inside an application's directory.
        var stem = folderName;
        var separator = folderName.LastIndexOfAny([' ', '-', '_']);
        if (separator > 0)
        {
            var suffix = folderName.AsSpan(separator + 1);
            if (!suffix.IsEmpty && suffix[0] is 'v' or 'V') suffix = suffix[1..];
            if (Version.TryParse(suffix, out _)) stem = folderName[..separator].TrimEnd();
        }
        if (stem.ToUpperInvariant() is "SETUP" or "INSTALL" or "INSTALLER" or "UNINSTALL" or "UPDATER" or "UPDATE" or "HELPER")
            return null;

        var path = Path.Combine(directory, folderName + ".exe");
        if (stem != folderName && !File.Exists(path)) path = Path.Combine(directory, stem + ".exe");
        return File.Exists(path) && IsLocalPath(path) ? ReadExecutable(path) : null;
    }

    private static ProgramInfo? ReadExecutable(string path)
    {
        try
        {
            using var file = File.OpenRead(path);
            using var pe = new PEReader(file);
            if (pe.PEHeaders.PEHeader is null || pe.PEHeaders.IsDll) return null;
            var info = FileVersionInfo.GetVersionInfo(path);
            var name = Clean(info.ProductName);
            var version = Clean(info.ProductVersion);
            return new ProgramInfo(name.Length > 0 ? name : Clean(Path.GetFileNameWithoutExtension(path)),
                version.Length > 0 ? version : Clean(info.FileVersion), Clean(info.CompanyName));
        }
        catch (Exception ex) when (IsUnreadable(ex))
        {
            return null;
        }
    }

    private static bool IsLocalPath(string path)
    {
        if (!Path.IsPathFullyQualified(path) || path.Length < 4 || !char.IsAsciiLetter(path[0])
            || path[1] != ':' || path[2..].Contains(':')) return false;
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        var root = Path.GetPathRoot(full)!;
        if (full.Length <= root.Length || new DriveInfo(root).DriveType is not (DriveType.Fixed or DriveType.Removable)) return false;
        var current = root;
        foreach (var part in full[root.Length..].Split(Path.DirectorySeparatorChar))
        {
            current = Path.Combine(current, part);
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) return false;
        }
        return true;
    }

    private static bool IsUnreadable(Exception ex) =>
        ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException or BadImageFormatException
            or System.ComponentModel.Win32Exception or System.Security.SecurityException;

    private static string Clean(string? value) => new((value ?? string.Empty).Trim().Where(c => !char.IsControl(c)).Take(200).ToArray());
}

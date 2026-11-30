using System.ComponentModel;
using System.Text;

namespace Hub.AgentIsolation;

/// <summary>
/// Broker-side read-only accessor for files produced in an untrusted isolated workspace.
/// It rejects reparse-point path components and verifies the final opened object path before exposure.
/// </summary>
public sealed class IsolatedWorkspaceOutputAccess
{
    private readonly string _workspaceRoot;

    internal IsolatedWorkspaceOutputAccess(string workspaceRoot)
    {
        if (!Path.IsPathFullyQualified(workspaceRoot))
        {
            throw new ArgumentException("Workspace root must be fully qualified.", nameof(workspaceRoot));
        }

        _workspaceRoot = Path.GetFullPath(workspaceRoot).TrimEnd(Path.DirectorySeparatorChar);
    }

    public IReadOnlyList<string> EnumerateFiles()
    {
        var results = new List<string>();
        var pending = new Stack<string>();
        pending.Push(_workspaceRoot);
        while (pending.Count > 0)
        {
            var directory = pending.Pop();
            foreach (var file in Directory.EnumerateFiles(directory))
            {
                if (!IsReparsePoint(file))
                {
                    results.Add(Path.GetRelativePath(_workspaceRoot, file));
                }
            }

            foreach (var child in Directory.EnumerateDirectories(directory))
            {
                if (!IsReparsePoint(child))
                {
                    pending.Push(child);
                }
            }
        }

        results.Sort(StringComparer.Ordinal);
        return results;
    }

    public FileStream OpenFileRead(string relativePath)
    {
        var fullPath = ValidateAndCombine(relativePath);
        ValidateNoReparseComponents(fullPath);
        var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        try
        {
            ValidateOpenedFileInsideWorkspace(stream);
            ValidateNoReparseComponents(fullPath);
            return stream;
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    public byte[] ReadAllBytes(string relativePath, long maximumBytes)
    {
        if (maximumBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maximumBytes));
        }

        using var stream = OpenFileRead(relativePath);
        if (stream.Length > maximumBytes)
        {
            throw new InvalidDataException("Workspace output exceeds the configured byte limit.");
        }

        using var memory = new MemoryStream();
        var remaining = maximumBytes + 1;
        var buffer = new byte[81920];
        while (remaining > 0)
        {
            var read = stream.Read(buffer, 0, (int)Math.Min(buffer.Length, remaining));
            if (read == 0)
            {
                break;
            }

            memory.Write(buffer, 0, read);
            remaining -= read;
        }

        if (stream.Position > maximumBytes)
        {
            throw new InvalidDataException("Workspace output exceeds the configured byte limit.");
        }

        return memory.ToArray();
    }

    private string ValidateAndCombine(string relativePath)
    {
        if (string.IsNullOrWhiteSpace(relativePath)
            || relativePath.IndexOf('\0') >= 0
            || Path.IsPathRooted(relativePath)
            || relativePath.Contains(':', StringComparison.Ordinal)
            || relativePath.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Contains("..", StringComparer.Ordinal))
        {
            throw new ArgumentException("Workspace output path must be a relative path inside the workspace.", nameof(relativePath));
        }

        var fullPath = Path.GetFullPath(Path.Combine(_workspaceRoot, relativePath));
        if (!IsWithinDirectory(fullPath, _workspaceRoot))
        {
            throw new ArgumentException("Workspace output path escapes the workspace root.", nameof(relativePath));
        }

        return fullPath;
    }

    private void ValidateNoReparseComponents(string fullPath)
    {
        var rootLength = _workspaceRoot.Length;
        var remainder = fullPath[rootLength..].TrimStart(Path.DirectorySeparatorChar);
        if (string.IsNullOrEmpty(remainder))
        {
            throw new ArgumentException("The workspace root itself is not a readable output file.");
        }

        var current = _workspaceRoot;
        foreach (var component in remainder.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, component);
            if (IsReparsePoint(current))
            {
                throw new UnsafeWorkspaceOutputException($"Workspace output path contains a reparse-point component: {component}");
            }
        }
    }

    private void ValidateOpenedFileInsideWorkspace(FileStream stream)
    {
        var capacity = 1024;
        for (;;)
        {
            var builder = new StringBuilder(capacity);
            var length = NativeMethods.GetFinalPathNameByHandle(stream.SafeFileHandle, builder, (uint)capacity, 0);
            if (length == 0)
            {
                throw new Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error(), "GetFinalPathNameByHandle failed for a workspace output.");
            }

            if (length >= capacity)
            {
                capacity = checked(capacity * 2);
                if (capacity > 32768)
                {
                    throw new InvalidOperationException("Workspace output final path is unreasonably long.");
                }

                continue;
            }

            var finalPath = NormalizeFinalPath(builder.ToString());
            if (!IsWithinDirectory(finalPath, _workspaceRoot))
            {
                throw new UnsafeWorkspaceOutputException("Workspace output resolved outside the isolated workspace.");
            }

            return;
        }
    }

    private static string NormalizeFinalPath(string path)
    {
        const string extendedPrefix = @"\\?\";
        const string uncExtendedPrefix = @"\\?\UNC\";
        if (path.StartsWith(uncExtendedPrefix, StringComparison.OrdinalIgnoreCase))
        {
            return @"\\" + path[uncExtendedPrefix.Length..];
        }

        if (path.StartsWith(extendedPrefix, StringComparison.OrdinalIgnoreCase))
        {
            return path[extendedPrefix.Length..];
        }

        return path;
    }

    private static bool IsWithinDirectory(string path, string directory)
    {
        var fullPath = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        var directoryWithoutSeparator = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar);
        var fullDirectory = directoryWithoutSeparator + Path.DirectorySeparatorChar;
        return fullPath.StartsWith(fullDirectory, StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsReparsePoint(string path)
    {
        try
        {
            return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
        }
        catch (FileNotFoundException)
        {
            return false;
        }
        catch (DirectoryNotFoundException)
        {
            return false;
        }
    }
}

public sealed class UnsafeWorkspaceOutputException : IOException
{
    public UnsafeWorkspaceOutputException(string message)
        : base(message)
    {
    }
}

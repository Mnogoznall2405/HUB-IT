namespace Hub.AgentIsolation;

/// <summary>
/// Type-state token proving that a runtime tree was sealed for one AppContainer session.
/// Executable paths accepted by the isolated-process launcher must be resolved through this token.
/// </summary>
public sealed class IsolatedRuntime
{
    internal IsolatedRuntime(string rootPath, AppContainerSession appContainer)
    {
        RootPath = rootPath;
        AppContainer = appContainer;
    }

    public string RootPath { get; }
    internal AppContainerSession AppContainer { get; }

    public IsolatedRuntimeExecutable GetExecutable(string relativePath)
    {
        if (string.IsNullOrWhiteSpace(relativePath))
        {
            throw new ArgumentException("A runtime-relative executable path is required.", nameof(relativePath));
        }

        if (relativePath.IndexOf('\0') >= 0 || Path.IsPathRooted(relativePath) || relativePath.Contains(':', StringComparison.Ordinal))
        {
            throw new ArgumentException("Executable path must be relative to the sealed runtime root.", nameof(relativePath));
        }

        if (relativePath.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Contains("..", StringComparer.Ordinal))
        {
            throw new ArgumentException("Executable path must not contain parent traversal segments.", nameof(relativePath));
        }

        var fullPath = Path.GetFullPath(Path.Combine(RootPath, relativePath));
        if (!IsWithinDirectory(fullPath, RootPath))
        {
            throw new ArgumentException("Executable path escapes the sealed runtime root.", nameof(relativePath));
        }

        if (!File.Exists(fullPath))
        {
            throw new FileNotFoundException("Isolated executable does not exist inside the sealed runtime.", fullPath);
        }

        return new IsolatedRuntimeExecutable(this, fullPath);
    }

    private static bool IsWithinDirectory(string path, string directory)
    {
        var fullPath = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        var directoryWithoutSeparator = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar);
        var fullDirectory = directoryWithoutSeparator + Path.DirectorySeparatorChar;
        return string.Equals(fullPath, directoryWithoutSeparator, StringComparison.Ordinal)
            || fullPath.StartsWith(fullDirectory, StringComparison.Ordinal);
    }
}

public readonly struct IsolatedRuntimeExecutable
{
    internal IsolatedRuntimeExecutable(IsolatedRuntime runtime, string fullPath)
    {
        Runtime = runtime;
        FullPath = fullPath;
    }

    internal IsolatedRuntime? Runtime { get; }
    internal string? FullPath { get; }
}

namespace Hub.AgentTools.Workspace;

/// <summary>
/// Resolves model-supplied document names inside one broker-owned workspace.
/// The workspace is the filesystem boundary for this process: inputs are relative
/// document names, never host paths selected by the model.
/// </summary>
public sealed class AgentWorkspace : IDisposable
{
    public const long DefaultMaxFileBytes = 64L * 1024 * 1024;
    public const long DefaultMaxWorkspaceBytes = 256L * 1024 * 1024;
    public const int DefaultMaxFileCount = 256;
    private const int MaxRelativePathLength = 240;
    private const string OwnershipLockFileName = ".hub-agenttools.owner";
    private static readonly char[] ForbiddenCharacters = ['<', '>', '"', '|', '?', '*', ':'];
    private static readonly IReadOnlySet<string> ReservedDeviceNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL", "CLOCK$",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    };

    private readonly string _rootPath;
    private readonly FileStream _ownershipLock;
    private readonly SemaphoreSlim _writeLock = new(1, 1);

    public AgentWorkspace(
        string rootPath,
        long maxFileBytes = DefaultMaxFileBytes,
        long maxWorkspaceBytes = DefaultMaxWorkspaceBytes,
        int maxFileCount = DefaultMaxFileCount)
    {
        if (string.IsNullOrWhiteSpace(rootPath))
        {
            throw new WorkspaceAccessException("Workspace path is required.");
        }

        if (maxFileBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxFileBytes));
        }

        if (maxWorkspaceBytes < maxFileBytes)
        {
            throw new ArgumentOutOfRangeException(nameof(maxWorkspaceBytes));
        }

        if (maxFileCount <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxFileCount));
        }

        var fullPath = Path.GetFullPath(rootPath);
        if (!Directory.Exists(fullPath))
        {
            throw new WorkspaceAccessException("Workspace directory does not exist.");
        }

        if ((File.GetAttributes(fullPath) & FileAttributes.ReparsePoint) != 0)
        {
            throw new WorkspaceAccessException("Workspace root must not be a reparse point.");
        }

        _rootPath = Path.TrimEndingDirectorySeparator(fullPath);
        _ownershipLock = AcquireOwnershipLock(_rootPath);
        MaxFileBytes = maxFileBytes;
        MaxWorkspaceBytes = maxWorkspaceBytes;
        MaxFileCount = maxFileCount;
    }

    public void Dispose()
    {
        _ownershipLock.Dispose();
        _writeLock.Dispose();
    }

    public string RootPath => _rootPath;
    public long MaxFileBytes { get; }
    public long MaxWorkspaceBytes { get; }
    public int MaxFileCount { get; }

    private static FileStream AcquireOwnershipLock(string rootPath)
    {
        var lockPath = Path.Combine(rootPath, OwnershipLockFileName);
        FileStream stream;
        try
        {
            stream = new FileStream(lockPath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
        }
        catch (IOException)
        {
            try
            {
                stream = new FileStream(lockPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException exception)
            {
                throw new WorkspaceAccessException("Workspace is already owned by another Hub.AgentTools process.", exception);
            }
        }

        try
        {
            stream.SetLength(0);
            var ownerText = System.Text.Encoding.UTF8.GetBytes($"pid={Environment.ProcessId};createdUtc={DateTimeOffset.UtcNow:O}\n");
            stream.Write(ownerText, 0, ownerText.Length);
            stream.Flush(flushToDisk: true);
            return stream;
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }
    public WorkspaceFile ResolveExistingFile(string relativePath, IReadOnlySet<string> allowedExtensions)
    {
        var (normalizedRelativePath, fullPath) = ResolvePath(relativePath);
        var extension = Path.GetExtension(normalizedRelativePath).ToLowerInvariant();
        if (!allowedExtensions.Contains(extension))
        {
            throw new WorkspaceAccessException($"File type '{extension}' is not allowed.");
        }

        if (!File.Exists(fullPath))
        {
            throw new WorkspaceAccessException("Document does not exist in the workspace.");
        }

        AssertNoReparsePoints(normalizedRelativePath);

        var length = new FileInfo(fullPath).Length;
        if (length > MaxFileBytes)
        {
            throw new WorkspaceAccessException($"Document exceeds the {MaxFileBytes} byte workspace limit.");
        }

        return new WorkspaceFile(normalizedRelativePath, fullPath, extension, length);
    }

    private WorkspaceOutputFile ResolveNewOutputFile(string relativePath, IReadOnlySet<string> allowedExtensions)
    {
        var (normalizedRelativePath, fullPath) = ResolvePath(relativePath);
        var firstSegment = normalizedRelativePath.Split('/', StringSplitOptions.None)[0];
        if (!string.Equals(firstSegment, "output", StringComparison.OrdinalIgnoreCase))
        {
            throw new WorkspaceAccessException("Generated documents must be written below the workspace output/ directory.");
        }

        var extension = Path.GetExtension(normalizedRelativePath).ToLowerInvariant();
        if (!allowedExtensions.Contains(extension))
        {
            throw new WorkspaceAccessException($"File type '{extension}' is not allowed.");
        }

        AssertNoReparsePoints(normalizedRelativePath);
        if (File.Exists(fullPath) || Directory.Exists(fullPath))
        {
            throw new WorkspaceAccessException("Generated document already exists; choose a new output path.");
        }

        return new WorkspaceOutputFile(normalizedRelativePath, fullPath, extension);
    }

    public async Task<WorkspaceOutputFile> WriteNewFileAsync(
        string relativePath,
        IReadOnlySet<string> allowedExtensions,
        ReadOnlyMemory<byte> content,
        CancellationToken cancellationToken = default)
    {
        await _writeLock.WaitAsync(cancellationToken);
        try
        {
            var file = ResolveNewOutputFile(relativePath, allowedExtensions);
            await WriteNewFileCoreAsync(file, content, cancellationToken);
            return file;
        }
        finally
        {
            _writeLock.Release();
        }
    }

    private async Task WriteNewFileCoreAsync(WorkspaceOutputFile file, ReadOnlyMemory<byte> content, CancellationToken cancellationToken)
    {
        if (content.Length == 0)
        {
            throw new WorkspaceAccessException("Generated document is empty.");
        }

        if (content.Length > MaxFileBytes)
        {
            throw new WorkspaceAccessException($"Generated document exceeds the {MaxFileBytes} byte workspace limit.");
        }

        var usage = GetWorkspaceUsage();
        if (usage.FileCount >= MaxFileCount)
        {
            throw new WorkspaceAccessException($"Workspace file count limit {MaxFileCount} has been reached.");
        }

        if (usage.TotalBytes + content.Length > MaxWorkspaceBytes)
        {
            throw new WorkspaceAccessException($"Workspace size limit {MaxWorkspaceBytes} bytes would be exceeded.");
        }

        var parent = Path.GetDirectoryName(file.FullPath) ?? throw new WorkspaceAccessException("Generated document has no parent directory.");
        var relativeParent = Path.GetRelativePath(_rootPath, parent);
        if (relativeParent == ".." ||
            relativeParent.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) ||
            relativeParent.StartsWith(".." + Path.AltDirectorySeparatorChar, StringComparison.Ordinal) ||
            Path.IsPathRooted(relativeParent))
        {
            throw new WorkspaceAccessException("Generated document parent escapes the workspace.");
        }

        Directory.CreateDirectory(parent);
        AssertNoReparsePoints(file.RelativePath);

        var temporaryPath = Path.Combine(parent, "." + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            await using (var stream = new FileStream(
                temporaryPath,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                bufferSize: 81920,
                FileOptions.Asynchronous | FileOptions.SequentialScan))
            {
                await stream.WriteAsync(content, cancellationToken);
            }

            File.Move(temporaryPath, file.FullPath, overwrite: false);
        }
        finally
        {
            if (File.Exists(temporaryPath))
            {
                File.Delete(temporaryPath);
            }
        }
    }

    public FileStream OpenRead(WorkspaceFile file)
    {
        ArgumentNullException.ThrowIfNull(file);
        return new FileStream(
            file.FullPath,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            bufferSize: 81920,
            FileOptions.SequentialScan | FileOptions.Asynchronous);
    }

    private (string RelativePath, string FullPath) ResolvePath(string relativePath)
    {
        if (string.IsNullOrWhiteSpace(relativePath))
        {
            throw new WorkspaceAccessException("Document path is required.");
        }

        if (relativePath.Length > MaxRelativePathLength)
        {
            throw new WorkspaceAccessException("Document path is too long.");
        }

        if (relativePath.Any(char.IsControl) || relativePath.IndexOfAny(ForbiddenCharacters) >= 0)
        {
            throw new WorkspaceAccessException("Document path contains forbidden characters.");
        }

        if (Path.IsPathRooted(relativePath) || relativePath.StartsWith('\\'))
        {
            throw new WorkspaceAccessException("Absolute and UNC paths are not allowed.");
        }

        var normalized = relativePath.Replace('\\', '/');
        var segments = normalized.Split('/', StringSplitOptions.None);
        if (segments.Length > 12 || segments.Any(segment =>
                segment.Length == 0 ||
                segment is "." or ".." ||
                segment.EndsWith(' ') ||
                segment.EndsWith('.') ||
                ReservedDeviceNames.Contains(segment.Split('.', StringSplitOptions.None)[0])))
        {
            throw new WorkspaceAccessException("Document path contains unsafe segments.");
        }

        var fullPath = Path.GetFullPath(Path.Combine([_rootPath, .. segments]));
        var relativeToRoot = Path.GetRelativePath(_rootPath, fullPath);
        if (relativeToRoot == ".." ||
            relativeToRoot.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) ||
            relativeToRoot.StartsWith(".." + Path.AltDirectorySeparatorChar, StringComparison.Ordinal) ||
            Path.IsPathRooted(relativeToRoot))
        {
            throw new WorkspaceAccessException("Document path escapes the workspace.");
        }

        return (string.Join('/', segments), fullPath);
    }

    private (long TotalBytes, int FileCount) GetWorkspaceUsage()
    {
        var options = new EnumerationOptions
        {
            RecurseSubdirectories = true,
            AttributesToSkip = FileAttributes.ReparsePoint,
            IgnoreInaccessible = true,
        };
        long totalBytes = 0;
        var fileCount = 0;
        foreach (var path in Directory.EnumerateFiles(_rootPath, "*", options))
        {
            if (string.Equals(Path.GetFileName(path), OwnershipLockFileName, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            fileCount++;
            try
            {
                totalBytes += new FileInfo(path).Length;
            }
            catch (FileNotFoundException)
            {
            }
        }

        return (totalBytes, fileCount);
    }

    private void AssertNoReparsePoints(string normalizedRelativePath)
    {
        // Walk the actual workspace chain rather than trusting string containment. Any existing
        // directory or leaf reparse point is outside the threat model for this worker.
        var current = _rootPath;
        foreach (var segment in normalizedRelativePath.Split('/'))
        {
            current = Path.Combine(current, segment);
            if (!Exists(current))
            {
                return;
            }

            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
            {
                throw new WorkspaceAccessException("Document path crosses a reparse point.");
            }
        }
    }

    private static bool Exists(string path) => File.Exists(path) || Directory.Exists(path);
}



namespace Hub.Assistant.Preflight.Isolation;

internal sealed record RuntimeCopyResult(int FileCount, long BytesCopied, string ExecutablePath);

internal static class RuntimeCopy
{
    internal static RuntimeCopyResult CopySelfContainedApplication(string sourceDirectory, string targetDirectory, string executableFileName)
    {
        if (!Directory.Exists(sourceDirectory))
        {
            throw new DirectoryNotFoundException($"The preflight runtime source directory does not exist: {sourceDirectory}");
        }

        var fullSource = Path.GetFullPath(sourceDirectory).TrimEnd(Path.DirectorySeparatorChar);
        var fullTarget = Path.GetFullPath(targetDirectory).TrimEnd(Path.DirectorySeparatorChar);
        if (string.Equals(fullSource, fullTarget, StringComparison.OrdinalIgnoreCase)
            || fullTarget.StartsWith(fullSource + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
            || fullSource.StartsWith(fullTarget + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
        {
            throw new ArgumentException("The runtime copy source and target must not contain one another.");
        }

        AppContainerDirectorySecurity.ValidateNoReparsePoints(fullSource);
        Directory.CreateDirectory(fullTarget);
        var fileCount = 0;
        long bytesCopied = 0;
        var pending = new Stack<(string Source, string Target)>();
        pending.Push((fullSource, fullTarget));
        while (pending.Count > 0)
        {
            var (source, target) = pending.Pop();
            foreach (var file in Directory.EnumerateFiles(source))
            {
                var destination = Path.Combine(target, Path.GetFileName(file));
                File.Copy(file, destination, overwrite: false);
                fileCount++;
                bytesCopied += new FileInfo(file).Length;
            }

            foreach (var child in Directory.EnumerateDirectories(source))
            {
                var childTarget = Path.Combine(target, Path.GetFileName(child));
                Directory.CreateDirectory(childTarget);
                pending.Push((child, childTarget));
            }
        }

        var executablePath = Path.Combine(fullTarget, executableFileName);
        if (!File.Exists(executablePath))
        {
            throw new FileNotFoundException("The copied preflight executable is missing.", executablePath);
        }

        return new RuntimeCopyResult(fileCount, bytesCopied, executablePath);
    }
}

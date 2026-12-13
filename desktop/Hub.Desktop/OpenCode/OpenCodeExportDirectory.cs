using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Hub.Desktop.Diagnostics;
using Microsoft.Win32.SafeHandles;

namespace Hub.Desktop.OpenCode;

/// <summary>Keep the checked ancestors open without delete sharing until the native operation ends.</summary>
internal sealed class OpenCodeExportDirectory : IDisposable
{
    private const uint ReadAttributes = 0x80;
    private const uint ReadData = 0x80000000;
    private const uint WriteData = 0x40000000;
    private const uint Delete = 0x10000;
    private const uint OpenExisting = 3;
    private const uint CreateNew = 1;
    private const uint OpenReparsePoint = 0x00200000;
    private const uint BackupSemantics = 0x02000000;
    private const uint DirectoryAttribute = 0x10;
    private const uint UnsafeAttributes = 0x440; // Device or reparse point.
    private readonly List<SafeFileHandle> _ancestors = [];

    internal string FullPath { get; }

    internal OpenCodeExportDirectory(string directory, bool createMissing = false)
    {
        if (!Path.IsPathFullyQualified(directory) || directory.StartsWith(@"\\?\", StringComparison.Ordinal)
            || directory.StartsWith(@"\\.\", StringComparison.Ordinal))
            throw new IOException("Invalid export directory.");

        FullPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        var root = Path.GetPathRoot(FullPath) ?? throw new IOException("Missing export root.");
        var unc = root.StartsWith(@"\\", StringComparison.Ordinal);
        if (!unc && (root.Length != 3 || root[1] != ':' || !char.IsAsciiLetter(root[0])))
            throw new IOException("Invalid export drive.");

        var components = FullPath[root.Length..].Split('\\', StringSplitOptions.RemoveEmptyEntries);
        if (components.Any(part => part.EndsWith('.') || part.EndsWith(' ') || part.Contains(':') || part.Any(char.IsControl)))
            throw new IOException("Invalid export directory segment.");

        try
        {
            Pin(root);
            var current = root;
            for (var i = 0; i < components.Length; i++)
            {
                current = Path.Combine(current, components[i]);
                if (createMissing && !Directory.Exists(current))
                    Directory.CreateDirectory(current);
                Pin(current);
            }
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    private void Pin(string directory) =>
        _ancestors.Add(OpenChecked(directory, ReadAttributes, FileShare.Read, OpenExisting, directory: true));

    internal FileStream OpenRead(string name) =>
        new(OpenChecked(ChildPath(name), ReadData, FileShare.Read, OpenExisting, directory: false), FileAccess.Read);

    internal FileStream CreateTemporary(string name) =>
        new(OpenChecked(ChildPath(name), ReadData | WriteData | Delete, FileShare.None, CreateNew, directory: false),
            FileAccess.ReadWrite);

    private string ChildPath(string name)
    {
        if (name.Length == 0 || name.EndsWith('.') || name.EndsWith(' ')
            || name.AsSpan().ContainsAny('\\', '/', ':') || name.Any(char.IsControl))
            throw new IOException("Invalid export filename.");
        return Path.Combine(FullPath, name);
    }

    internal bool TryRenameNew(FileStream file, string name)
    {
        var path = Encoding.Unicode.GetBytes(ChildPath(name));
        var nameOffset = (int)Marshal.OffsetOf<FileRenameInfo>(nameof(FileRenameInfo.FirstCharacter));
        var lengthOffset = (int)Marshal.OffsetOf<FileRenameInfo>(nameof(FileRenameInfo.NameLength));
        var size = Math.Max(Marshal.SizeOf<FileRenameInfo>(), nameOffset + path.Length + sizeof(char));
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(new FileRenameInfo(), buffer, fDeleteOld: false);
            Marshal.WriteInt32(buffer, lengthOffset, path.Length);
            Marshal.Copy(path, 0, buffer + nameOffset, path.Length);
            Marshal.WriteInt16(buffer, nameOffset + path.Length, 0);
            if (SetFileInformationByHandle(file.SafeFileHandle, 3, buffer, (uint)size))
                return true;
            var error = Marshal.GetLastWin32Error();
            if (error is 80 or 183) // ERROR_FILE_EXISTS / ERROR_ALREADY_EXISTS
                return false;
            throw new Win32Exception(error);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    internal static void DeleteOnClose(FileStream file)
    {
        byte delete = 1;
        _ = SetFileInformationByHandle(file.SafeFileHandle, 4, ref delete, sizeof(byte));
    }

    private static SafeFileHandle OpenChecked(string path, uint access, FileShare share, uint mode, bool directory)
    {
        var handle = CreateFileW(path, access, share, IntPtr.Zero, mode,
            OpenReparsePoint | (directory ? BackupSemantics : 0), IntPtr.Zero);
        try
        {
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out var info))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if ((info.Attributes & UnsafeAttributes) != 0
                || ((info.Attributes & DirectoryAttribute) != 0) != directory
                || (!directory && (info.Links != 1 || GetFileType(handle) != 1)))
                throw new IOException("Unsafe export path.");
            return handle;
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    internal static string ResolveDocuments()
    {
#if PERF_BENCH
        if (DesktopPerfBench.IsEnabled)
        {
            if (!DesktopPerfBench.TryGetIsolatedRoot(out var root))
                throw new IOException("PerfBench requires an isolated document root.");
            return Path.Combine(root, "QA-Documents");
        }
#endif
        var folderId = new Guid("FDD39AD0-238F-46AF-ADB4-6C85480369C7");
        Marshal.ThrowExceptionForHR(SHGetKnownFolderPath(in folderId, 0, IntPtr.Zero, out var pointer));
        try
        {
            return Marshal.PtrToStringUni(pointer) ?? throw new IOException("Documents Known Folder is unavailable.");
        }
        finally
        {
            Marshal.FreeCoTaskMem(pointer);
        }
    }

    public void Dispose()
    {
        for (var i = _ancestors.Count - 1; i >= 0; i--)
            _ancestors[i].Dispose();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileRenameInfo
    {
        public uint ReplaceIfExists;
        public IntPtr RootDirectory;
        public uint NameLength;
        public ushort FirstCharacter;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HandleInformation
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, FileShare shareMode,
        IntPtr security, uint creation, uint flags, IntPtr template);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out HandleInformation info);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern uint GetFileType(SafeFileHandle file);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, int infoClass, IntPtr buffer, uint size);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, int infoClass, ref byte buffer, uint size);

    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern int SHGetKnownFolderPath(in Guid id, uint flags, IntPtr token, out IntPtr path);
}

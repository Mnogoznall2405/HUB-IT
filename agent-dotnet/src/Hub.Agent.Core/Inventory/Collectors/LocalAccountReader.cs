using System.Runtime.InteropServices;

namespace Hub.Agent.Core.Inventory.Collectors;

internal static class LocalAccountReader
{
    [DllImport("netapi32.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern uint DsRoleGetPrimaryDomainInformation(IntPtr server, int level, out IntPtr data);

    [DllImport("netapi32.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern void DsRoleFreeMemory(IntPtr data);

    [DllImport("netapi32.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern uint NetUserEnum(IntPtr server, uint level, uint filter, out IntPtr data,
        uint maxBytes, out uint count, out uint total, IntPtr resume);

    [DllImport("netapi32.dll", ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern uint NetApiBufferFree(IntPtr data);

    [StructLayout(LayoutKind.Sequential)]
    private struct UserInfo20
    {
        public IntPtr Name, FullName, Comment;
        public uint Flags, UserId;
    }

    internal static int Role()
    {
        if (DsRoleGetPrimaryDomainInformation(IntPtr.Zero, 1, out var data) != 0 || data == IntPtr.Zero)
            throw new InvalidDataException();
        try { return Marshal.ReadInt32(data); }
        finally { DsRoleFreeMemory(data); }
    }

    internal static IEnumerable<(string Name, uint Flags)> Read()
    {
        // USER_INFO_20 has no password field. One bounded page is enough for a partial report.
        const uint normalAccounts = 2, moreData = 234;
        var status = NetUserEnum(IntPtr.Zero, 20, normalAccounts, out var data, 256 * 1024,
            out var count, out _, IntPtr.Zero);
        try
        {
            if (status is not (0 or moreData) || data == IntPtr.Zero) throw new InvalidDataException();
            for (var i = 0; i < Math.Min(count, 256u); i++)
            {
                var entry = Marshal.PtrToStructure<UserInfo20>(data + i * Marshal.SizeOf<UserInfo20>());
                if (Marshal.PtrToStringUni(entry.Name) is { Length: > 0 and <= 256 } name)
                    yield return (name, entry.Flags);
            }
        }
        finally
        {
            if (data != IntPtr.Zero) NetApiBufferFree(data);
        }
    }
}

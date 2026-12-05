using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

namespace Hub.AgentIsolation;

internal static class AppContainerTokenVerifier
{
    private const uint ErrorInsufficientBuffer = 122;
    private const string LowIntegritySid = "S-1-16-4096";

    public static void VerifyBeforeResume(SafeKernelHandle processHandle, AppContainerSession session)
    {
        VerifyBeforeResume(processHandle, session.PackageSid);
    }

    public static void VerifyBeforeResume(SafeKernelHandle processHandle, string expectedPackageSid)
    {
        if (!NativeMethods.OpenProcessToken(processHandle, NativeMethods.TokenQuery, out var rawToken))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed for AppContainer verification.");
        }

        using var token = new SafeKernelHandle(rawToken);
        VerifyIsAppContainer(token);
        VerifyPackageSid(token, expectedPackageSid);
        VerifyLowIntegrityLevel(token);
    }

    private static void VerifyIsAppContainer(SafeKernelHandle token)
    {
        var buffer = Marshal.AllocHGlobal(sizeof(uint));
        try
        {
            if (!NativeMethods.GetTokenInformation(
                    token,
                    NativeMethods.TokenIsAppContainer,
                    buffer,
                    sizeof(uint),
                    out _))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetTokenInformation(TokenIsAppContainer) failed.");
            }

            if (Marshal.ReadInt32(buffer) == 0)
            {
                throw new InvalidOperationException("The new process token is not an AppContainer token.");
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static void VerifyPackageSid(SafeKernelHandle token, string expectedSid)
    {
        var actualSid = ReadPackageSid(token);
        if (!string.Equals(actualSid, expectedSid, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("The new process token contains an unexpected AppContainer package SID.");
        }
    }

    private static string ReadPackageSid(SafeKernelHandle token)
    {
        var requiredLength = 0u;
        NativeMethods.GetTokenInformation(token, NativeMethods.TokenAppContainerSid, IntPtr.Zero, 0, out requiredLength);
        var error = Marshal.GetLastWin32Error();
        if (requiredLength == 0 || error != ErrorInsufficientBuffer)
        {
            throw new Win32Exception(error, "GetTokenInformation(TokenAppContainerSid) did not return a required size.");
        }

        var buffer = Marshal.AllocHGlobal((int)requiredLength);
        try
        {
            if (!NativeMethods.GetTokenInformation(
                    token,
                    NativeMethods.TokenAppContainerSid,
                    buffer,
                    requiredLength,
                    out _))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetTokenInformation(TokenAppContainerSid) failed.");
            }

            var sidPointer = Marshal.ReadIntPtr(buffer);
            if (sidPointer == IntPtr.Zero)
            {
                throw new InvalidOperationException("The process token did not contain an AppContainer package SID.");
            }

            return new SecurityIdentifier(sidPointer).Value;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static bool IsAppContainer(SafeKernelHandle token)
    {
        var buffer = Marshal.AllocHGlobal(sizeof(uint));
        try
        {
            if (!NativeMethods.GetTokenInformation(
                    token,
                    NativeMethods.TokenIsAppContainer,
                    buffer,
                    sizeof(uint),
                    out _))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetTokenInformation(TokenIsAppContainer) failed.");
            }

            return Marshal.ReadInt32(buffer) != 0;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    internal static bool TryGetCurrentPackageSid(out string? packageSid)
    {
        packageSid = null;
        if (!NativeMethods.OpenProcessToken(NativeMethods.GetCurrentProcess(), NativeMethods.TokenQuery, out var rawToken))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed for the current process.");
        }

        using var token = new SafeKernelHandle(rawToken);
        if (!IsAppContainer(token))
        {
            return false;
        }

        packageSid = ReadPackageSid(token);
        return true;
    }

    private static void VerifyLowIntegrityLevel(SafeKernelHandle token)
    {
        var requiredLength = 0u;
        NativeMethods.GetTokenInformation(token, NativeMethods.TokenIntegrityLevel, IntPtr.Zero, 0, out requiredLength);
        var error = Marshal.GetLastWin32Error();
        if (requiredLength == 0 || error != ErrorInsufficientBuffer)
        {
            throw new Win32Exception(error, "GetTokenInformation(TokenIntegrityLevel) did not return a required size.");
        }

        var buffer = Marshal.AllocHGlobal((int)requiredLength);
        try
        {
            if (!NativeMethods.GetTokenInformation(
                    token,
                    NativeMethods.TokenIntegrityLevel,
                    buffer,
                    requiredLength,
                    out _))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetTokenInformation(TokenIntegrityLevel) failed.");
            }

            var sidPointer = Marshal.ReadIntPtr(buffer);
            if (sidPointer == IntPtr.Zero)
            {
                throw new InvalidOperationException("The new process token did not contain an integrity-level SID.");
            }

            var integritySid = new SecurityIdentifier(sidPointer).Value;
            if (!string.Equals(integritySid, LowIntegritySid, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException($"The new process token integrity level is '{integritySid}', not low integrity.");
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }
}

/// <summary>
/// Token facts about the AppContainer the current process is already running in.
/// This type never creates or weakens a container; it only identifies the ambient boundary.
/// </summary>
public static class CurrentAppContainer
{
    public static bool TryGetPackageSid(out string? packageSid)
    {
        if (!OperatingSystem.IsWindows())
        {
            packageSid = null;
            return false;
        }

        return AppContainerTokenVerifier.TryGetCurrentPackageSid(out packageSid);
    }
}

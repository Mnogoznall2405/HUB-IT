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
        if (!NativeMethods.OpenProcessToken(processHandle, NativeMethods.TokenQuery, out var rawToken))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed for AppContainer verification.");
        }

        using var token = new SafeKernelHandle(rawToken);
        VerifyIsAppContainer(token);
        VerifyPackageSid(token, session.PackageSid);
        VerifyLowIntegrityLevel(token);
    }

    public static void VerifyPipeClientProcess(uint processId, string expectedPackageSid)
    {
        if (processId == 0)
        {
            throw new InvalidOperationException("The named-pipe client process id is invalid.");
        }

        var rawProcess = NativeMethods.OpenProcess(NativeMethods.ProcessQueryLimitedInformation, false, processId);
        if (rawProcess == IntPtr.Zero)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcess failed for named-pipe client verification.");
        }

        using var process = new SafeKernelHandle(rawProcess);
        if (!NativeMethods.OpenProcessToken(process, NativeMethods.TokenQuery, out var rawToken))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed for named-pipe client verification.");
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
                throw new InvalidOperationException("The new process token did not contain an AppContainer package SID.");
            }

            var actualSid = new SecurityIdentifier(sidPointer).Value;
            if (!string.Equals(actualSid, expectedSid, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("The new process token contains an unexpected AppContainer package SID.");
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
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

using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

namespace Hub.Assistant.Preflight.Isolation;

// Attribution: reduced diagnostic adaptation of desktop/Hub.AgentIsolation/AppContainerTokenVerifier.cs.
internal static class AppContainerTokenVerifier
{
    private const uint ErrorInsufficientBuffer = 122;
    private const string LowIntegritySid = "S-1-16-4096";

    internal static void VerifyBeforeResume(SafeKernelHandle processHandle, string expectedPackageSid)
    {
        if (!NativeMethods.OpenProcessToken(processHandle.DangerousGetHandle(), NativeMethods.TokenQuery, out var rawToken))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed for AppContainer verification.");
        }

        using var token = new SafeKernelHandle(rawToken);
        VerifyIsAppContainer(token);
        VerifyPackageSid(token, expectedPackageSid);
        VerifyLowIntegrityLevel(token);
    }

    internal static string? TryGetCurrentProcessIntegritySid()
    {
        try
        {
            if (!NativeMethods.OpenProcessToken(NativeMethods.GetCurrentProcess(), NativeMethods.TokenQuery, out var rawToken))
            {
                return null;
            }

            using var token = new SafeKernelHandle(rawToken);
            return ReadTokenSid(token, NativeMethods.TokenIntegrityLevel);
        }
        catch
        {
            return null;
        }
    }

    private static void VerifyIsAppContainer(SafeKernelHandle token)
    {
        var buffer = Marshal.AllocHGlobal(sizeof(uint));
        try
        {
            if (!NativeMethods.GetTokenInformation(token, NativeMethods.TokenIsAppContainer, buffer, sizeof(uint), out _))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetTokenInformation(TokenIsAppContainer) failed.");
            }

            if (Marshal.ReadInt32(buffer) == 0)
            {
                throw new InvalidOperationException("The canary process token is not an AppContainer token.");
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private static void VerifyPackageSid(SafeKernelHandle token, string expectedSid)
    {
        var actualSid = ReadTokenSid(token, NativeMethods.TokenAppContainerSid)
            ?? throw new InvalidOperationException("The canary process token did not contain an AppContainer package SID.");
        if (!string.Equals(actualSid, expectedSid, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("The canary process token contains an unexpected AppContainer package SID.");
        }
    }

    private static void VerifyLowIntegrityLevel(SafeKernelHandle token)
    {
        var integritySid = ReadTokenSid(token, NativeMethods.TokenIntegrityLevel)
            ?? throw new InvalidOperationException("The canary process token did not contain an integrity-level SID.");
        if (!string.Equals(integritySid, LowIntegritySid, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"The canary process token integrity level is '{integritySid}', not low integrity.");
        }
    }

    private static string? ReadTokenSid(SafeKernelHandle token, int informationClass)
    {
        var requiredLength = 0u;
        NativeMethods.GetTokenInformation(token, informationClass, IntPtr.Zero, 0, out requiredLength);
        var error = Marshal.GetLastWin32Error();
        if (requiredLength == 0 || error != ErrorInsufficientBuffer)
        {
            if (error == 0)
            {
                return null;
            }

            throw new Win32Exception(error, $"GetTokenInformation({informationClass}) did not return a required size.");
        }

        var buffer = Marshal.AllocHGlobal(checked((int)requiredLength));
        try
        {
            if (!NativeMethods.GetTokenInformation(token, informationClass, buffer, requiredLength, out _))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), $"GetTokenInformation({informationClass}) failed.");
            }

            var sidPointer = Marshal.ReadIntPtr(buffer);
            return sidPointer == IntPtr.Zero ? null : new SecurityIdentifier(sidPointer).Value;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }
}

using System.Runtime.InteropServices;

namespace Hub.Assistant.Preflight.Isolation;

internal sealed class HResultException : Exception
{
    internal HResultException(int hresult, string operation)
        : base($"{operation} failed with HRESULT {FormatHResult(hresult)}: {MessageForHResult(hresult)}")
    {
        HResultValue = hresult;
        Operation = operation;
    }

    internal int HResultValue { get; }

    internal string Operation { get; }

    internal string ErrorCode => "HRESULT:" + FormatHResult(HResultValue);

    internal static string FormatHResult(int hresult)
    {
        return "0x" + unchecked((uint)hresult).ToString("X8", System.Globalization.CultureInfo.InvariantCulture);
    }

    private static string MessageForHResult(int hresult)
    {
        return Marshal.GetExceptionForHR(hresult)?.Message ?? "No Windows error message is available.";
    }
}

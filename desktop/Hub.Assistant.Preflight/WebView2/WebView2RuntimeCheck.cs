using System.Runtime.InteropServices;
using Hub.Assistant.Preflight.Core;
using Microsoft.Win32;

namespace Hub.Assistant.Preflight.WebView2;

public sealed class WebView2RuntimeCheck : IPreflightCheck
{
    private const string WebView2ClientGuid = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

    public string Id => "webview2.runtime-detection";

    public string Name => "WebView2 loader/API and runtime inventory";

    public Task<CheckOutcome> RunAsync(PreflightRunContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var loaderProbe = ProbeLoaderApi();
        var registryProbe = ProbeRegistry();
        var evidence = new Dictionary<string, object?>
        {
            ["loaderApi"] = loaderProbe.Evidence,
            ["registryFallback"] = registryProbe,
            ["realHiddenInstancePerformed"] = false,
            ["realHiddenInstanceFollowUp"] = "Requires an STA/windowing path; intentionally not attempted in this foundation pass.",
        };

        if (loaderProbe.Version is not null)
        {
            evidence["detectedVersion"] = loaderProbe.Version;
            return Task.FromResult(CheckOutcome.Passed(
                "WebView2 runtime was detected through GetAvailableCoreWebView2BrowserVersionString; hidden-instance validation remains a follow-up.",
                evidence));
        }

        if (registryProbe.TryGetValue("bestVersion", out var bestVersion) && bestVersion is string registryVersion && !string.IsNullOrWhiteSpace(registryVersion))
        {
            evidence["detectedVersion"] = registryVersion;
            var detail = loaderProbe.HResult is int failureHResult && failureHResult != 0
                ? "WebView2 runtime was found only through registry fallback; the loader API returned an HRESULT."
                : "WebView2 runtime was found only through registry fallback; WebView2Loader.dll was not loadable or returned no version from the preflight layout.";
            string[] errorCodes = loaderProbe.HResult is int hresult && hresult != 0
                ? ["HRESULT:" + FormatHResult(hresult)]
                : [];
            return Task.FromResult(CheckOutcome.Warning(detail, evidence, errorCodes));
        }

        if (loaderProbe.HResult.HasValue && IsAccessHResult(loaderProbe.HResult.Value))
        {
            return Task.FromResult(CheckOutcome.BlockedByPolicy(
                "The WebView2 loader API was denied and no registry fallback runtime was found.",
                evidence,
                "HRESULT:" + FormatHResult(loaderProbe.HResult.Value)));
        }

        string[] codes = loaderProbe.HResult is int finalHResult && finalHResult != 0
            ? ["HRESULT:" + FormatHResult(finalHResult)]
            : [];
        return Task.FromResult(CheckOutcome.Failed("No WebView2 Evergreen runtime was detected by the loader API or registry fallback.", evidence, codes));
    }

    private static LoaderProbeResult ProbeLoaderApi()
    {
        var candidates = LoaderCandidates().ToArray();
        var candidateEvidence = candidates.Select(path => new Dictionary<string, object?>
        {
            ["path"] = path,
            ["exists"] = File.Exists(path),
        }).ToArray();
        var errors = new List<string>();
        foreach (var candidate in candidates.Where(File.Exists))
        {
            var probe = TryLoadAndQuery(candidate);
            if (probe.Version is not null)
            {
                probe.Evidence["candidates"] = candidateEvidence;
                return probe;
            }

            if (probe.Evidence.TryGetValue("error", out var error) && error is string text)
            {
                errors.Add(candidate + ": " + text);
            }

            if (probe.HResult.HasValue)
            {
                probe.Evidence["candidates"] = candidateEvidence;
                probe.Evidence["loaderPath"] = candidate;
                return probe;
            }
        }

        var nameProbe = TryLoadAndQuery("WebView2Loader.dll");
        nameProbe.Evidence["candidates"] = candidateEvidence;
        if (errors.Count > 0)
        {
            nameProbe.Evidence["candidateErrors"] = errors;
        }

        return nameProbe;
    }

    private static LoaderProbeResult TryLoadAndQuery(string loaderPath)
    {
        var evidence = new Dictionary<string, object?>
        {
            ["loaderPath"] = loaderPath,
        };
        IntPtr library = IntPtr.Zero;
        try
        {
            library = NativeLibrary.Load(loaderPath);
            var export = NativeLibrary.GetExport(library, "GetAvailableCoreWebView2BrowserVersionString");
            var query = Marshal.GetDelegateForFunctionPointer<GetAvailableCoreWebView2BrowserVersionStringDelegate>(export);
            var hresult = query(null, out var versionPointer);
            evidence["hresult"] = FormatHResult(hresult);
            if (hresult < 0)
            {
                evidence["error"] = Marshal.GetExceptionForHR(hresult)?.Message;
                return new LoaderProbeResult(null, hresult, evidence);
            }

            if (versionPointer == IntPtr.Zero)
            {
                evidence["error"] = "Loader API succeeded but returned no available browser version.";
                return new LoaderProbeResult(null, 0, evidence);
            }

            try
            {
                var version = Marshal.PtrToStringUni(versionPointer);
                evidence["version"] = version;
                return new LoaderProbeResult(version, hresult, evidence);
            }
            finally
            {
                Marshal.FreeCoTaskMem(versionPointer);
            }
        }
        catch (Exception exception) when (exception is DllNotFoundException or BadImageFormatException or EntryPointNotFoundException or FileNotFoundException or IOException)
        {
            evidence["error"] = exception.Message;
            evidence["exceptionType"] = exception.GetType().FullName;
            return new LoaderProbeResult(null, null, evidence);
        }
        finally
        {
            if (library != IntPtr.Zero)
            {
                NativeLibrary.Free(library);
            }
        }
    }

    private static IEnumerable<string> LoaderCandidates()
    {
        var baseDirectory = AppContext.BaseDirectory;
        yield return Path.Combine(baseDirectory, "WebView2Loader.dll");
        yield return Path.Combine(baseDirectory, "runtimes", "win-x64", "native", "WebView2Loader.dll");
        yield return Path.GetFullPath(Path.Combine(baseDirectory, "..", "WebView2Loader.dll"));
        yield return Path.GetFullPath(Path.Combine(baseDirectory, "..", "..", "WebView2Loader.dll"));
    }

    private static IReadOnlyDictionary<string, object?> ProbeRegistry()
    {
        var evidence = new Dictionary<string, object?>
        {
            ["clientGuid"] = WebView2ClientGuid,
            ["supplementalNotAuthoritative"] = true,
        };
        var installations = new List<Dictionary<string, object?>>();
        foreach (var hive in new[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
        {
            foreach (var suffix in new[]
            {
                @"SOFTWARE\Microsoft\EdgeUpdate\Clients\" + WebView2ClientGuid,
                @"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\" + WebView2ClientGuid,
            })
            {
                try
                {
                    using var baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Registry64);
                    using var key = baseKey.OpenSubKey(suffix);
                    if (key is null)
                    {
                        continue;
                    }

                    var version = key.GetValue("pv")?.ToString();
                    if (string.IsNullOrWhiteSpace(version))
                    {
                        continue;
                    }

                    installations.Add(new Dictionary<string, object?>
                    {
                        ["hive"] = hive.ToString(),
                        ["key"] = suffix,
                        ["version"] = version,
                        ["name"] = key.GetValue("name")?.ToString(),
                    });
                }
                catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
                {
                    installations.Add(new Dictionary<string, object?>
                    {
                        ["hive"] = hive.ToString(),
                        ["key"] = suffix,
                        ["error"] = exception.Message,
                    });
                }
            }
        }

        evidence["installations"] = installations;
        evidence["bestVersion"] = installations
            .Select(installation => installation.TryGetValue("version", out var value) ? value as string : null)
            .Where(value => !string.IsNullOrWhiteSpace(value))
            .OrderByDescending(value => Version.TryParse(value, out var parsed) ? parsed : new Version(0, 0))
            .FirstOrDefault();
        return evidence;
    }

    private static bool IsAccessHResult(int hresult)
    {
        return hresult == unchecked((int)0x80070005);
    }

    private static string FormatHResult(int hresult)
    {
        return "0x" + unchecked((uint)hresult).ToString("X8", System.Globalization.CultureInfo.InvariantCulture);
    }

    private sealed record LoaderProbeResult(string? Version, int? HResult, Dictionary<string, object?> Evidence);

    [UnmanagedFunctionPointer(CallingConvention.Winapi, CharSet = CharSet.Unicode)]
    private delegate int GetAvailableCoreWebView2BrowserVersionStringDelegate(
        [MarshalAs(UnmanagedType.LPWStr)] string? browserExecutableFolder,
        out IntPtr versionInfo);
}

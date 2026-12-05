using System.Collections.Generic;
using System.IO;
using System.Linq;
using Hub.Desktop.Diagnostics;
using Microsoft.Web.WebView2.Core;

namespace Hub.Desktop.OpenCode;

public static class OpenCodeGuiVirtualHost
{
    public const string HostName = "hub-opencode.local";
    private const string PublicRootEnvironmentVariable = "HUB_OPENCODE_GUI_PUBLIC_ROOT";
    private const string GuiDirectoryName = "opencode-gui";
    private const string GuiPrefix = "/opencode-gui";
    // Markdown can contain remote images even after sanitization. The employee GUI must not
    // initiate those requests from WebView2, where the AppContainer egress broker is not in path.
    private const string GuiContentSecurityPolicy =
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
        + "img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; "
        + "worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

    private static readonly IReadOnlyDictionary<string, string> ContentTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
    {
        [".aac"] = "audio/aac",
        [".css"] = "text/css; charset=utf-8",
        [".html"] = "text/html; charset=utf-8",
        [".ico"] = "image/x-icon",
        [".js"] = "text/javascript; charset=utf-8",
        [".png"] = "image/png",
        [".svg"] = "image/svg+xml",
        [".ttf"] = "font/ttf",
        [".txt"] = "text/plain; charset=utf-8",
        [".webmanifest"] = "application/manifest+json",
        [".woff"] = "font/woff",
        [".woff2"] = "font/woff2",
    };

    public static void Attach(CoreWebView2 core)
    {
        var configuredRoot = DesktopPerfBench.IsEnabled
            ? Environment.GetEnvironmentVariable(PublicRootEnvironmentVariable)
            : null;
        var publicRoot = ResolvePublicRoot(configuredRoot);
        if (publicRoot is null)
        {
            return;
        }

        core.AddWebResourceRequestedFilter(
            $"https://{HostName}/*",
            CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, e) => ServeStaticResource(core, publicRoot, e);
    }

    internal static string? ResolvePublicRoot(string? configuredRoot = null, string? baseDirectory = null)
    {
        var root = configuredRoot;
        if (string.IsNullOrWhiteSpace(root))
        {
            root = Path.Combine(baseDirectory ?? AppContext.BaseDirectory, "opencode-public");
        }

        return Directory.Exists(Path.Combine(root, GuiDirectoryName)) ? Path.GetFullPath(root) : null;
    }

    internal static bool ShouldServeIndexHtml(string publicRoot, string requestPath)
    {
        if (string.Equals(requestPath, GuiPrefix, StringComparison.Ordinal)
            || string.Equals(requestPath, GuiPrefix + "/", StringComparison.Ordinal))
        {
            return true;
        }

        if (!requestPath.StartsWith(GuiPrefix + "/", StringComparison.Ordinal)
            || !string.IsNullOrEmpty(Path.GetExtension(requestPath)))
        {
            return false;
        }

        var candidate = ResolveStaticFilePath(publicRoot, requestPath);
        return candidate is not null && !File.Exists(candidate);
    }

    internal static string? ResolveStaticFilePath(string publicRoot, string requestPath)
    {
        if (!requestPath.StartsWith(GuiPrefix + "/", StringComparison.Ordinal))
        {
            return null;
        }

        var decodedPath = Uri.UnescapeDataString(requestPath);
        if (decodedPath.Split(['/', '\\'], StringSplitOptions.RemoveEmptyEntries).Any(static segment => segment is "." or ".."))
        {
            return null;
        }

        var relativePath = decodedPath.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
        var rootFullPath = Path.GetFullPath(publicRoot);
        var candidate = Path.GetFullPath(Path.Combine(rootFullPath, relativePath));
        return candidate.StartsWith(rootFullPath + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
            ? candidate
            : null;
    }

    private static void ServeStaticResource(
        CoreWebView2 core,
        string publicRoot,
        CoreWebView2WebResourceRequestedEventArgs e)
    {
        if (!Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out var uri)
            || !string.Equals(uri.Host, HostName, StringComparison.OrdinalIgnoreCase))
        {
            return;
        }

        var requestPath = uri.AbsolutePath;
        var filePath = ResolveStaticFilePath(publicRoot, requestPath);
        var serveIndex = ShouldServeIndexHtml(publicRoot, requestPath);
        if (serveIndex)
        {
            filePath = Path.Combine(publicRoot, GuiDirectoryName, "index.html");
        }

        if (filePath is null || (!serveIndex && !File.Exists(filePath)))
        {
            e.Response = core.Environment.CreateWebResourceResponse(null, 404, "Not Found", string.Empty);
            return;
        }

        try
        {
            if ((File.GetAttributes(filePath) & FileAttributes.ReparsePoint) != 0)
            {
                e.Response = core.Environment.CreateWebResourceResponse(null, 404, "Not Found", string.Empty);
                return;
            }

            var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
            var extension = Path.GetExtension(filePath);
            var contentType = serveIndex
                ? ContentTypes[".html"]
                : extension is not null && ContentTypes.TryGetValue(extension, out var mapped)
                    ? mapped
                    : "application/octet-stream";
            var cacheControl = !serveIndex && requestPath.StartsWith(GuiPrefix + "/_assets/", StringComparison.Ordinal)
                ? "public, max-age=31536000, immutable"
                : "no-store";
            var headers = string.Join(
                "\r\n",
                $"Content-Type: {contentType}",
                $"Content-Length: {stream.Length}",
                $"Cache-Control: {cacheControl}",
                $"Content-Security-Policy: {GuiContentSecurityPolicy}",
                "X-Content-Type-Options: nosniff");
            e.Response = core.Environment.CreateWebResourceResponse(stream, 200, "OK", headers);
        }
        catch (Exception exception) when (
            exception is IOException
            or UnauthorizedAccessException
            or System.Security.SecurityException)
        {
            DesktopLog.Warning($"OpenCode GUI resource could not be served; error={exception.Message}");
            e.Response = core.Environment.CreateWebResourceResponse(null, 404, "Not Found", string.Empty);
        }
    }
}

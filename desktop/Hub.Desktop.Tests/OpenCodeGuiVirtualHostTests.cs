using System.Windows;
using System.Windows.Threading;
using Hub.Desktop.OpenCode;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeGuiVirtualHostTests
{
    [Fact]
    public async Task WebView2SeparatesSandboxedFrameMessagesFromTheTopLevelChannel()
    {
        if (Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS") != "1")
            return;

        var root = Directory.CreateTempSubdirectory("hub-webview-probe-");
        var result = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var thread = new Thread(() =>
        {
            var dispatcher = Dispatcher.CurrentDispatcher;
            dispatcher.InvokeAsync(async () =>
            {
                try
                {
                    using var webview = new WebView2();
                    var window = new Window { Content = webview, Width = 320, Height = 240, ShowActivated = false, ShowInTaskbar = false, Opacity = 0 };
                    try
                    {
                        window.Show();
                        var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: root.FullName);
                        await webview.EnsureCoreWebView2Async(environment).WaitAsync(TimeSpan.FromSeconds(20));
                        var core = webview.CoreWebView2;
                        const string portal = "https://hub-portal.test/";
                        const string frame = "https://hub-opencode.local/";
                        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
                            CoreWebView2WebResourceRequestSourceKinds.All);
                        core.WebResourceRequested += (_, args) =>
                        {
                            var html = args.Request.Uri switch
                            {
                                portal => $"""<iframe sandbox="allow-scripts allow-downloads allow-same-origin" src="{frame}"></iframe><script>chrome.webview.postMessage("top")</script>""",
                                frame => """<script>chrome.webview.postMessage("frame")</script>""",
                                _ => null,
                            };
                            args.Response = html is null
                                ? environment.CreateWebResourceResponse(null, 404, "Not Found", "")
                                : environment.CreateWebResourceResponse(new MemoryStream(System.Text.Encoding.UTF8.GetBytes(html)),
                                    200, "OK", "Content-Type: text/html; charset=utf-8");
                        };
                        var topMessage = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
                        var frameMessage = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
                        var topMessages = new List<string>();
                        core.WebMessageReceived += (_, args) =>
                        {
                            var value = args.TryGetWebMessageAsString();
                            topMessages.Add(value);
                            if (value == "top") topMessage.TrySetResult(args.Source);
                        };
                        core.FrameCreated += (_, args) => args.Frame.WebMessageReceived += (_, message) =>
                        {
                            if (message.TryGetWebMessageAsString() == "frame") frameMessage.TrySetResult(message.Source);
                        };
                        core.Navigate(portal);
                        Assert.Equal(portal, await topMessage.Task.WaitAsync(TimeSpan.FromSeconds(10)));
                        Assert.Equal(frame, await frameMessage.Task.WaitAsync(TimeSpan.FromSeconds(10)));
                        Assert.Equal(["top"], topMessages);
                    }
                    finally
                    {
                        window.Close();
                    }
                    result.TrySetResult();
                }
                catch (Exception error)
                {
                    result.TrySetException(error);
                }
                finally
                {
                    dispatcher.InvokeShutdown();
                }
            });
            Dispatcher.Run();
        }) { IsBackground = true };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        await result.Task.WaitAsync(TimeSpan.FromSeconds(45));
    }

    [Fact]
    public void SpaFallbackServesIndexForGuiRootAndClientSideRoutes()
    {
        var root = Directory.CreateTempSubdirectory("hub-gui-vhost-");

        try
        {
            Assert.True(OpenCodeGuiVirtualHost.ShouldServeIndexHtml(root.FullName, "/opencode-gui"));
            Assert.True(OpenCodeGuiVirtualHost.ShouldServeIndexHtml(root.FullName, "/opencode-gui/"));
            Assert.True(OpenCodeGuiVirtualHost.ShouldServeIndexHtml(root.FullName, "/opencode-gui/server/aHR0cHM/session/ses_0123456789abcdefghijklmnopqrst"));
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public void SpaFallbackDoesNotHideMissingStaticAssetsOrTraversal()
    {
        var root = Directory.CreateTempSubdirectory("hub-gui-vhost-");

        try
        {
            Assert.False(OpenCodeGuiVirtualHost.ShouldServeIndexHtml(root.FullName, "/opencode-gui/index.html"));
            Assert.False(OpenCodeGuiVirtualHost.ShouldServeIndexHtml(root.FullName, "/opencode-gui/_assets/missing.js"));
            Assert.False(OpenCodeGuiVirtualHost.ShouldServeIndexHtml(root.FullName, "/opencode-gui/../secret"));
            Assert.False(OpenCodeGuiVirtualHost.ShouldServeIndexHtml(root.FullName, "/portal"));
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public void PublicRootRequiresTheGuiDirectory()
    {
        var root = Directory.CreateTempSubdirectory("hub-gui-vhost-");

        try
        {
            Assert.Null(OpenCodeGuiVirtualHost.ResolvePublicRoot(root.FullName, root.FullName));
            Directory.CreateDirectory(Path.Combine(root.FullName, "opencode-gui"));
            Assert.Equal(root.FullName, OpenCodeGuiVirtualHost.ResolvePublicRoot(root.FullName, root.FullName));
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }
}

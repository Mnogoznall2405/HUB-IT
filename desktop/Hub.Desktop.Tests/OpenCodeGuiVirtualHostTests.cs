using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeGuiVirtualHostTests
{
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

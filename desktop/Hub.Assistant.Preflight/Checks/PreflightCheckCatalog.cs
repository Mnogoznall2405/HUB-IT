using Hub.Assistant.Preflight.Core;
using Hub.Assistant.Preflight.WebView2;

namespace Hub.Assistant.Preflight.Checks;

public static class PreflightCheckCatalog
{
    public static IReadOnlyList<IPreflightCheck> CreateFoundationChecks()
    {
        // Design §5 order with artifact/bun/MCP/event-log stages omitted as documented follow-ups:
        // environment -> filesystem -> AppContainer -> job+pipe -> WebView2 -> network.
        return
        [
            new EnvironmentInventoryCheck(),
            new FileSystemAclCheck(),
            new AppContainerProfileCheck(),
            new JobPipeCanaryCheck(),
            new WebView2RuntimeCheck(),
            new NetworkCanaryCheck(),
        ];
    }
}

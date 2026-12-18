using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Scan;
using Hub.Agent.Core.Support;

if (args is not ["--scan-root", var raw] || !Path.IsPathFullyQualified(raw))
{
    Console.Error.WriteLine("usage: Hub.ScanHandoff.exe --scan-root <absolute ScanAgent path>");
    return 2;
}

try
{
    var root = new DirectoryInfo(raw);
    var url = Environment.GetEnvironmentVariable("SCAN_AGENT_SERVER_BASE")?.Trim().TrimEnd('/');
    var key = Environment.GetEnvironmentVariable("SCAN_AGENT_API_KEY");
    if (!root.Exists
        || !root.Name.Equals("ScanAgent", StringComparison.OrdinalIgnoreCase)
        || root.Parent is null
        || root.Parent.Parent is null
        || !Directory.Exists(Path.Combine(root.FullName, "outbox", "pending"))
        || !Directory.Exists(Path.Combine(root.FullName, "outbox", "dead_letter"))
        || !Directory.Exists(Path.Combine(root.FullName, "outbox", "task_results"))
        || string.IsNullOrWhiteSpace(key)
        || !Uri.TryCreate(url, UriKind.Absolute, out var uri)
        || !(uri.Scheme == Uri.UriSchemeHttps || (uri.Scheme == Uri.UriSchemeHttp && uri.IsLoopback))
        || uri.UserInfo.Length != 0
        || uri.Query.Length != 0
        || uri.Fragment.Length != 0)
    {
        Console.Error.WriteLine("invalid scan root or scan handoff configuration");
        return 2;
    }

    var paths = new AgentPaths(root.Parent.FullName, "");
    using var log = AgentLog.Create(Path.Combine(root.FullName, "handoff.log"), false);
    using var service = new ScanAgentService(paths, log, null, new HttpClientHandler { AllowAutoRedirect = false }, url, key, null, null);
    if (!await service.TryHandoffAsync(CancellationToken.None))
    {
        Console.Error.WriteLine("scan handoff incomplete");
        return 3;
    }

    return 0;
}
catch (Exception ex)
{
    Console.Error.WriteLine(ex.GetType().Name);
    return 3;
}

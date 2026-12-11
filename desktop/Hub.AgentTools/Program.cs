using Hub.AgentTools;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

var workspacePath = GetOption(args, "--workspace") ?? Environment.GetEnvironmentVariable("HUB_AGENT_WORKSPACE");
if (string.IsNullOrWhiteSpace(workspacePath))
{
    Console.Error.WriteLine("Hub.AgentTools requires --workspace <directory> or HUB_AGENT_WORKSPACE.");
    return 2;
}

AgentWorkspace workspace;
try
{
    var launchDirectory = Path.GetFullPath(Directory.GetCurrentDirectory());
    var fullWorkspacePath = Path.GetFullPath(workspacePath, launchDirectory);
    var relativeToLaunchDirectory = Path.GetRelativePath(launchDirectory, fullWorkspacePath);
    if (Path.IsPathRooted(relativeToLaunchDirectory)
        || relativeToLaunchDirectory == ".."
        || relativeToLaunchDirectory.StartsWith("../", StringComparison.Ordinal)
        || relativeToLaunchDirectory.StartsWith("..\\", StringComparison.Ordinal))
    {
        throw new WorkspaceAccessException("Workspace must be the launch directory or one of its descendants.");
    }

    workspace = new AgentWorkspace(fullWorkspacePath);
}
catch (Exception exception)
{
    Console.Error.WriteLine($"Hub.AgentTools workspace rejected: {exception.Message}");
    return 2;
}

var builder = Host.CreateApplicationBuilder(Array.Empty<string>());
builder.Logging.ClearProviders();
builder.Logging.AddConsole(options =>
{
    options.LogToStandardErrorThreshold = LogLevel.Trace;
});

builder.Services.AddSingleton(workspace);
builder.Services.AddSingleton(DocumentOcrOptions.FromEnvironment());
builder.Services.AddSingleton<DocumentToolService>();
var activityTracker = new AgentToolsActivityTracker(TimeProvider.System);
builder.Services.AddSingleton(activityTracker);
var callToolSerializationFilter = new McpCallToolSerializationFilter(activityTracker);
builder.Services.AddSingleton(callToolSerializationFilter);
var boundedInput = new BoundedMcpInputStream(Console.OpenStandardInput(), activityTracker);
builder.Services.AddMcpServer()
    .WithStreamServerTransport(boundedInput, new BufferedStream(Console.OpenStandardOutput()))
    .WithRequestFilters(filters => filters.AddCallToolFilter(callToolSerializationFilter.Wrap))
    .WithTools<HubDocumentTools>();

var app = builder.Build();
var idleWindow = AgentToolsIdleWatchdog.ParseIdleWindowMinutes(Environment.GetEnvironmentVariable("HUB_AGENTTOOLS_IDLE_SHUTDOWN_MINUTES"));
if (idleWindow is { } window)
{
    // Disabled unless explicitly configured: on-demand revival of a disconnected server
    // requires a host runtime whose MCP resilience contract retains tools across the
    // disconnect and reconnects lazily (upstream v2.4.5+). The graceful path stops the host
    // so stdin/stdout close exactly as they do on a parent-initiated shutdown; the hard
    // fallback only backstops a stuck transport read.
    var lifetime = app.Services.GetRequiredService<Microsoft.Extensions.Hosting.IHostApplicationLifetime>();
    var watchdog = new AgentToolsIdleWatchdog(activityTracker, window);
    _ = Task.Run(async () =>
    {
        await watchdog.RunAsync(
            () =>
            {
                lifetime.StopApplication();
                _ = Task.Run(async () =>
                {
                    await Task.Delay(TimeSpan.FromSeconds(10));
                    Environment.Exit(0);
                });
                return Task.CompletedTask;
            },
            lifetime.ApplicationStopping);
    });
}

await app.RunAsync();
return 0;

static string? GetOption(string[] args, string name)
{
    for (var index = 0; index < args.Length; index++)
    {
        if (string.Equals(args[index], name, StringComparison.Ordinal) && index + 1 < args.Length)
        {
            return args[index + 1];
        }
    }

    return null;
}

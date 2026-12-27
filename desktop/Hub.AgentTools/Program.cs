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
var callToolSerializationFilter = new McpCallToolSerializationFilter();
builder.Services.AddSingleton(callToolSerializationFilter);
var boundedInput = new BoundedMcpInputStream(Console.OpenStandardInput());
builder.Services.AddMcpServer()
    .WithStreamServerTransport(boundedInput, new BufferedStream(Console.OpenStandardOutput()))
    .WithRequestFilters(filters => filters.AddCallToolFilter(callToolSerializationFilter.Wrap))
    .WithTools<HubDocumentTools>(HubDocumentTools.CreateToolJsonOptions());

await builder.Build().RunAsync();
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

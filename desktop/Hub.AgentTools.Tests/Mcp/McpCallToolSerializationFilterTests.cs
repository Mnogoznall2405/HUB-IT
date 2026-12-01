using Hub.AgentTools;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;
using Xunit;

namespace Hub.AgentTools.Tests.Mcp;

public sealed class McpCallToolSerializationFilterTests
{
    [Fact]
    public async Task Filter_SerializesConcurrentCallToolHandlers()
    {
        var filter = new McpCallToolSerializationFilter();
        var activeHandlers = 0;
        var maximumActiveHandlers = 0;
        McpRequestHandler<CallToolRequestParams, CallToolResult> inner = async (_, cancellationToken) =>
        {
            var active = Interlocked.Increment(ref activeHandlers);
            var observed = active;
            while (true)
            {
                var current = Volatile.Read(ref maximumActiveHandlers);
                if (observed <= current || Interlocked.CompareExchange(ref maximumActiveHandlers, observed, current) == current)
                {
                    break;
                }
            }

            await Task.Delay(50, cancellationToken);
            Interlocked.Decrement(ref activeHandlers);
            return new CallToolResult();
        };

        var wrapped = filter.Wrap(inner);
        await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => wrapped(null!, CancellationToken.None).AsTask()));

        Assert.Equal(1, maximumActiveHandlers);
    }
}

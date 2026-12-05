namespace Hub.Assistant.Preflight.Core;

public static class FollowUpGaps
{
    public static IReadOnlyList<FollowUpGap> Foundation { get; } =
    [
        new FollowUpGap
        {
            Id = "payload-manifest.verification",
            DesignSequence = 2,
            Reason = "Requires payload-manifest.json generation and artifact manifest wiring in the diagnostic payload build.",
        },
        new FollowUpGap
        {
            Id = "opencode.bun-shim-canary",
            DesignSequence = 6,
            Reason = "Requires the pinned OpenCode runtime artifact manifest and packaged bun/pipe-shim payload; no LLM invocation is permitted.",
        },
        new FollowUpGap
        {
            Id = "agenttools.mcp-stdio-canary",
            DesignSequence = 7,
            Reason = "Requires Hub.AgentTools folder-based self-contained win-x64 packaging in the integration payload.",
        },
        new FollowUpGap
        {
            Id = "webview2.hidden-instance-navigation",
            DesignSequence = 8,
            Reason = "Requires an STA/windowing path and a hidden WebView2 environment; this foundation pass performs loader/API and registry detection only.",
        },
        new FollowUpGap
        {
            Id = "policy.event-log-correlation",
            DesignSequence = 10,
            Reason = "Requires timestamp-correlated AppLocker and CodeIntegrity event evidence collection; registry indicators in this report are explicitly non-authoritative.",
        },
    ];
}

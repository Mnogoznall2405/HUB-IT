namespace Hub.AgentIsolation;

public sealed record OpenCodeApiRequestMetadata(
    string Method,
    string Path,
    IReadOnlyList<KeyValuePair<string, string>> Headers,
    byte[]? Body = null);

public sealed record OpenCodeApiResponseMetadata(
    int Status,
    string StatusText,
    IReadOnlyList<KeyValuePair<string, string>> Headers);

public sealed record OpenCodePipeErrorInfo(string Code, string Message);

public sealed class OpenCodePipeBrokerException : InvalidOperationException
{
    public OpenCodePipeBrokerException(string code, string message)
        : base(message)
    {
        Code = code;
    }

    public OpenCodePipeBrokerException(string code, string message, Exception innerException)
        : base(message, innerException)
    {
        Code = code;
    }

    public string Code { get; }
}

public enum OpenCodePipeBrokerState
{
    Created = 0,
    Starting = 1,
    Running = 2,
    Shutdown = 3,
    Faulted = 4,
    Disposed = 5,
}

public sealed record OpenCodePipeBrokerOptions
{
    private static readonly TimeSpan MaxTimeout = TimeSpan.FromHours(1);

    public IReadOnlyList<string> InitEnvironmentAllowlist { get; init; } = [];
    public string? InitConfigJson { get; init; }
    public string IsolatedWorkingDirectory { get; init; } = Environment.CurrentDirectory;
    public OpenCodeApiPolicyOptions ApiPolicy { get; init; } = new();
    internal Action<string, string>? ExecutionSucceeded { get; init; }
    internal Uri? WebSearchEndpoint { get; init; }
    internal bool EnableWebfetch { get; init; }
    public OpenCodeEgressAuditCallback? EgressAuditCallback { get; init; }
    /// <summary>Host-only mail intent binder invoked at broker egress for the marked MCP transport.</summary>
    internal Func<OpenCodeEgressRequestMetadata, OpenCodeEgressPermit, byte[]?, CancellationToken, Task<OpenCodeEgressPermit>>? BindMailIntentAsync { get; init; }
    public TimeSpan HandshakeTimeout { get; init; } = TimeSpan.FromSeconds(5);
    public TimeSpan ControlWriteTimeout { get; init; } = TimeSpan.FromSeconds(5);
    public int MaxQueuedWriteFrames { get; init; } = 256;
    public int MaxQueuedWriteBytes { get; init; } = 4 * 1024 * 1024;
    internal const int DefaultWriteBytesPerStream = 1024 * 1024;
    public int MaxQueuedWriteBytesPerStream { get; init; } = DefaultWriteBytesPerStream;

    public int MaxActiveApiStreams { get; init; } = 16;
    public int MaxApiRequestBodyBytes { get; init; } = 512 * 1024;
    internal const int DefaultApiRequestFrameBytes = 768 * 1024;
    public int MaxApiRequestFrameBytes { get; init; } = DefaultApiRequestFrameBytes;
    public int MaxApiPathBytes { get; init; } = 2048;
    public int MaxApiResponseBodyBytes { get; init; } = 8 * 1024 * 1024;
    public int MaxApiResponseMetadataBytes { get; init; } = 16 * 1024;
    public int MaxApiResponseDataFrameBytes { get; init; } = 64 * 1024;
    public int MaxApiResponseBufferedFrames { get; init; } = 16;
    public int MaxApiErrorsPerStream { get; init; } = 8;
    public int MaxPostCancelDrainFrames { get; init; } = 64;
    public int MaxCanceledApiStreams { get; init; } = 64;
    public long MaxPostCancelDrainBytes { get; init; } = 2 * 1024 * 1024;

    public int MaxActiveEgressStreams { get; init; } = 8;
    public int MaxDrainingEgressStreams { get; init; } = 16;
    public int MaxEgressMetadataBytes { get; init; } = 16 * 1024;
    public int MaxEgressUrlBytes { get; init; } = 2048;
    public int MaxEgressRequestBodyBytes { get; init; } = 6 * 1024 * 1024;
    public int MaxTotalEgressBufferedBodyBytes { get; init; } = 16 * 1024 * 1024;
    public int MaxEgressRequestDataFrameBytes { get; init; } = 64 * 1024;
    public long MaxEgressDrainBytes { get; init; } = 2 * 1024 * 1024;
    public TimeSpan MaxEgressRequestedTimeout { get; init; } = TimeSpan.FromMinutes(15);

    public int MaxIngressFramesPerWindow { get; init; } = 512;
    public long MaxIngressBytesPerWindow { get; init; } = 32 * 1024 * 1024;
    public TimeSpan IngressAccountingWindow { get; init; } = TimeSpan.FromSeconds(1);

    public int MaxHeaderCount { get; init; } = 64;
    public int MaxHeaderNameBytes { get; init; } = 128;
    public int MaxHeaderValueBytes { get; init; } = 4096;
    public int MaxHeaderTotalBytes { get; init; } = 8192;

    public void Validate()
    {
        ValidateTimeout(HandshakeTimeout, nameof(HandshakeTimeout));
        ValidateTimeout(ControlWriteTimeout, nameof(ControlWriteTimeout));
        ValidateTimeout(MaxEgressRequestedTimeout, nameof(MaxEgressRequestedTimeout));
        ValidatePositive(MaxQueuedWriteFrames, nameof(MaxQueuedWriteFrames));
        ValidatePositive(MaxQueuedWriteBytes, nameof(MaxQueuedWriteBytes));
        ValidatePositive(MaxQueuedWriteBytesPerStream, nameof(MaxQueuedWriteBytesPerStream));
        if (MaxQueuedWriteBytesPerStream > MaxQueuedWriteBytes)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxQueuedWriteBytesPerStream), "The per-stream write queue limit cannot exceed the total write queue limit.");
        }

        ValidatePositive(MaxActiveApiStreams, nameof(MaxActiveApiStreams));
        ValidatePositive(MaxApiRequestBodyBytes, nameof(MaxApiRequestBodyBytes));
        ValidatePositive(MaxApiRequestFrameBytes, nameof(MaxApiRequestFrameBytes));
        ValidatePositive(MaxApiPathBytes, nameof(MaxApiPathBytes));
        ValidatePositive(MaxApiResponseBodyBytes, nameof(MaxApiResponseBodyBytes));
        ValidatePositive(MaxApiResponseMetadataBytes, nameof(MaxApiResponseMetadataBytes));
        ValidatePositive(MaxApiResponseDataFrameBytes, nameof(MaxApiResponseDataFrameBytes));
        ValidatePositive(MaxApiResponseBufferedFrames, nameof(MaxApiResponseBufferedFrames));
        ValidatePositive(MaxApiErrorsPerStream, nameof(MaxApiErrorsPerStream));
        ValidatePositive(MaxPostCancelDrainFrames, nameof(MaxPostCancelDrainFrames));
        ValidatePositive(MaxCanceledApiStreams, nameof(MaxCanceledApiStreams));
        if (MaxPostCancelDrainBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxPostCancelDrainBytes));
        }

        ValidatePositive(MaxActiveEgressStreams, nameof(MaxActiveEgressStreams));
        ValidatePositive(MaxDrainingEgressStreams, nameof(MaxDrainingEgressStreams));
        ValidatePositive(MaxEgressMetadataBytes, nameof(MaxEgressMetadataBytes));
        ValidatePositive(MaxEgressUrlBytes, nameof(MaxEgressUrlBytes));
        ValidatePositive(MaxEgressRequestBodyBytes, nameof(MaxEgressRequestBodyBytes));
        ValidatePositive(MaxTotalEgressBufferedBodyBytes, nameof(MaxTotalEgressBufferedBodyBytes));
        ValidatePositive(MaxEgressRequestDataFrameBytes, nameof(MaxEgressRequestDataFrameBytes));
        if (MaxEgressDrainBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxEgressDrainBytes));
        }

        ValidatePositive(MaxIngressFramesPerWindow, nameof(MaxIngressFramesPerWindow));
        if (MaxIngressBytesPerWindow <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxIngressBytesPerWindow));
        }

        ValidateTimeout(IngressAccountingWindow, nameof(IngressAccountingWindow));
        ValidatePositive(MaxHeaderCount, nameof(MaxHeaderCount));
        ValidatePositive(MaxHeaderNameBytes, nameof(MaxHeaderNameBytes));
        ValidatePositive(MaxHeaderValueBytes, nameof(MaxHeaderValueBytes));
        ValidatePositive(MaxHeaderTotalBytes, nameof(MaxHeaderTotalBytes));

        var maxPayloadBytes = PipeFrameCodec.MaxFrameBytes - 5;
        if (MaxApiRequestFrameBytes > maxPayloadBytes
            || MaxApiResponseMetadataBytes > maxPayloadBytes
            || MaxApiResponseDataFrameBytes > maxPayloadBytes
            || MaxEgressMetadataBytes > maxPayloadBytes
            || MaxEgressRequestDataFrameBytes > maxPayloadBytes)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxApiRequestFrameBytes), "Broker frame limits cannot exceed the pipe frame payload capacity.");
        }

        if (InitEnvironmentAllowlist is null)
        {
            throw new ArgumentNullException(nameof(InitEnvironmentAllowlist));
        }

        if (InitConfigJson is not null && System.Text.Encoding.UTF8.GetByteCount(InitConfigJson) > 64 * 1024)
        {
            throw new ArgumentOutOfRangeException(nameof(InitConfigJson), "The init config is bounded to 64 KiB.");
        }

        if (string.IsNullOrWhiteSpace(IsolatedWorkingDirectory))
        {
            throw new ArgumentNullException(nameof(IsolatedWorkingDirectory));
        }

        _ = OpenCodeApiPolicy.NormalizeDirectory(IsolatedWorkingDirectory);
        ArgumentNullException.ThrowIfNull(ApiPolicy);

        if (InitEnvironmentAllowlist.Count > 128)
        {
            throw new ArgumentOutOfRangeException(nameof(InitEnvironmentAllowlist), "The init environment allowlist cannot contain more than 128 entries.");
        }

        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var name in InitEnvironmentAllowlist)
        {
            if (string.IsNullOrWhiteSpace(name) || name.Length > 256 || name.Contains('=', StringComparison.Ordinal) || name.Any(char.IsControl))
            {
                throw new ArgumentOutOfRangeException(nameof(InitEnvironmentAllowlist), "Environment allowlist entries must be non-empty names without '=' or control characters.");
            }

            if (!names.Add(name))
            {
                throw new ArgumentOutOfRangeException(nameof(InitEnvironmentAllowlist), "Environment allowlist entries must be unique.");
            }
        }
    }

    private static void ValidatePositive(int value, string name)
    {
        if (value <= 0)
        {
            throw new ArgumentOutOfRangeException(name);
        }
    }

    private static void ValidateTimeout(TimeSpan value, string name)
    {
        if (value <= TimeSpan.Zero || value > MaxTimeout)
        {
            throw new ArgumentOutOfRangeException(name);
        }
    }
}

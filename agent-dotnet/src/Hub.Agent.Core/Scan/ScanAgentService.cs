using System.Globalization;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.Win32;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Inventory.Collectors;
using Hub.Agent.Core.Support;
using Hub.Agent.Core.Transport;

namespace Hub.Agent.Core.Scan;

public sealed record ScanRunStats(
    [property: JsonRequired] int Scanned,
    [property: JsonRequired] int Queued,
    [property: JsonRequired] int Skipped,
    [property: JsonRequired] int AnalysisIncomplete,
    [property: JsonRequired] int Incidents,
    [property: JsonRequired] string Phase,
    int LocalClean = 0);

/// <summary>
/// DLP scan agent (parity with scan_agent/agent.py): task polling, local strict
/// patterns for text files, document upload for PDF/Office/images, durable outbox.
/// PDF text-layer matching is local; the Scan server performs OCR on the uploaded slice.
/// </summary>
public sealed partial class ScanAgentService : IDisposable
{
    private static readonly HashSet<string> TextExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".txt", ".csv", ".log", ".json", ".xml", ".ini", ".conf", ".md", ".rtf",
    };

    private static readonly HashSet<string> ImageExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".bmp", ".webp",
    };

    private static readonly HashSet<string> OfficeExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".doc", ".docx", ".odt", ".xls", ".xlsx", ".ods", ".ppt", ".pptx", ".odp",
    };

    private const string AnalysisVersion = "scan-ocr3-text10-rus-v9";
    private const int MaxMatches = 100;

    private readonly AgentLog _log;
    private readonly string _serverBase;
    private readonly Action<string>? _inventoryKeyUpdater;
    private readonly string _agentEnvFile;
    private readonly string? _scanEnvFile;
    private string _apiKey;
    private readonly int _pollSeconds;
    private readonly int _drainSeconds;
    private readonly int _jitterSeconds;
    private readonly long _maxFileBytes;
    private readonly string _agentId;
    private readonly string _patternsFile;
    private readonly string _extraRoots;
    private readonly string _outboxPending;
    private readonly string _outboxDead;
    private readonly ScanTaskResultOutbox _taskResults;
    private readonly string _stateFile;
    private readonly string _statusFile;
    private readonly string _hostname;
    private readonly string _programDataRoot;

    private readonly HttpClient _http;
    private readonly HttpClient _downloadHttp;
    private ScanPatternEngine? _engine;
    private CancellationTokenSource? _cancellation;
    private Task? _loop;
    private long? _lastIngestOkAt;
    private sealed record HeartbeatSample(long At, bool Accepted, long? LastOkAt);
    private HeartbeatSample? _heartbeat;

    internal JsonObject? HeartbeatObservation()
    {
        var sample = Volatile.Read(ref _heartbeat);
        if (sample is null) return null;
        return new JsonObject
        {
            ["at"] = sample.At,
            ["accepted"] = sample.Accepted,
            ["last_ok_at"] = sample.LastOkAt,
            ["version"] = AgentVersion.Value,
        };
    }

    private void RecordHeartbeat(bool accepted)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var lastOk = accepted ? now : Volatile.Read(ref _heartbeat)?.LastOkAt;
        Volatile.Write(ref _heartbeat, new HeartbeatSample(now, accepted, lastOk));
    }

    private bool Acknowledged(string body)
    {
        try
        {
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            return root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty("success", out var ok) && ok.ValueKind == JsonValueKind.True
                && root.TryGetProperty("agent_id", out var id) && id.ValueKind == JsonValueKind.String
                && string.Equals(id.GetString(), _agentId, StringComparison.OrdinalIgnoreCase);
        }
        catch (JsonException) { return false; }
    }

    private string _lastError = string.Empty;
    private int _serverQueuePending;

    public ScanAgentService(AgentPaths paths, AgentLog log, Action<string>? inventoryKeyUpdater = null)
        : this(paths, log, inventoryKeyUpdater, null, null, null, null, null)
    {
    }

    internal ScanAgentService(
        AgentPaths paths,
        AgentLog log,
        Action<string>? inventoryKeyUpdater,
        HttpMessageHandler? messageHandler,
        string? serverBaseOverride,
        string? scanApiKeyOverride,
        string? agentEnvFileOverride,
        string? scanEnvFileOverride,
        string? hostnameOverride = null)
    {
        _log = log;
        _inventoryKeyUpdater = inventoryKeyUpdater;
        _http = messageHandler is null
            ? new HttpClient { Timeout = TimeSpan.FromSeconds(120) }
            : new HttpClient(messageHandler) { Timeout = TimeSpan.FromSeconds(120) };
        _downloadHttp = messageHandler is null
            ? new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = Timeout.InfiniteTimeSpan }
            : new HttpClient(messageHandler, disposeHandler: false) { Timeout = Timeout.InfiniteTimeSpan };
        Enabled = Text.Truthy(Environment.GetEnvironmentVariable("ITINV_SCAN_ENABLED"), true);
        _serverBase = (Text.Sanitize(serverBaseOverride) is { Length: > 0 } overrideUrl
            ? overrideUrl
            : Text.Sanitize(Environment.GetEnvironmentVariable("SCAN_AGENT_SERVER_BASE")) is { Length: > 0 } baseUrl
                ? baseUrl
                : "https://hubit.zsgp.ru/api/v1/scan").TrimEnd('/');
        _apiKey = Text.Sanitize(scanApiKeyOverride).Length > 0
            ? Text.Sanitize(scanApiKeyOverride)
            : Text.Sanitize(Environment.GetEnvironmentVariable("SCAN_AGENT_API_KEY"));
        _pollSeconds = Math.Max(30, Text.ToInt(Environment.GetEnvironmentVariable("SCAN_AGENT_POLL_INTERVAL_SEC"), 600));
        _drainSeconds = Math.Clamp(Text.ToInt(Environment.GetEnvironmentVariable("SCAN_AGENT_OUTBOX_DRAIN_INTERVAL_SEC"), 10), 1, 3600);
        _jitterSeconds = Math.Clamp(Text.ToInt(Environment.GetEnvironmentVariable("SCAN_AGENT_POLL_JITTER_SEC"), 120), 0, 300);
        _maxFileBytes = Math.Max(1, Text.ToInt(Environment.GetEnvironmentVariable("SCAN_AGENT_MAX_FILE_MB"), 50)) * 1024L * 1024L;
        _extraRoots = Text.Sanitize(Environment.GetEnvironmentVariable("SCAN_AGENT_EXTRA_ROOTS"));
        _programDataRoot = paths.ProgramDataRoot;
        // Use the Inventory identity: NetBIOS truncates longer hostnames to 15 characters.
        _hostname = hostnameOverride ?? HostCollector.Hostname();
        // The server binds keys and outstanding tasks to the original machine ID.
        // A longer DNS name is display data, not a new enrollment.
        _agentId = Environment.MachineName.ToLowerInvariant();
        var explicitAgentEnv = agentEnvFileOverride is null
            ? Text.Sanitize(Environment.GetEnvironmentVariable("ITINV_AGENT_ENV_FILE"))
            : agentEnvFileOverride.Trim();
        _agentEnvFile = explicitAgentEnv.Length > 0
            ? explicitAgentEnv
            : Path.Combine(paths.AgentRoot, ".env");
        var explicitScanEnv = scanEnvFileOverride is null
            ? Text.Sanitize(Environment.GetEnvironmentVariable("SCAN_AGENT_ENV_FILE"))
            : scanEnvFileOverride.Trim();
        _scanEnvFile = explicitScanEnv.Length > 0 ? explicitScanEnv : null;

        var patterns = Text.Sanitize(Environment.GetEnvironmentVariable("SCAN_AGENT_PATTERNS_FILE"));
        _patternsFile = patterns.Length > 0
            ? (Path.IsPathFullyQualified(patterns) ? patterns : Path.GetFullPath(patterns))
            : Path.Combine(AppContext.BaseDirectory, "patterns_strict.yaml");

        _outboxPending = Path.Combine(paths.ScanAgentRoot, "outbox", "pending");
        _outboxDead = Path.Combine(paths.ScanAgentRoot, "outbox", "dead_letter");
        _taskResults = new ScanTaskResultOutbox(paths.ScanAgentRoot, log);
        _stateFile = Path.Combine(paths.ScanAgentRoot, "scan_agent_state.json");
        _statusFile = Path.Combine(paths.ScanAgentRoot, "scan_agent_status.json");

        if (Enabled)
        {
            Directory.CreateDirectory(_outboxPending);
            Directory.CreateDirectory(_outboxDead);
        }
    }

    public bool Enabled { get; }

    internal string CurrentApiKey => Volatile.Read(ref _apiKey);

    public bool IsRunning => _loop is { IsCompleted: false };

    internal void LoadPatternsForTests()
    {
        _engine ??= ScanPatternEngine.Load(_patternsFile, _log);
    }

    public void Start()
    {
        if (!Enabled || CurrentApiKey.Length == 0 || _loop is not null)
        {
            if (Enabled && CurrentApiKey.Length == 0)
            {
                _log.Error("Scan sidecar is disabled: SCAN_AGENT_API_KEY is not configured");
            }

            return;
        }

        _engine = ScanPatternEngine.Load(_patternsFile, _log);
        _cancellation = new CancellationTokenSource();
        Volatile.Write(ref _heartbeat, null);
        _loop = Task.Run(() => RunAsync(_cancellation.Token));
    }

    public void Stop()
    {
        try
        {
            _cancellation?.Cancel();
            _loop?.Wait(TimeSpan.FromSeconds(5));
        }
        catch (Exception)
        {
            // best effort
        }
        finally
        {
            _cancellation?.Dispose();
            _cancellation = null;
            _loop = null;
        }
    }

    private async Task RunAsync(CancellationToken cancellationToken)
    {
        _log.Info($"Scan sidecar started: server={_serverBase} poll={_pollSeconds}s drain={_drainSeconds}s patterns={_patternsFile}");
        var nextPoll = 0L;
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                if (Environment.TickCount64 >= nextPoll)
                {
                    nextPoll = Environment.TickCount64 + 1000L * (_pollSeconds + Random.Shared.Next(0, _jitterSeconds + 1));
                    await SendHeartbeatAsync(cancellationToken).ConfigureAwait(false);
                    await PollTasksAsync(cancellationToken).ConfigureAwait(false);
                }

                await DrainOutboxAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _lastError = $"SCAN_LOOP_ERROR:{ex.GetType().Name}";
                _log.Exception("Scan sidecar cycle failed", ex);
            }

            var delayMs = Math.Clamp(nextPoll - Environment.TickCount64, 1L, _drainSeconds * 1000L);
            try
            {
                await Task.Delay(TimeSpan.FromMilliseconds(delayMs), cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    internal async Task<bool> SendHeartbeatAsync(CancellationToken cancellationToken)
    {
        try
        {
            await ProcessPendingUpdateAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _log.Warn($"Pending update verify failed: {ex.Message}");
        }

        var outboxDepth = CountJsonFiles(_outboxPending);
        var deadDepth = CountJsonFiles(_outboxDead);
        var oldestOutboxAge = OldestOutboxAgeSeconds();
        var serverQueuePending = Volatile.Read(ref _serverQueuePending);
        var serverQueueSlowThreshold = Math.Max(1, Text.ToInt(Environment.GetEnvironmentVariable("SCAN_AGENT_SERVER_QUEUE_SLOW_THRESHOLD"), 2000));
        var supportedFormats = TextExtensions
            .Concat(ImageExtensions)
            .Concat(OfficeExtensions)
            .Append(".pdf")
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(value => value, StringComparer.Ordinal)
            .ToArray();
        var payload = new JsonObject
        {
            ["agent_id"] = _agentId,
            ["hostname"] = _hostname,
            ["branch"] = Text.Sanitize(Environment.GetEnvironmentVariable("SCAN_AGENT_BRANCH")),
            ["ip_address"] = HostCollector.ActiveIpv4().FirstOrDefault() ?? string.Empty,
            ["version"] = AgentVersion.Value,
            ["status"] = "online",
            ["queue_pending"] = outboxDepth,
            ["last_seen_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            ["metadata"] = new JsonObject
            {
                ["mac_address"] = HostCollector.MacAddress(),
                ["hub_desktop"] = JsonSerializer.SerializeToNode(DesktopObservation.Read()),
                ["watchdog_enabled"] = false,
                ["analysis_version"] = AnalysisVersion,
                ["ocr_page_limit"] = PdfWorker.OcrPageLimit,
                ["text_page_limit"] = PdfWorker.TextPageLimit,
                ["supported_formats"] = JsonSerializer.SerializeToNode(supportedFormats),
                ["outbox_depth"] = outboxDepth,
                ["dead_letter_depth"] = deadDepth,
                ["last_ingest_ok_at"] = _lastIngestOkAt,
                ["last_error"] = _lastError,
                ["outbox_oldest_age_sec"] = oldestOutboxAge,
                ["outbox_stale"] = oldestOutboxAge is >= 1800,
                ["server_queue_pending"] = serverQueuePending,
                ["outbox_mode"] = serverQueuePending >= serverQueueSlowThreshold ? "slow" : "fast",
            },
        };

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"{_serverBase}/heartbeat")
            {
                Content = new StringContent(payload.ToJsonString(), Encoding.UTF8, "application/json"),
            };
            request.Headers.Add("X-API-Key", CurrentApiKey);
            using var response = await _http.SendAsync(request, cancellationToken).ConfigureAwait(false);
            var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            NoteServerQueue(body);
            // A legacy HTTP success is not evidence that this server acknowledged our heartbeat.
            RecordHeartbeat(response.IsSuccessStatusCode && Acknowledged(body));
            if ((int)response.StatusCode >= 300)
            {
                _lastError = $"HEARTBEAT_HTTP_{(int)response.StatusCode}";
                _log.Warn($"Scan heartbeat failed status={(int)response.StatusCode}");
                return false;
            }

            return true;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            RecordHeartbeat(false);
            _lastError = $"HEARTBEAT_ERR:{ex.GetType().Name}";
            _log.Warn($"Scan heartbeat error: {ex.Message}");
            return false;
        }
    }

    private string PendingUpdateMarkerPath => Path.Combine(_programDataRoot, "AgentUpgrade", "pending_update.json");
    private string PendingUpdatePackageRoot => Path.Combine(_programDataRoot, "AgentUpgrade", "package");

    internal async Task ProcessPendingUpdateAsync(CancellationToken cancellationToken)
    {
        if (!File.Exists(PendingUpdateMarkerPath))
        {
            return;
        }

        JsonObject? marker;
        string exitPath;
        string taskId;
        string msiPath;
        string sha;
        string status;
        bool terminal;
        string error;
        JsonObject result;
        using (var owner = TryEnterUpdate())
        {
            if (owner is null)
            {
                _log.Warn("Pending update processing deferred: update lock is busy or untrusted");
                return;
            }

            marker = ReadPendingUpdateMarker();
            if (marker is null)
            {
                return;
            }

            exitPath = SafeUpdateFilePath(Text.Sanitize(marker["exit_code_path"]?.ToString())) ?? string.Empty;
            if (exitPath.Length == 0)
            {
                return;
            }

            var savedFailure = marker["failure_receipt"] as JsonObject;
            var exitCode = savedFailure is null ? ReadMsiExitCode(exitPath) : 1603;
            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            var firstExit = exitCode is not null && Text.ToLong(marker["exit_recorded_at"], 0) <= 0;
            if (firstExit)
            {
                marker["exit_recorded_at"] = now;
                marker["msi_exit_code"] = exitCode;
            }

            var decision = EvaluatePendingUpdate(marker, exitCode, AgentVersion.Value, now);
            if (exitCode == 1603)
            {
                var failure = savedFailure is null
                    ? ReadInstallerFailure(marker["log_path"]?.ToString(), exitPath)
                    : MsiFailure.Restore(savedFailure["action"]?.ToString() ?? string.Empty,
                        (savedFailure["custom_code"] as JsonValue)?.TryGetValue<int>(out var code) == true ? code : null);
                if (failure != null)
                {
                    var diagnostic = new JsonObject { ["action"] = failure.Action };
                    if (failure.CustomCode is int customCode) diagnostic["custom_code"] = customCode;
                    decision["msi_diagnostic"] = diagnostic;
                }
                if (savedFailure is null)
                {
                    var receipt = FailureBinding(marker);
                    receipt["action"] = failure?.Action;
                    receipt["custom_code"] = failure?.CustomCode;
                    marker["failure_receipt"] = receipt;
                    marker["msi_exit_code"] = 1603;
                }
            }
            if (firstExit || (exitCode == 1603 && savedFailure is null))
                AtomicFile.WriteAllText(PendingUpdateMarkerPath, marker.ToJsonString());

            taskId = Text.Sanitize(marker["task_id"]?.ToString());
            if (taskId.Length == 0)
            {
                _log.Warn("Pending update marker retained: missing task id");
                return;
            }

            msiPath = Text.Sanitize(marker["msi_path"]?.ToString());
            sha = Text.Sanitize(marker["msi_sha256"]?.ToString());
            status = Text.Sanitize(decision["status"]?.ToString());
            terminal = decision["terminal"]?.GetValue<bool>() == true;
            error = status == "failed" ? Text.Sanitize(decision["error"]?.ToString()) : string.Empty;
            result = decision.DeepClone().AsObject();
            result.Remove("terminal");
            result.Remove("status");
            result.Remove("error");
        }

        var delivered = await TaskResultAsync(taskId, status.Length > 0 ? status : "acknowledged", result, error, cancellationToken, requireAck: true)
            .ConfigureAwait(false);

        if (terminal)
        {
            if (status == "failed")
            {
                _lastError = error.Length > 0 ? error : "self_update failed";
            }

            if (delivered)
            {
                using var owner = TryEnterUpdate();
                if (owner is null)
                {
                    _log.Warn("Owned pending update marker cleanup deferred: update lock is busy or untrusted");
                }
                else
                {
                    DeleteOwnedPendingUpdateMarker(taskId, msiPath, sha, exitPath);
                }
            }

            _log.Info($"Self-update terminal status={status} verified={result["verified"]} exit={result["msi_exit_code"]}");
        }
    }

    private static MsiFailure? ReadInstallerFailure(string? logPath, string exitPath)
    {
        if (string.IsNullOrEmpty(logPath)
            || !string.Equals(logPath, Path.ChangeExtension(exitPath, ".log"), StringComparison.OrdinalIgnoreCase))
            return null;
        try
        {
            using var stream = File.Open(logPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            return MsiFailure.Read(stream);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or DecoderFallbackException)
        {
            // Diagnostics must not prevent a terminal result when a log is locked or missing.
            return null;
        }
    }

    private static JsonObject FailureBinding(JsonObject marker) => new()
    {
        ["task_id"] = marker["task_id"]?.ToString(),
        ["attempt_id"] = marker["attempt_id"]?.ToString(),
        ["msi_sha256"] = marker["msi_sha256"]?.ToString(),
        ["exit_code_path"] = marker["exit_code_path"]?.ToString(),
        ["launched_at"] = marker["launched_at"]?.DeepClone(),
    };

    private JsonObject? ReadPendingUpdateMarker()
    {
        try
        {
            var markerPath = PendingUpdateMarkerPath;
            if (!File.Exists(markerPath))
            {
                return null;
            }

            if (!TryValidatePendingUpdateStorage())
            {
                _log.Warn("Pending update marker ignored: staging is not trusted");
                return null;
            }

            var info = new FileInfo(markerPath);
            if (info.Length <= 0 || info.Length > 64 * 1024)
            {
                _log.Warn("Pending update marker ignored: invalid size");
                return null;
            }

            if (JsonNode.Parse(File.ReadAllText(markerPath)) is not JsonObject source)
            {
                return null;
            }

            string BoundedString(string name, int maxLength)
            {
                var value = Text.Sanitize(source[name]?.ToString());
                return value.Length > maxLength ? string.Empty : value;
            }

            var marker = new JsonObject
            {
                ["task_id"] = BoundedString("task_id", 128),
                ["expected_version"] = BoundedString("expected_version", 64),
                ["previous_version"] = BoundedString("previous_version", 64),
                ["msi_sha256"] = BoundedString("msi_sha256", 64).ToLowerInvariant(),
                ["launched_at"] = Math.Max(0, Text.ToLong(source["launched_at"], 0)),
                ["exit_recorded_at"] = Math.Max(0, Text.ToLong(source["exit_recorded_at"], 0)),
                ["attempt_id"] = BoundedString("attempt_id", 64),
            };

            var sha = marker["msi_sha256"]!.GetValue<string>();
            if (sha.Length != 64 || sha.Any(symbol => !Uri.IsHexDigit(symbol)))
            {
                _log.Warn("Pending update marker ignored: invalid SHA256");
                return null;
            }

            var msiPath = SafeUpdateFilePath(BoundedString("msi_path", 1024));
            var exitPath = SafeUpdateFilePath(BoundedString("exit_code_path", 1024));
            var logPath = SafeUpdateFilePath(BoundedString("log_path", 1024));
            if (msiPath is null || exitPath is null)
            {
                _log.Warn("Pending update marker ignored: unsafe package path");
                return null;
            }

            marker["msi_path"] = msiPath;
            marker["exit_code_path"] = exitPath;
            marker["log_path"] = logPath ?? string.Empty;
            // Only replay a recorded failure for this exact attempt. Never infer success from the marker.
            if (source["failure_receipt"] is JsonObject receipt
                && Text.ToLong(source["msi_exit_code"], -1) == 1603
                && Text.ToLong(marker["exit_recorded_at"], 0) > 0
                && FailureBinding(marker).All(pair => JsonNode.DeepEquals(receipt[pair.Key], pair.Value)))
            {
                marker["failure_receipt"] = receipt.DeepClone();
            }
            return marker;
        }
        catch (Exception ex)
        {
            _log.Warn($"Pending update marker ignored: {ex.GetType().Name}");
            return null;
        }
    }

    private string? SafeUpdateFilePath(string rawPath)
    {
        try
        {
            if (rawPath.Length == 0 || rawPath.Any(char.IsControl) || !Path.IsPathFullyQualified(rawPath))
            {
                return null;
            }

            var root = Path.GetFullPath(PendingUpdatePackageRoot)
                .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                + Path.DirectorySeparatorChar;
            var fullPath = Path.GetFullPath(rawPath);
            if (!fullPath.StartsWith(root, StringComparison.OrdinalIgnoreCase)
                || fullPath.StartsWith(@"\\", StringComparison.Ordinal)
                || Path.GetFileName(fullPath).IndexOf(':') >= 0
                || HasReparsePoint(fullPath))
            {
                return null;
            }

            return IsTrustedExistingFile(fullPath) ? fullPath : null;
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static bool HasReparsePoint(string fullPath)
    {
        try
        {
            var root = Path.GetPathRoot(fullPath);
            if (string.IsNullOrEmpty(root))
            {
                return true;
            }

            var current = root;
            foreach (var part in fullPath[root.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
            {
                current = Path.Combine(current, part);
                if (!File.Exists(current) && !Directory.Exists(current))
                {
                    continue;
                }

                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                {
                    return true;
                }
            }
        }
        catch (Exception)
        {
            return true;
        }

        return false;
    }

    private static int? ReadMsiExitCode(string? path)
    {
        try
        {
            if (path is null || !File.Exists(path) || !IsTrustedExistingFile(path) || new FileInfo(path).Length > 256)
            {
                return null;
            }

            using var reader = new StreamReader(path);
            var line = reader.ReadLine()?.Trim();
            return int.TryParse(line, out var exitCode) ? exitCode : null;
        }
        catch (Exception)
        {
            return null;
        }
    }

    internal static JsonObject EvaluatePendingUpdate(JsonObject marker, int? exitCode, string currentVersion, long now)
    {
        const int verifyTimeoutSec = 45 * 60;
        const int postExitGraceSec = 180;
        var expected = Text.Sanitize(marker["expected_version"]?.ToString());
        var previous = Text.Sanitize(marker["previous_version"]?.ToString());
        var launchedAt = Text.ToLong(marker["launched_at"], 0);
        var result = new JsonObject
        {
            ["installer_launched"] = true,
            ["pending_update"] = true,
            ["expected_version"] = expected,
            ["previous_version"] = previous,
            ["current_version"] = currentVersion,
            ["msi_path"] = Text.Sanitize(marker["msi_path"]?.ToString()),
            ["log_path"] = Text.Sanitize(marker["log_path"]?.ToString()),
            ["msi_sha256"] = Text.Sanitize(marker["msi_sha256"]?.ToString()),
        };

        if (exitCode is null)
        {
            result["verified"] = false;
            result["msi_exit_code"] = null;
            if (launchedAt > 0 && now - launchedAt > verifyTimeoutSec)
            {
                result["phase"] = "failed";
                result["pending_update"] = false;
                result["msi_exit_class"] = "timeout";
                result["error"] = $"MSI did not finish within {verifyTimeoutSec}s";
                result["terminal"] = true;
                result["status"] = "failed";
                return result;
            }

            result["phase"] = "verifying";
            result["msi_exit_class"] = "pending";
            result["terminal"] = false;
            result["status"] = "acknowledged";
            return result;
        }

        var exitRecordedAt = Text.ToLong(marker["exit_recorded_at"], 0);
        if (exitRecordedAt <= 0)
        {
            exitRecordedAt = now;
        }

        var exitClass = ClassifyMsiExit(exitCode.Value);
        result["msi_exit_code"] = exitCode.Value;
        result["msi_exit_class"] = exitClass;
        result["exit_recorded_at"] = exitRecordedAt;

        var success = exitCode.Value is 0 or 1641 or 3010;
        var versionOk = expected.Length > 0 && string.Equals(currentVersion, expected, StringComparison.Ordinal);
        if (success && versionOk)
        {
            result["phase"] = "verified";
            result["verified"] = true;
            result["pending_update"] = false;
            result["terminal"] = true;
            result["status"] = "completed";
            return result;
        }

        if (success)
        {
            result["verified"] = false;
            if (now - exitRecordedAt < postExitGraceSec)
            {
                result["phase"] = "verifying";
                result["terminal"] = false;
                result["status"] = "acknowledged";
                return result;
            }

            result["phase"] = "failed";
            result["pending_update"] = false;
            result["error"] = $"MSI exit {exitCode.Value} ({exitClass}) but agent version is {currentVersion} (expected {expected})";
            result["terminal"] = true;
            result["status"] = "failed";
            return result;
        }

        result["phase"] = "failed";
        result["verified"] = false;
        result["pending_update"] = false;
        result["error"] = $"MSI failed with exit {exitCode.Value} ({exitClass})";
        result["terminal"] = true;
        result["status"] = "failed";
        return result;
    }

    private static string ClassifyMsiExit(int exitCode)
    {
        if (exitCode == 0)
        {
            return "success";
        }

        if (exitCode == 3010)
        {
            return "success_reboot_required";
        }

        if (exitCode == 1641)
        {
            return "success_reboot_initiated";
        }

        return exitCode switch
        {
            1603 => "fatal_install_error",
            1618 => "another_install_in_progress",
            1638 => "another_version_installed",
            _ => $"msiexec_exit_{exitCode}",
        };
    }

    private long? OldestOutboxAgeSeconds()
    {
        try
        {
            if (!Directory.Exists(_outboxPending))
            {
                return null;
            }

            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            long? oldestCreatedAt = null;
            foreach (var path in Directory.EnumerateFiles(_outboxPending, "*.json"))
            {
                long createdAt;
                var fileName = Path.GetFileName(path);
                var separator = fileName.IndexOf('_');
                if (separator > 0 && long.TryParse(fileName[..separator], out var parsed) && parsed > 0)
                {
                    createdAt = parsed;
                }
                else
                {
                    try
                    {
                        createdAt = new DateTimeOffset(File.GetCreationTimeUtc(path)).ToUnixTimeSeconds();
                    }
                    catch (Exception)
                    {
                        continue;
                    }
                }

                if (oldestCreatedAt is null || createdAt < oldestCreatedAt)
                {
                    oldestCreatedAt = createdAt;
                }
            }

            return oldestCreatedAt is null ? null : Math.Max(0, now - oldestCreatedAt.Value);
        }
        catch (Exception)
        {
            return null;
        }
    }

    private void NoteServerQueue(string body)
    {
        try
        {
            if (JsonNode.Parse(body) is not JsonObject data)
            {
                return;
            }

            foreach (var container in new[] { data, data["detail"] as JsonObject })
            {
                if (container is null)
                {
                    continue;
                }

                foreach (var key in new[] { "server_queue_pending", "total_pending" })
                {
                    if (container[key] is not null)
                    {
                        Interlocked.Exchange(ref _serverQueuePending, Math.Max(0, (int)Text.ToLong(container[key], 0)));
                        return;
                    }
                }
            }
        }
        catch (Exception)
        {
            // server queue metadata is optional
        }
    }

    private static int CountJsonFiles(string directory)
    {
        try
        {
            return Directory.Exists(directory) ? Directory.EnumerateFiles(directory, "*.json").Count() : 0;
        }
        catch (Exception)
        {
            return 0;
        }
    }

    internal async Task PollTasksAsync(CancellationToken cancellationToken)
    {
        if (_engine is null)
        {
            return;
        }

        using var owner = _taskResults.TryEnter();
        if (owner is null)
        {
            return;
        }

        var url = $"{_serverBase}/tasks/poll?agent_id={Uri.EscapeDataString(_agentId)}&limit=10";
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.Add("X-API-Key", CurrentApiKey);

        JsonNode? data;
        try
        {
            using var response = await _http.SendAsync(request, cancellationToken).ConfigureAwait(false);
            if ((int)response.StatusCode >= 300)
            {
                _log.Warn($"Task poll failed status={(int)response.StatusCode}");
                return;
            }

            var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            data = body.Length == 0 ? null : JsonNode.Parse(body);
        }
        catch (Exception ex)
        {
            _log.Warn($"Task poll error: {ex.Message}");
            return;
        }

        if (data?["tasks"] is not JsonArray tasks)
        {
            return;
        }

        foreach (var node in tasks.OfType<JsonObject>())
        {
            var taskId = Text.Sanitize(node["task_id"]?.ToString());
            var command = Text.Sanitize(node["command"]?.ToString()).ToLowerInvariant();
            var payload = node["payload"] as JsonObject;
            if (taskId.Length == 0)
            {
                continue;
            }

            try
            {
                if (command == "ping")
                {
                    await TaskResultAsync(taskId, "completed", new JsonObject { ["pong"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds() }, string.Empty, cancellationToken)
                        .ConfigureAwait(false);
                    continue;
                }

                if (command == "scan_now")
                {
                    var force = payload?["force_rescan"] is JsonValue forceValue && forceValue.TryGetValue<bool>(out var parsedForce) && parsedForce;
                    var patternIds = NormalizeStringSet(payload?["agent_pattern_ids"]);
                    var extensions = NormalizeExtensions(payload?["scan_extensions"]);
                    var redelivered = Text.ToLong(node["attempt_count"], 1) > 1;
                    QueueScanTask(taskId, force, patternIds, extensions, redelivered, cancellationToken);
                    continue;
                }

                if (command == "self_update")
                {
                    try
                    {
                        var result = await RunSelfUpdateAsync(payload, taskId, cancellationToken).ConfigureAwait(false);
                        if (result["update_busy"]?.GetValue<bool>() != true)
                        {
                            await TaskResultAsync(taskId, "acknowledged", result, string.Empty, cancellationToken).ConfigureAwait(false);
                        }
                    }
                    catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                    {
                        throw;
                    }
                    catch (Exception ex)
                    {
                        _log.Exception($"Self-update failed task_id={taskId}", ex);
                        await TaskResultAsync(taskId, "failed", null, ex.Message, cancellationToken).ConfigureAwait(false);
                    }

                    continue;
                }

                if (command == "install_package")
                {
                    await TaskResultAsync(taskId, "acknowledged", new JsonObject
                    {
                        ["phase"] = "installing",
                        ["package_id"] = Text.Sanitize(payload?["package_id"]?.ToString()),
                    }, string.Empty, cancellationToken).ConfigureAwait(false);

                    try
                    {
                        var result = await RunInstallPackageAsync(payload, cancellationToken).ConfigureAwait(false);
                        var failed = Text.Sanitize(result["phase"]?.ToString()) == "failed";
                        await TaskResultAsync(taskId, failed ? "failed" : "completed", result, failed ? "installer_failed" : string.Empty, cancellationToken)
                            .ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        _log.Exception($"Install package failed task_id={taskId}", ex);
                        await TaskResultAsync(taskId, "failed", null, ex.Message, cancellationToken).ConfigureAwait(false);
                    }

                    continue;
                }

                if (command == "rotate_key")
                {
                    await TaskResultAsync(taskId, "acknowledged", new JsonObject { ["phase"] = "rotating" }, string.Empty, cancellationToken)
                        .ConfigureAwait(false);
                    try
                    {
                        var result = RunRotateKey(payload);
                        await TaskResultAsync(taskId, "completed", result, string.Empty, cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        _log.Exception($"Key rotation failed task_id={taskId}", ex);
                        await TaskResultAsync(taskId, "failed", null, ex.Message, cancellationToken).ConfigureAwait(false);
                    }

                    continue;
                }

                if (command == "disable_message_probes")
                {
                    await TaskResultAsync(taskId, "acknowledged", new JsonObject { ["phase"] = "disabling" }, string.Empty, cancellationToken)
                        .ConfigureAwait(false);
                    var result = DisableMessageProbes();
                    await TaskResultAsync(taskId, "completed", result, string.Empty, cancellationToken).ConfigureAwait(false);
                    continue;
                }

                await TaskResultAsync(taskId, "failed", null, $"Unsupported command: {command}", cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                _log.Exception($"Task {taskId} failed", ex);
                await TaskResultAsync(taskId, "failed", null, ex.Message, cancellationToken).ConfigureAwait(false);
            }
        }
    }

    internal JsonObject RunRotateKey(JsonObject? payload)
    {
        var updates = AgentKeyRotation.Apply(payload, _agentEnvFile, _scanEnvFile);
        try
        {
            foreach (var (name, value) in updates)
            {
                Environment.SetEnvironmentVariable(name, value, EnvironmentVariableTarget.Process);
            }

            if (updates.TryGetValue("SCAN_AGENT_API_KEY", out var scanKey))
            {
                Volatile.Write(ref _apiKey, scanKey);
            }

            if (updates.TryGetValue("ITINV_AGENT_API_KEY", out var inventoryKey))
            {
                _inventoryKeyUpdater?.Invoke(inventoryKey);
            }
        }
        catch (Exception ex)
        {
            throw new InvalidOperationException("rotate_key in-memory publication failed", ex);
        }

        var agentPath = Path.GetFullPath(Environment.ExpandEnvironmentVariables(_agentEnvFile));
        var scanPath = string.IsNullOrWhiteSpace(_scanEnvFile)
            ? null
            : Path.GetFullPath(Environment.ExpandEnvironmentVariables(_scanEnvFile));
        var extraEnvFiles = new JsonArray();
        if (scanPath is not null
            && updates.ContainsKey("SCAN_AGENT_API_KEY")
            && !string.Equals(scanPath, agentPath, StringComparison.OrdinalIgnoreCase))
        {
            extraEnvFiles.Add(scanPath);
        }

        var keysUpdated = new JsonArray();
        foreach (var name in updates.Keys.OrderBy(name => name, StringComparer.Ordinal))
        {
            keysUpdated.Add(name);
        }

        _log.Info($"API key rotation persisted env={agentPath} keys={string.Join(",", updates.Keys.OrderBy(name => name, StringComparer.Ordinal))}");
        return new JsonObject
        {
            ["phase"] = "rotated",
            ["persisted"] = true,
            ["env_file"] = agentPath,
            ["extra_env_files"] = extraEnvFiles,
            ["keys_updated"] = keysUpdated,
        };
    }

    private void QueueScanTask(string taskId, bool forceRescan, HashSet<string>? patternIds,
        HashSet<string>? scanExtensions, bool redelivered, CancellationToken cancellationToken)
    {
        if (_taskResults.Exists(taskId))
        {
            return;
        }

        var waiting = new HashSet<string>(StringComparer.Ordinal);
        var resolutions = forceRescan ? new ScanResolutions(new List<ScanResolutionEvent>(), new List<ScanResolutionEvent>()) : null;
        var started = new ScanTaskReceipt(taskId, null, waiting, "SCAN_INTERRUPTED");
        if (redelivered)
        {
            PythonScanOutboxIndex index;
            try
            {
                var pendingPaths = Directory.Exists(_outboxPending)
                    ? Directory.EnumerateFiles(_outboxPending, "*.json")
                    : Enumerable.Empty<string>();
                index = PythonScanOutboxIndex.Read(pendingPaths, _log, cancellationToken);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _log.Warn($"Python scan outbox discovery deferred: {ex.GetType().Name}");
                return;
            }

            if (!index.Complete)
            {
                return;
            }

            if (index.ForTask(taskId, redelivered: true) is { } prior)
            {
                TrySaveHandoff(prior);
                return;
            }
        }

        _taskResults.Save(started);
        ScanRunStats? stats = null;
        var persistenceError = string.Empty;
        try
        {
            if (_engine is null)
            {
                persistenceError = "SCAN_ENGINE_UNAVAILABLE";
                stats = new ScanRunStats(0, 0, 0, 0, 0, "failed");
            }
            else
            {
                stats = ScanFilesToOutbox(taskId, forceRescan, patternIds, scanExtensions, waiting, resolutions, cancellationToken, out persistenceError);
            }

            _taskResults.Save(new ScanTaskReceipt(taskId, stats, waiting, persistenceError, Resolutions: resolutions));
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            try
            {
                _taskResults.Save(started);
            }
            catch (Exception ex)
            {
                _log.Warn($"Interrupted scan marker checkpoint failed task={taskId}: {ex.Message}");
            }

            throw;
        }
        catch (Exception ex)
        {
            _log.Exception($"Scan traversal failed task={taskId}", ex);
            try
            {
                _taskResults.Save(new ScanTaskReceipt(taskId, stats, waiting, "SCAN_TRAVERSAL_FAILED"));
            }
            catch (Exception saveException)
            {
                _log.Warn($"Failed scan marker checkpoint failed task={taskId}: {saveException.Message}");
            }
        }
        finally
        {
            WriteStatus();
        }
    }

    private bool TrySaveHandoff(ScanTaskReceipt receipt)
    {
        try
        {
            _taskResults.Save(receipt);
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _log.Warn($"Python scan handoff checkpoint deferred {ScanTaskResultOutbox.FileNameFor(receipt.TaskId)}: {ex.GetType().Name}");
            return false;
        }
    }

    private ScanRunStats ScanFilesToOutbox(string taskId, bool forceRescan, HashSet<string>? patternIds,
        HashSet<string>? scanExtensions, HashSet<string> waiting, ScanResolutions? resolutions,
        CancellationToken cancellationToken, out string persistenceError)
    {
        var history = ScanFileHistory.Open(_stateFile, _log);
        var scope = ScanFileHistory.Scope(patternIds, scanExtensions);
        var eventScope = scanExtensions is null ? scope : ScanFileHistory.Scope(patternIds, null);
        var version = patternIds is null || patternIds.Contains("dsp_with_exclusion") ? AnalysisVersion : "scan-ocr3-text10-rus-v8";
        var scanned = 0;
        var queued = 0;
        var skipped = 0;
        var incomplete = 0;
        var localClean = 0;
        persistenceError = string.Empty;
        var roots = TargetRoots().ToList();
        if (resolutions is not null)
        {
            history.CollectDeleted(roots, scanExtensions, resolutions.Deleted);
        }

        foreach (var root in roots)
        {
            cancellationToken.ThrowIfCancellationRequested();
            IEnumerable<string> files;
            try
            {
                files = Directory.EnumerateFiles(root, "*", new EnumerationOptions
                {
                    RecurseSubdirectories = true,
                    IgnoreInaccessible = true,
                    AttributesToSkip = FileAttributes.ReparsePoint,
                });
            }
            catch (Exception)
            {
                continue;
            }

            foreach (var path in files)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (scanned >= 20_000)
                {
                    break;
                }

                var extension = Path.GetExtension(path).ToLowerInvariant();
                if (!TextExtensions.Contains(extension) && extension != ".pdf"
                    && !ImageExtensions.Contains(extension) && !OfficeExtensions.Contains(extension))
                {
                    skipped++;
                    continue;
                }

                if (scanExtensions is not null && !scanExtensions.Contains(extension))
                {
                    skipped++;
                    continue;
                }

                FileInfo info;
                try
                {
                    info = new FileInfo(path);
                    if (!info.Exists || info.Length <= 0)
                    {
                        skipped++;
                        continue;
                    }
                }
                catch (Exception)
                {
                    skipped++;
                    continue;
                }

                var oversized = info.Length > (extension == ".pdf" ? PdfWorker.MaxInputBytes : _maxFileBytes);
                var mtime = new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeSeconds();
                if (!oversized && !forceRescan && history.IsCurrent(path, info.Length, mtime, version, scope))
                {
                    skipped++;
                    continue;
                }

                if (oversized)
                {
                    skipped++;
                }
                else
                {
                    scanned++;
                }

                (string Kind, JsonObject Payload)? payload;
                try
                {
                    payload = BuildPayload(path, info, extension, patternIds, taskId, scope, eventScope, oversized, version);
                }
                catch (Exception ex)
                {
                    incomplete++;
                    _log.Warn($"Scan file failed {path}: {ex.Message}");
                    continue;
                }

                if (payload is null)
                {
                    skipped++;
                    localClean++;
                    if (resolutions is not null
                        && patternIds is null
                        && _engine is { Complete: true }
                        && _engine.Patterns.Count > 0)
                    {
                        TryAddCleanedTextEvent(history, path, info, resolutions.Cleaned);
                    }

                    continue;
                }

                string eventName;
                try
                {
                    eventName = Enqueue(payload.Value.Kind, payload.Value.Payload);
                    waiting.Add(eventName);
                }
                catch (Exception ex)
                {
                    incomplete++;
                    persistenceError = "OUTBOX_PERSISTENCE_FAILED";
                    _log.Warn($"Scan outbox persistence failed {path}: {ex.Message}");
                    continue;
                }

                queued++;
                if (payload.Value.Payload["source_kind"]?.GetValue<string>() == "analysis_incomplete") incomplete++;
            }
        }

        return new ScanRunStats(scanned, queued, skipped, incomplete, 0, "completed", localClean);
    }

    private (string Kind, JsonObject Payload)? BuildPayload(
        string path,
        FileInfo info,
        string extension,
        HashSet<string>? patternIds,
        string? taskId,
        string scope,
        string eventScope,
        bool oversized,
        string version)
    {
        string? hash = null;
        var matches = new List<Dictionary<string, object?>>();
        var excerpt = string.Empty;
        var outcome = new List<Dictionary<string, object?>>();
        var sourceKind = "metadata";
        var documentB64 = string.Empty;
        var pdfSliceB64 = string.Empty;
        var pagesInSlice = 0;
        var incompleteReason = string.Empty;

        if (oversized)
        {
            sourceKind = "analysis_incomplete";
            incompleteReason = extension == ".pdf" ? "pdf_input_too_large" : "file_too_large";
            var identity = FormattableString.Invariant($"{path.ToLowerInvariant()}|{new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeSeconds()}|{info.Length}");
            hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(identity))).ToLowerInvariant();
            outcome.Add(new Dictionary<string, object?> { ["method"] = "agent", ["outcome"] = incompleteReason });
        }
        else if (extension == ".pdf")
        {
            var pdf = PdfWorker.AnalyzeViaWorker(path, _log);
            if (pdf.FileHash.Length > 0)
            {
                hash = pdf.FileHash;
            }

            matches = _engine!.Scan(pdf.Text, patternIds);
            excerpt = pdf.Text.Length > 4000 ? pdf.Text[..4000] : pdf.Text;
            pagesInSlice = pdf.Pages;
            pdfSliceB64 = pdf.SliceB64;

            outcome.Add(new Dictionary<string, object?>
            {
                ["method"] = "text_layer",
                ["outcome"] = pdf.Text.Length > 0 ? "text_extracted" : "no_usable_text",
            });

            if (pdfSliceB64.Length == 0 || pagesInSlice <= 0)
            {
                sourceKind = "analysis_incomplete";
                incompleteReason = pdf.Reason.Length > 0 ? pdf.Reason : "pdf_slice_creation_failed";
                outcome.Add(new Dictionary<string, object?>
                {
                    ["method"] = "pdf_slice",
                    ["outcome"] = "failed",
                    ["reason"] = incompleteReason,
                });
            }
            else
            {
                sourceKind = "pdf_slice";
                outcome.Add(new Dictionary<string, object?>
                {
                    ["method"] = "pdf_slice",
                    ["outcome"] = "created",
                    ["pages"] = pagesInSlice,
                });
            }
        }
        else if (TextExtensions.Contains(extension))
        {
            var (textMatches, textExcerpt) = ScanTextFile(path, _engine!, patternIds);
            matches = textMatches;
            excerpt = textExcerpt;
            sourceKind = "text";
            outcome.Add(new Dictionary<string, object?> { ["method"] = "stream_text", ["outcome"] = "complete" });

            if (matches.Count == 0)
            {
                return null;
            }
        }
        else
        {
            if (info.Length > Math.Min(_maxFileBytes, 32L * 1024 * 1024))
            {
                sourceKind = "analysis_incomplete";
                incompleteReason = "document_too_large";
                outcome.Add(new Dictionary<string, object?> { ["method"] = "document_upload", ["outcome"] = "too_large" });
            }
            else
            {
                documentB64 = Convert.ToBase64String(File.ReadAllBytes(path));
                sourceKind = ImageExtensions.Contains(extension) ? "image" : "office";
                outcome.Add(new Dictionary<string, object?> { ["method"] = "document_upload", ["outcome"] = "prepared" });
            }
        }

        var fileHash = hash ?? TryHash(path);
        var mtime = new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeSeconds();
        var idSource = FormattableString.Invariant($"{_agentId}|{path.ToLowerInvariant()}|{fileHash.Trim().ToLowerInvariant()}|{mtime}|{info.Length}|{version}");
        if (eventScope != "all")
        {
            idSource += "|" + eventScope;
        }

        var eventId = fileHash.Length == 0
            ? Guid.NewGuid().ToString("N")
            : Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(idSource))).ToLowerInvariant();
        var payload = new JsonObject
        {
            ["agent_id"] = _agentId,
            ["hostname"] = _hostname,
            ["branch"] = Text.Sanitize(Environment.GetEnvironmentVariable("SCAN_AGENT_BRANCH")),
            ["user_login"] = UserFromPath(path),
            ["user_full_name"] = string.Empty,
            ["file_path"] = path,
            ["file_name"] = Path.GetFileName(path),
            ["file_hash"] = fileHash,
            ["file_size"] = info.Length,
            ["source_kind"] = sourceKind,
            ["event_id"] = eventId,
            ["scan_task_id"] = taskId ?? string.Empty,
            ["text_excerpt"] = excerpt,
            ["document_b64"] = documentB64,
            ["pdf_slice_b64"] = pdfSliceB64,
            ["local_pattern_hits"] = JsonSerializer.SerializeToNode(matches),
            ["metadata"] = new JsonObject
            {
                ["mtime"] = mtime,
                ["ext"] = extension,
                ["analysis_version"] = version,
                ["analysis_scope"] = scope,
                ["agent_pattern_ids"] = patternIds is null ? null : JsonSerializer.SerializeToNode(patternIds.OrderBy(id => id)),
                ["ocr_page_limit"] = PdfWorker.OcrPageLimit,
                ["text_page_limit"] = PdfWorker.TextPageLimit,
                ["pages_in_slice"] = pagesInSlice,
                ["extraction_outcomes"] = JsonSerializer.SerializeToNode(outcome),
                ["analysis_incomplete_reason"] = incompleteReason,
            },
        };

        return ("json", payload);
    }

    private void TryAddCleanedTextEvent(ScanFileHistory history, string path, FileInfo info, List<ScanResolutionEvent> cleaned)
    {
        if (!history.TryGetPreviousTextEvent(path, out var previous) || previous is null)
        {
            return;
        }

        var mtimeUtc = info.LastWriteTimeUtc;
        var currentHash = TryHash(path);
        if (currentHash.Length == 0)
        {
            return;
        }

        try
        {
            var refreshed = new FileInfo(path);
            if (!refreshed.Exists
                || refreshed.Length != info.Length
                || refreshed.LastWriteTimeUtc != mtimeUtc)
            {
                return;
            }
        }
        catch (Exception)
        {
            return;
        }

        cleaned.Add(previous with { CurrentFileHash = currentHash });
    }

    private string Enqueue(string kind, JsonObject payload)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var item = new JsonObject
        {
            ["kind"] = kind,
            ["payload"] = payload.DeepClone(),
            ["attempts"] = 0,
            ["next_attempt_at"] = 0,
            ["created_at"] = now,
        };
        var name = $"{now:D10}_{Guid.NewGuid():N}.json";
        var path = Path.Combine(_outboxPending, name);
        AtomicFile.WriteAllText(path, item.ToJsonString());
        return name;
    }

    internal async Task<int> DrainOutboxAsync(CancellationToken cancellationToken)
    {
        if (CurrentApiKey.Length == 0 || !Directory.Exists(_outboxPending))
        {
            return 0;
        }

        using var owner = _taskResults.TryEnter();
        if (owner is null)
        {
            return 0;
        }

        return await DrainLockedAsync(cancellationToken, handoffOnly: false).ConfigureAwait(false);
    }

    internal async Task<bool> TryHandoffAsync(CancellationToken cancellationToken)
    {
        if (!Enabled || CurrentApiKey.Length == 0 || !Directory.Exists(_outboxPending))
        {
            return false;
        }

        using var owner = _taskResults.TryEnter();
        if (owner is null)
        {
            return false;
        }

        await DrainLockedAsync(cancellationToken, handoffOnly: true).ConfigureAwait(false);
        return !_taskResults.HasMarkers()
               && !Directory.EnumerateFiles(_outboxPending, "*.json").Any()
               && !Directory.EnumerateFiles(_outboxDead, "*.json").Any();
    }

    private async Task<int> DrainLockedAsync(CancellationToken cancellationToken, bool handoffOnly)
    {
        var receipts = _taskResults.Load(out var corruptMarkerFileNames);
        PythonScanOutboxIndex? legacy = null;
        ScanFileHistory? history = null;
        var sentCount = 0;
        var attempted = 0;
        var paths = Directory.EnumerateFiles(_outboxPending, "*.json")
            .OrderBy(path => Path.GetFileName(path), StringComparer.Ordinal)
            .ToList();
        var live = paths.Select(Path.GetFileName).OfType<string>().ToHashSet(StringComparer.Ordinal);
        if (handoffOnly)
        {
            if (corruptMarkerFileNames.Count != 0
                || Directory.EnumerateFiles(_outboxDead, "*.json").Any()
                || receipts.Values.Any(receipt => receipt.Error.Length != 0 || receipt.Stats?.Phase == "failed"))
            {
                return 0;
            }

            var handoffIndex = PythonScanOutboxIndex.Read(paths, _log, cancellationToken);
            if (!handoffIndex.MatchesReceipts(receipts, paths.Count))
            {
                return 0;
            }
        }

        var acked = new Dictionary<string, (string Path, string TaskId)>(StringComparer.Ordinal);
        var uncommitted = new HashSet<string>(StringComparer.Ordinal);
        foreach (var path in paths)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (attempted >= 20)
            {
                break;
            }

            var name = Path.GetFileName(path);
            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            string serialized;
            try
            {
                serialized = File.ReadAllText(path);
            }
            catch (Exception ex)
            {
                _log.Warn($"Scan outbox read failed {name}: {ex.GetType().Name}");
                continue;
            }

            JsonObject? item;
            try
            {
                item = JsonNode.Parse(serialized) as JsonObject;
            }
            catch (Exception)
            {
                if (!handoffOnly && MoveToDead(path))
                {
                    live.Remove(name);
                }

                continue;
            }

            if (item is null || item["payload"] is not JsonObject payload)
            {
                if (!handoffOnly && MoveToDead(path))
                {
                    live.Remove(name);
                }

                continue;
            }

            var payloadTaskId = string.Empty;
            if (payload["scan_task_id"] is { } ownerNode)
            {
                if (ownerNode is not JsonValue ownerValue || !ownerValue.TryGetValue<string>(out var ownerText))
                {
                    if (!handoffOnly && MoveToDead(path))
                    {
                        live.Remove(name);
                    }

                    continue;
                }

                payloadTaskId = Text.Sanitize(ownerText);
            }

            if (handoffOnly
                && (payloadTaskId.Length == 0
                    || !receipts.TryGetValue(payloadTaskId, out var handoffReceipt)
                    || !(handoffReceipt.Waiting.Contains(name)
                         || handoffReceipt.Handoff?.Files.Contains(name) == true
                         || handoffReceipt.Accepted?.Contains(name) == true)))
            {
                continue;
            }

            if (corruptMarkerFileNames.Count != 0
                && payloadTaskId.Length != 0
                && corruptMarkerFileNames.Contains(ScanTaskResultOutbox.FileNameFor(payloadTaskId)))
            {
                continue;
            }

            if (!handoffOnly && payloadTaskId.Length != 0 && !receipts.ContainsKey(payloadTaskId))
            {
                legacy ??= PythonScanOutboxIndex.Read(
                    paths.Where(candidate => live.Contains(Path.GetFileName(candidate))),
                    _log,
                    cancellationToken);
                if (!legacy.Complete)
                {
                    continue;
                }

                if (legacy.ForTask(payloadTaskId, redelivered: false) is { } prior)
                {
                    if (!TrySaveHandoff(prior))
                    {
                        continue;
                    }

                    receipts.Add(payloadTaskId, prior);
                }
            }

            if (receipts.TryGetValue(payloadTaskId, out var known)
                && (known.Handoff?.Files ?? known.Accepted)?.Contains(name) == true
                && !known.Waiting.Contains(name))
            {
                if (TryDelete(path))
                {
                    live.Remove(name);
                }

                continue;
            }

            if (Text.ToLong(item["next_attempt_at"], 0) > now)
            {
                continue;
            }

            attempted++;
            var result = await SendPayloadAsync(payload, cancellationToken).ConfigureAwait(false);
            if (result.Success)
            {
                if (payload["file_hash"] is JsonValue)
                {
                    (history ??= ScanFileHistory.Open(_stateFile, _log)).RecordAccepted(payload);
                }

                _lastIngestOkAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                _lastError = string.Empty;
                acked[name] = (path, payloadTaskId);
                sentCount++;
                continue;
            }

            if (result.Permanent)
            {
                if (!handoffOnly && MoveToDead(path))
                {
                    live.Remove(name);
                }

                continue;
            }

            try
            {
                var attempts = (int)Text.ToLong(item["attempts"], 0) + 1;
                var retryAfter = Math.Max(0, result.RetryAfter);
                item["attempts"] = attempts;
                item["next_attempt_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds()
                                          + (retryAfter > 0 ? retryAfter : OutboxBackoffSeconds(attempts));
                item["last_error"] = string.IsNullOrEmpty(_lastError) ? "INGEST_FAILED" : _lastError;
                AtomicFile.WriteAllText(path, item.ToJsonString());
            }
            catch (Exception ex)
            {
                _log.Warn($"Scan outbox retry checkpoint failed {name}: {ex.Message}");
            }
        }

        history?.SaveIfChanged();
        foreach (var taskId in receipts.Keys.ToList())
        {
            var receipt = receipts[taskId];
            var previous = receipt.Waiting.Count;
            var touched = acked.Keys.Where(receipt.Waiting.Contains).ToArray();
            var wrongOwner = touched.Any(name => acked[name].TaskId != taskId);
            receipt.Waiting.ExceptWith(touched);
            var missing = receipt.Waiting.RemoveWhere(name => !live.Contains(name));
            var error = receipt.Error.Length == 0 && (wrongOwner || missing != 0)
                ? "OUTBOX_DELIVERY_FAILED"
                : receipt.Error;

            if (receipt.Waiting.Count == previous && error == receipt.Error)
            {
                continue;
            }

            var acceptedNames = receipt.Accepted;
            if (receipt.Handoff is null && touched.Length != 0)
            {
                acceptedNames = new HashSet<string>((IEnumerable<string>?)receipt.Accepted ?? Array.Empty<string>(), StringComparer.Ordinal);
                acceptedNames.UnionWith(touched.Where(name => acked[name].TaskId == taskId));
            }

            var updated = receipt with { Error = error, Accepted = acceptedNames };
            try
            {
                _taskResults.Save(updated);
                receipts[taskId] = updated;
            }
            catch (Exception ex)
            {
                _log.Warn($"Scan task result checkpoint failed task={taskId}: {ex.Message}");
                uncommitted.UnionWith(touched);
                receipts.Remove(taskId);
            }
        }

        foreach (var (name, accepted) in acked)
        {
            if (!uncommitted.Contains(name) && TryDelete(accepted.Path))
            {
                live.Remove(name);
            }
        }

        foreach (var receipt in receipts.Values.OrderBy(value => value.TaskId, StringComparer.Ordinal))
        {
            if (receipt.Waiting.Count == 0
                && ((receipt.Handoff is { } handoff && handoff.Files.Overlaps(live))
                    || receipt.Accepted?.Overlaps(live) == true))
            {
                continue;
            }

            if (handoffOnly && (receipt.Error.Length != 0 || (receipt.Waiting.Count != 0 && sentCount == 0)))
            {
                continue;
            }

            await ReportScanTaskReceipt(receipt, cancellationToken).ConfigureAwait(false);
        }

        if (acked.Count != 0 || live.Count != paths.Count)
        {
            WriteStatus();
        }

        return sentCount;
    }

    private async Task ReportScanTaskReceipt(ScanTaskReceipt receipt, CancellationToken cancellationToken)
    {
        if (receipt.Waiting.Count > 0 && receipt.Announced)
        {
            return;
        }

        var result = receipt.Handoff?.Result?.DeepClone().AsObject()
                     ?? StatsNode(receipt.Stats ?? new ScanRunStats(0, 0, 0, 0, 0, "failed"));
        if (receipt.Waiting.Count > 0)
        {
            result["phase"] = "agent_outbox";
            result["ingest_complete"] = false;
            result["outbox_pending"] = receipt.Waiting.Count;
            if (await TaskResultAsync(receipt.TaskId, "acknowledged", result, string.Empty, cancellationToken, true).ConfigureAwait(false))
            {
                try
                {
                    _taskResults.Save(receipt with { Announced = true });
                }
                catch (Exception ex)
                {
                    _log.Warn($"Scan progress marker checkpoint failed task={receipt.TaskId}: {ex.Message}");
                }
            }

            return;
        }

        var stats = receipt.Stats;
        var errorText = receipt.Error.Length != 0
            ? receipt.Error
            : stats is null && receipt.Handoff?.Result is null ? "SCAN_INTERRUPTED" : string.Empty;
        string status;
        if (errorText.Length > 0)
        {
            status = "failed";
            result["phase"] = "failed";
            result["ingest_complete"] = false;
        }
        else if (receipt.Handoff?.Result is not null || (stats is not null && stats.Queued > 0))
        {
            status = "acknowledged";
            result["phase"] = "server_processing";
            result["ingest_complete"] = true;
        }
        else
        {
            status = "completed";
            result["phase"] = "completed";
            result["ingest_complete"] = true;
        }

        result["outbox_pending"] = 0;
        if (receipt.Resolutions is { } changes && errorText.Length == 0)
        {
            result["force_rescan"] = true;
            result["deleted_file_events"] = JsonSerializer.SerializeToNode(changes.Deleted);
            result["cleaned_file_events"] = JsonSerializer.SerializeToNode(changes.Cleaned);
        }

        if (await TaskResultAsync(receipt.TaskId, status, result, errorText, cancellationToken, true).ConfigureAwait(false))
        {
            if (receipt.Resolutions is { } resolved && errorText.Length == 0)
            {
                ConfirmDeletedRows(resolved.Deleted);
            }

            _taskResults.Remove(receipt.TaskId);
        }
    }

    private void ConfirmDeletedRows(IReadOnlyCollection<ScanResolutionEvent> events)
    {
        if (events.Count == 0)
        {
            return;
        }

        try
        {
            var history = ScanFileHistory.Open(_stateFile, _log);
            history.RemoveConfirmedDeleted(events);
            history.SaveIfChanged();
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log.Warn($"Scan deleted-row confirmation failed: {ex.Message}");
        }
    }

    internal static int OutboxBackoffSeconds(int attempts)
    {
        var boundedAttempts = Math.Max(1, attempts);
        var baseDelay = Math.Min(3600, 5 * (1 << Math.Min(boundedAttempts - 1, 10)));
        var jitter = 0.85 + Random.Shared.NextDouble() * 0.40;
        return Math.Max(5, (int)(baseDelay * jitter));
    }

    internal readonly record struct IngestResult(
        bool Success,
        bool Permanent,
        int RetryAfter,
        bool Fallback,
        int Status)
    {
        public static IngestResult Successful(int status) => new(true, false, 0, false, status);
        public static IngestResult Failed(int status, bool permanent, int retryAfter = 0, bool fallback = false)
            => new(false, permanent, retryAfter, fallback, status);
        public static IngestResult TransportFailure() => new(false, false, 0, false, 0);
    }

    private static readonly HashSet<int> PermanentIngestStatuses = new()
    {
        400, 410, 413, 415, 422,
    };

    private static readonly HashSet<int> MultipartUnavailableStatuses = new()
    {
        404, 405, 501,
    };

    internal async Task<IngestResult> SendPayloadAsync(JsonObject payload, CancellationToken cancellationToken)
    {
        var document = payload["document_b64"]?.ToString() ?? string.Empty;
        var pdfSlice = payload["pdf_slice_b64"]?.ToString() ?? string.Empty;
        var sourceKind = Text.Sanitize(payload["source_kind"]?.ToString()).ToLowerInvariant();
        var fileName = Path.GetFileName(Text.Sanitize(payload["file_name"]?.ToString()));
        if (fileName.Length == 0)
        {
            fileName = "document.bin";
        }

        if (document.Length > 0)
        {
            return await SendMultipartIngestAsync(
                payload,
                document,
                "document_b64",
                "ingest/document",
                "document",
                fileName,
                "application/octet-stream",
                allowFallback: false,
                cancellationToken).ConfigureAwait(false);
        }

        if (sourceKind == "pdf_slice" && pdfSlice.Length > 0)
        {
            var multipart = await SendMultipartIngestAsync(
                payload,
                pdfSlice,
                "pdf_slice_b64",
                "ingest/pdf-slice",
                "pdf_slice",
                "slice.pdf",
                "application/pdf",
                allowFallback: true,
                cancellationToken).ConfigureAwait(false);
            if (multipart.Success || !multipart.Fallback)
            {
                return multipart;
            }
        }

        return await SendJsonIngestAsync(payload, cancellationToken).ConfigureAwait(false);
    }

    private async Task<IngestResult> SendMultipartIngestAsync(
        JsonObject payload,
        string encodedBytes,
        string payloadField,
        string endpoint,
        string formField,
        string fileName,
        string mediaType,
        bool allowFallback,
        CancellationToken cancellationToken)
    {
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(encodedBytes);
        }
        catch (Exception)
        {
            _lastError = $"INGEST_{formField.ToUpperInvariant()}_DECODE";
            return IngestResult.Failed(0, permanent: true);
        }

        if (bytes.Length == 0)
        {
            _lastError = $"INGEST_{formField.ToUpperInvariant()}_EMPTY";
            return IngestResult.Failed(0, permanent: true);
        }

        try
        {
            var metadata = payload.DeepClone().AsObject();
            metadata.Remove(payloadField);
            using var content = new MultipartFormDataContent();
            content.Add(new StringContent(metadata.ToJsonString(), Encoding.UTF8), "metadata_json");
            var file = new ByteArrayContent(bytes);
            file.Headers.ContentType = new MediaTypeHeaderValue(mediaType);
            content.Add(file, formField, fileName);

            using var request = new HttpRequestMessage(HttpMethod.Post, $"{_serverBase}/{endpoint}") { Content = content };
            request.Headers.Add("X-API-Key", CurrentApiKey);
            using var response = await _http.SendAsync(request, cancellationToken).ConfigureAwait(false);
            var status = (int)response.StatusCode;
            if (allowFallback && MultipartUnavailableStatuses.Contains(status))
            {
                _lastError = $"INGEST_{formField.ToUpperInvariant()}_UNAVAILABLE_{status}";
                return IngestResult.Failed(status, permanent: false, fallback: true);
            }

            return await ReadIngestResponseAsync(response, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _lastError = $"INGEST_ERR:{ex.GetType().Name}";
            _log.Warn($"Scan ingest failed: {ex.Message}");
            return IngestResult.TransportFailure();
        }
    }

    private async Task<IngestResult> SendJsonIngestAsync(JsonObject payload, CancellationToken cancellationToken)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"{_serverBase}/ingest")
            {
                Content = new StringContent(payload.ToJsonString(), Encoding.UTF8, "application/json"),
            };
            request.Headers.Add("X-API-Key", CurrentApiKey);
            using var response = await _http.SendAsync(request, cancellationToken).ConfigureAwait(false);
            return await ReadIngestResponseAsync(response, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _lastError = $"INGEST_ERR:{ex.GetType().Name}";
            _log.Warn($"Scan ingest failed: {ex.Message}");
            return IngestResult.TransportFailure();
        }
    }

    private async Task<IngestResult> ReadIngestResponseAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        var status = (int)response.StatusCode;
        var retryAfter = RetryAfterSeconds(response);
        var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        NoteServerQueue(body);
        if (status is >= 200 and < 300)
        {
            if (InventoryClient.IsValidAck(body))
            {
                return IngestResult.Successful(status);
            }

            _lastError = "INGEST_INVALID_ACK";
            return IngestResult.Failed(status, permanent: false, retryAfter);
        }

        _lastError = retryAfter > 0 && status == 429
            ? $"INGEST_HTTP_429_RETRY_AFTER_{retryAfter}"
            : $"INGEST_HTTP_{status}";
        if (status is 401 or 403)
        {
            _log.Error("Scan ingest rejected the API key");
        }

        return IngestResult.Failed(status, PermanentIngestStatuses.Contains(status), retryAfter);
    }

    private static int RetryAfterSeconds(HttpResponseMessage response)
    {
        try
        {
            var value = response.Headers.RetryAfter;
            if (value?.Delta is { } delta && delta > TimeSpan.Zero)
            {
                return Math.Max(1, Math.Min(3600, (int)Math.Ceiling(delta.TotalSeconds)));
            }

            if (value?.Date is { } date)
            {
                var seconds = (int)Math.Ceiling((date - DateTimeOffset.UtcNow).TotalSeconds);
                return seconds <= 0 ? 0 : Math.Min(3600, seconds);
            }
        }
        catch (Exception)
        {
            // malformed Retry-After is ignored
        }

        return 0;
    }

    internal async Task<JsonObject> RunSelfUpdateAsync(JsonObject? payload, string taskId, CancellationToken cancellationToken)
    {
        var url = Text.Sanitize(payload?["msi_url"]?.ToString());
        var sha = Text.Sanitize(payload?["msi_sha256"]?.ToString()).ToLowerInvariant();
        var expectedVersion = Text.Sanitize(payload?["expected_version"]?.ToString());
        if (string.IsNullOrWhiteSpace(taskId) || taskId.Length > 128 || taskId.Any(char.IsControl))
        {
            throw new ArgumentException("self_update task id is missing or invalid");
        }

        if (expectedVersion.Length == 0 || expectedVersion.Length > 64 || expectedVersion.Any(char.IsControl))
        {
            throw new ArgumentException("self_update payload missing valid expected_version");
        }

        if (url.Length == 0)
        {
            throw new ArgumentException("self_update payload missing msi_url");
        }

        if (sha.Length != 64 || sha.Any(symbol => !Uri.IsHexDigit(symbol)))
        {
            throw new ArgumentException("self_update payload missing valid msi_sha256");
        }

        var directory = EnsureTrustedUpdateStagingDirectory();
        using var updateOwner = TryEnterUpdate();
        if (updateOwner is null)
        {
            _log.Warn("Self-update deferred: update lock is busy or untrusted");
            return new JsonObject
            {
                ["phase"] = "deferred",
                ["installer_launched"] = false,
                ["pending_update"] = false,
                ["verified"] = false,
                ["update_busy"] = true,
                ["expected_version"] = expectedVersion,
                ["current_version"] = AgentVersion.Value,
            };
        }

        if (File.Exists(PendingUpdateMarkerPath))
        {
            var pendingTaskId = ReadPendingUpdateTaskId();
            if (pendingTaskId.Length == 0 || !string.Equals(pendingTaskId, taskId, StringComparison.Ordinal))
            {
                throw new InvalidOperationException("self_update conflicts with an existing pending update");
            }

            return new JsonObject
            {
                ["phase"] = "pending_update",
                ["installer_launched"] = true,
                ["pending_update"] = true,
                ["verified"] = false,
                ["expected_version"] = expectedVersion,
                ["current_version"] = AgentVersion.Value,
            };
        }

#pragma warning disable IL3000
        var singleFile = string.IsNullOrEmpty(typeof(ScanAgentService).Assembly.Location);
#pragma warning restore IL3000
        var processPath = Environment.ProcessPath;
        if (!singleFile
            || string.IsNullOrEmpty(processPath)
            || !string.Equals(Path.GetFileName(processPath), "ITInventAgent.exe", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("self_update requires the published single-file ITInventAgent.exe");
        }

        var name = $"agent-{sha}.msi";
        var path = Path.Combine(directory, name);
        RequireTrustedExistingFile(path, "Self-update package");
        _log.Info($"Self-update download start expected_version={expectedVersion} current={AgentVersion.Value}");
        await DownloadPackageAsync(url, path, cancellationToken).ConfigureAwait(false);
        RequireTrustedExistingFile(path, "Self-update package");

        var actual = HashFile(path);
        if (!string.Equals(actual, sha, StringComparison.OrdinalIgnoreCase))
        {
            TryDelete(path);
            throw new InvalidOperationException($"Package SHA256 mismatch: expected={sha} actual={actual}");
        }

        var attempt = Guid.NewGuid().ToString("N");
        var upgradeRoot = Path.GetDirectoryName(PendingUpdatePackageRoot);
        if (string.IsNullOrEmpty(upgradeRoot))
        {
            throw new InvalidOperationException("Self-update staging root is invalid");
        }

        var logPath = Path.Combine(directory, $"msiexec-{attempt}.log");
        var exitCodePath = Path.Combine(directory, $"msiexec-{attempt}.exitcode");
        var claimPath = Path.Combine(directory, $"msiexec-{attempt}.claim");
        if (File.Exists(logPath) || Directory.Exists(logPath)
            || File.Exists(exitCodePath) || Directory.Exists(exitCodePath)
            || File.Exists(claimPath) || Directory.Exists(claimPath))
        {
            throw new InvalidOperationException("Self-update attempt files already exist");
        }

        var workerPath = StageUpdateWorker(upgradeRoot, processPath);
        var marker = new JsonObject
        {
            ["task_id"] = taskId,
            ["expected_version"] = expectedVersion,
            ["previous_version"] = AgentVersion.Value,
            ["msi_path"] = path,
            ["log_path"] = logPath,
            ["exit_code_path"] = exitCodePath,
            ["launched_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            ["msi_sha256"] = actual,
            ["attempt_id"] = attempt,
        };
        cancellationToken.ThrowIfCancellationRequested();
        RequireTrustedExistingFile(logPath, "Self-update log");
        RequireTrustedExistingFile(exitCodePath, "Self-update exit code");
        RequireTrustedExistingFile(PendingUpdateMarkerPath, "Self-update marker");
        AtomicFile.WriteAllText(PendingUpdateMarkerPath, marker.ToJsonString());

        try
        {
            StartUpdateWorker(workerPath, upgradeRoot, attempt);
        }
        catch (Exception)
        {
            DeleteOwnedPendingUpdateMarker(taskId, path, actual, exitCodePath);
            throw;
        }

        _log.Info("Self-update worker started; verification continues from the pending marker");
        return new JsonObject
        {
            ["phase"] = "installer_launched",
            ["installer_launched"] = true,
            ["pending_update"] = true,
            ["verified"] = false,
            ["expected_version"] = expectedVersion,
            ["previous_version"] = AgentVersion.Value,
            ["current_version"] = AgentVersion.Value,
            ["msi_sha256"] = actual,
            ["msi_path"] = path,
            ["log_path"] = logPath,
            ["exit_code_path"] = exitCodePath,
        };
    }

    private string EnsureTrustedUpdateStagingDirectory()
    {
        var directory = RequireTrustedStagingDirectory(PendingUpdatePackageRoot, _programDataRoot, "Self-update");
        var markerDirectory = Path.GetDirectoryName(PendingUpdateMarkerPath);
        if (string.IsNullOrEmpty(markerDirectory) || !ValidateTrustedDirectoryNode(markerDirectory, isTarget: true))
        {
            throw new InvalidOperationException("Self-update marker directory is not a trusted pre-provisioned local directory");
        }

        return directory;
    }

    private string EnsureTrustedPackageStagingDirectory()
    {
        var root = AgentPaths.IsInstalledBuild
            ? Path.Combine(AppContext.BaseDirectory, "PackageCache")
            : Path.Combine(_programDataRoot, "AgentInstall");
        var trustedRoot = AgentPaths.IsInstalledBuild ? AppContext.BaseDirectory : _programDataRoot;
        return RequireTrustedStagingDirectory(root, trustedRoot, "Install-package");
    }

    private static string RequireTrustedStagingDirectory(string directory, string trustedRoot, string purpose)
    {
        var fullPath = Path.GetFullPath(directory);
        if (!TryValidateTrustedDirectoryChain(fullPath, trustedRoot))
        {
            throw new InvalidOperationException($"{purpose} staging is not a trusted pre-provisioned local directory");
        }

        return fullPath;
    }

    internal static bool TryValidateTrustedDirectoryChain(string directory, string trustedRoot)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(directory)
                || string.IsNullOrWhiteSpace(trustedRoot)
                || directory.Any(char.IsControl)
                || trustedRoot.Any(char.IsControl))
            {
                return false;
            }

            var fullPath = Path.GetFullPath(directory);
            var rootPath = Path.GetFullPath(trustedRoot);
            if (!IsLocalFixedPath(fullPath) || !IsLocalFixedPath(rootPath) || !IsSameOrChildPath(fullPath, rootPath))
            {
                return false;
            }

            if (!Directory.Exists(rootPath) || !Directory.Exists(fullPath)
                || HasReparsePoint(rootPath) || HasReparsePoint(fullPath))
            {
                return false;
            }

            var relative = Path.GetRelativePath(rootPath, fullPath);
            if (relative.StartsWith("..", StringComparison.Ordinal) || Path.IsPathRooted(relative))
            {
                return false;
            }

            if (!ValidateTrustedDirectoryNode(rootPath, isTarget: string.Equals(fullPath, rootPath, StringComparison.OrdinalIgnoreCase)))
            {
                return false;
            }

            if (relative == ".")
            {
                return true;
            }

            var current = rootPath;
            var parts = relative.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries);
            for (var index = 0; index < parts.Length; index++)
            {
                current = Path.Combine(current, parts[index]);
                if (!Directory.Exists(current) || (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                {
                    return false;
                }

                if (!ValidateTrustedDirectoryNode(current, isTarget: index == parts.Length - 1))
                {
                    return false;
                }
            }

            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool IsSameOrChildPath(string path, string root)
    {
        var normalizedRoot = root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (string.Equals(path, normalizedRoot, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return path.StartsWith(normalizedRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsLocalFixedPath(string fullPath)
    {
        try
        {
            var root = Path.GetPathRoot(fullPath) ?? string.Empty;
            return Path.IsPathFullyQualified(fullPath)
                   && root.Length >= 2
                   && root[1] == ':'
                   && !fullPath.StartsWith(@"\\", StringComparison.Ordinal)
                   && new DriveInfo(root).DriveType == DriveType.Fixed;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool ValidateTrustedDirectoryNode(string path, bool isTarget)
    {
        try
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            {
                return false;
            }

            return HasTrustedOwnerAndAcl(new DirectoryInfo(path).GetAccessControl(), isTarget);
        }
        catch (Exception)
        {
            return false;
        }
    }

    internal static bool IsTrustedExistingFile(string path)
    {
        try
        {
            if (!File.Exists(path))
            {
                return true;
            }

            var fullPath = Path.GetFullPath(path);
            if (!IsLocalFixedPath(fullPath)
                || Path.GetFileName(fullPath).IndexOf(':') >= 0
                || (File.GetAttributes(fullPath) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
            {
                return false;
            }

            return HasTrustedOwnerAndAcl(new FileInfo(fullPath).GetAccessControl(), isTarget: true);
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static void RequireTrustedExistingFile(string path, string purpose)
    {
        if (!IsTrustedExistingFile(path))
        {
            throw new InvalidOperationException($"{purpose} file is not in a trusted local state");
        }
    }

    internal static bool HasTrustedOwnerAndAcl(System.Security.AccessControl.FileSystemSecurity security, bool isTarget)
    {
        var trustedSids = TrustedStagingSids();
        var owner = security.GetOwner(typeof(System.Security.Principal.SecurityIdentifier)) as System.Security.Principal.SecurityIdentifier;
        if (owner is null || !trustedSids.Contains(owner.Value))
        {
            return false;
        }

        const System.Security.AccessControl.FileSystemRights targetWriteBits =
            System.Security.AccessControl.FileSystemRights.WriteData
            | System.Security.AccessControl.FileSystemRights.AppendData
            | System.Security.AccessControl.FileSystemRights.CreateFiles
            | System.Security.AccessControl.FileSystemRights.CreateDirectories
            | System.Security.AccessControl.FileSystemRights.WriteAttributes
            | System.Security.AccessControl.FileSystemRights.WriteExtendedAttributes
            | System.Security.AccessControl.FileSystemRights.Delete
            | System.Security.AccessControl.FileSystemRights.DeleteSubdirectoriesAndFiles
            | System.Security.AccessControl.FileSystemRights.ChangePermissions
            | System.Security.AccessControl.FileSystemRights.TakeOwnership;
        const System.Security.AccessControl.FileSystemRights ancestorReplaceBits =
            System.Security.AccessControl.FileSystemRights.Delete
            | System.Security.AccessControl.FileSystemRights.DeleteSubdirectoriesAndFiles
            | System.Security.AccessControl.FileSystemRights.ChangePermissions
            | System.Security.AccessControl.FileSystemRights.TakeOwnership;
        const int genericAll = 0x10000000;
        const int genericWrite = 0x40000000;
        var dangerousBits = isTarget ? targetWriteBits : ancestorReplaceBits;
        foreach (var ruleObject in security.GetAccessRules(includeExplicit: true, includeInherited: true, typeof(System.Security.Principal.SecurityIdentifier)))
        {
            if (ruleObject is not System.Security.AccessControl.FileSystemAccessRule rule
                || rule.AccessControlType != System.Security.AccessControl.AccessControlType.Allow)
            {
                continue;
            }

            // An inherit-only ACE applies to descendants, which are checked separately.
            // Keep target checks strict because newly created files can inherit it.
            if (!isTarget && (rule.PropagationFlags & System.Security.AccessControl.PropagationFlags.InheritOnly) != 0)
            {
                continue;
            }

            var rawRights = (int)rule.FileSystemRights;
            var hasDangerousAccess = (rule.FileSystemRights & dangerousBits) != 0
                                     || (rawRights & genericAll) != 0
                                     || (isTarget && (rawRights & genericWrite) != 0);
            if (!hasDangerousAccess)
            {
                continue;
            }

            if (!trustedSids.Contains(rule.IdentityReference.Value)
                && rule.IdentityReference.Value != "S-1-3-0")
            {
                return false;
            }
        }

        return true;
    }

    private static HashSet<string> TrustedStagingSids()
    {
        var values = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "S-1-5-18",
            "S-1-5-32-544",
            "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
        };
        try
        {
            using var identity = System.Security.Principal.WindowsIdentity.GetCurrent();
            if (!string.IsNullOrEmpty(identity.User?.Value))
            {
                values.Add(identity.User.Value);
            }
        }
        catch (Exception)
        {
            // The fixed trusted principals remain sufficient; inability to inspect identity fails closed through ACL checks.
        }

        return values;
    }

    private bool TryValidatePendingUpdateStorage()
    {
        var upgradeRoot = Path.GetDirectoryName(PendingUpdatePackageRoot);
        return !string.IsNullOrEmpty(upgradeRoot)
               && TryValidateTrustedDirectoryChain(PendingUpdatePackageRoot, _programDataRoot)
               && Directory.Exists(upgradeRoot)
               && ValidateTrustedDirectoryNode(upgradeRoot, isTarget: true)
               && IsTrustedExistingFile(PendingUpdateMarkerPath);
    }

    private FileStream? TryEnterUpdate()
    {
        try
        {
            if (!TryValidatePendingUpdateStorage())
            {
                return null;
            }

            var upgradeRoot = Path.GetDirectoryName(PendingUpdatePackageRoot);
            if (string.IsNullOrEmpty(upgradeRoot))
            {
                return null;
            }

            var lockPath = Path.Combine(upgradeRoot, "update.lock");
            if (!IsTrustedExistingFile(lockPath) || HasReparsePoint(lockPath))
            {
                return null;
            }

            var stream = new FileStream(
                lockPath,
                FileMode.OpenOrCreate,
                FileAccess.ReadWrite,
                FileShare.None);
            if (!IsTrustedExistingFile(lockPath) || HasReparsePoint(lockPath))
            {
                stream.Dispose();
                return null;
            }

            return stream;
        }
        catch (Exception)
        {
            return null;
        }
    }

    private string ReadPendingUpdateTaskId()
    {
        try
        {
            if (!File.Exists(PendingUpdateMarkerPath) || new FileInfo(PendingUpdateMarkerPath).Length > 64 * 1024)
            {
                return string.Empty;
            }

            return JsonNode.Parse(File.ReadAllText(PendingUpdateMarkerPath)) is JsonObject marker
                ? Text.Sanitize(marker["task_id"]?.ToString())
                : string.Empty;
        }
        catch (Exception)
        {
            return string.Empty;
        }
    }

    private void DeleteOwnedPendingUpdateMarker(string taskId, string msiPath, string sha, string exitPath)
    {
        try
        {
            if (!File.Exists(PendingUpdateMarkerPath))
            {
                return;
            }

            if (JsonNode.Parse(File.ReadAllText(PendingUpdateMarkerPath)) is not JsonObject marker)
            {
                return;
            }

            if (string.Equals(marker["task_id"]?.ToString(), taskId, StringComparison.Ordinal)
                && string.Equals(marker["msi_path"]?.ToString(), msiPath, StringComparison.OrdinalIgnoreCase)
                && string.Equals(marker["msi_sha256"]?.ToString(), sha, StringComparison.OrdinalIgnoreCase)
                && string.Equals(marker["exit_code_path"]?.ToString(), exitPath, StringComparison.OrdinalIgnoreCase))
            {
                File.Delete(PendingUpdateMarkerPath);
            }
        }
        catch (Exception ex)
        {
            _log.Warn($"Owned pending update marker cleanup failed: {ex.Message}");
        }
    }

    private async Task<JsonObject> RunInstallPackageAsync(JsonObject? payload, CancellationToken cancellationToken)
        => await RunInstallPackageAsync(payload, cancellationToken, InstalledProgramVersion.Read, RunInstaller).ConfigureAwait(false);

    internal async Task<JsonObject> RunInstallPackageAsync(
        JsonObject? payload,
        CancellationToken cancellationToken,
        Func<string, string> readVersion,
        Func<string, IEnumerable<string>, CancellationToken, int> run)
    {
        var packageId = Text.Sanitize(payload?["package_id"]?.ToString()).ToLowerInvariant();
        var relativeUrl = Text.Sanitize(payload?["url"]?.ToString());
        var sha = Text.Sanitize(payload?["sha256"]?.ToString()).ToLowerInvariant();
        var kind = Text.Sanitize(payload?["kind"]?.ToString()).ToLowerInvariant();
        var version = Text.Sanitize(payload?["version"]?.ToString());
        var displayName = Text.Sanitize(payload?["display_name"]?.ToString());

        if (!System.Text.RegularExpressions.Regex.IsMatch(packageId, "^[a-z0-9][a-z0-9._-]{0,63}$"))
        {
            throw new ArgumentException("install_package: invalid package_id");
        }

        if (!relativeUrl.StartsWith("install-package?", StringComparison.Ordinal)
            || relativeUrl.Contains("://", StringComparison.Ordinal)
            || relativeUrl.Contains('\\'))
        {
            throw new ArgumentException("install_package: url must be a server-relative install-package path");
        }

        if (sha.Length != 64 || sha.Any(symbol => !Uri.IsHexDigit(symbol)))
        {
            throw new ArgumentException("install_package: missing valid sha256");
        }

        if (kind is not ("msi" or "exe"))
        {
            throw new ArgumentException("install_package: unsupported kind");
        }

        var before = readVersion(displayName);
        if (version.Length > 0 && before.Length > 0 && InstalledProgramVersion.Compare(before, version) >= 0)
        {
            return new JsonObject
            {
                ["phase"] = "already_installed",
                ["package_id"] = packageId,
                ["installed_version"] = before,
                ["expected_version"] = version,
                ["verified"] = true,
            };
        }

        var directory = EnsureTrustedPackageStagingDirectory();
        var name = SanitizeFileName(payload?["filename"]?.ToString(), packageId + (kind == "msi" ? ".msi" : ".exe"));
        var path = Path.Combine(directory, name);
        RequireTrustedExistingFile(path, "Install package");
        await DownloadPackageAsync(relativeUrl, path, cancellationToken).ConfigureAwait(false);
        RequireTrustedExistingFile(path, "Install package");

        var actual = HashFile(path);
        if (!string.Equals(actual, sha, StringComparison.OrdinalIgnoreCase))
        {
            TryDelete(path);
            throw new InvalidOperationException($"Package SHA256 mismatch: expected={sha} actual={actual}");
        }

        var customArgs = payload?["args"] is JsonArray argsArray
            ? argsArray.Select(item => item is JsonValue value && value.TryGetValue<string>(out var text) ? Text.Sanitize(text) : string.Empty)
                .Where(item => item.Length > 0)
                .ToArray()
            : Array.Empty<string>();

        var stamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var logPath = string.Empty;
        int exitCode;
        if (kind == "msi")
        {
            logPath = Path.Combine(directory, $"install-{stamp}.log");
            var msiArgs = new List<string> { "/i", path, "/qn", "/norestart", "/l*v", logPath };
            exitCode = run(Path.Combine(Environment.SystemDirectory, "msiexec.exe"), msiArgs, cancellationToken);
        }
        else
        {
            exitCode = run(path, customArgs, cancellationToken);
        }

        var after = readVersion(displayName);
        var verified = version.Length > 0
                       && after.Length > 0
                       && InstalledProgramVersion.Compare(after, version) >= 0;
        _log.Info($"Install package done id={packageId} kind={kind} exit={exitCode}");
        return new JsonObject
        {
            ["phase"] = exitCode is 0 or 1641 or 3010 ? "installed" : "failed",
            ["package_id"] = packageId,
            ["kind"] = kind,
            ["previous_version"] = before,
            ["installed_version"] = after,
            ["expected_version"] = version,
            ["verified"] = verified,
            ["exit_code"] = exitCode,
            ["log_path"] = logPath,
            ["reboot_required"] = exitCode is 1641 or 3010,
            ["installed_path"] = path,
        };
    }

    private JsonObject DisableMessageProbes()
    {
        var stoppedTasks = new JsonArray();
        foreach (var taskName in new[] { "HUB-IT Telegram Probe", "HUB-IT MAX Probe" })
        {
            try
            {
                var result = ProcessRunner.RunResult("schtasks.exe", new[] { "/Delete", "/TN", taskName, "/F" }, 60);
                if (result.ExitCode == 0)
                {
                    stoppedTasks.Add(taskName);
                }
            }
            catch (Exception ex)
            {
                _log.Warn($"Failed to stop scheduled task {taskName}: {ex.Message}");
            }
        }

        var stoppedProcesses = new JsonArray();
        foreach (var processName in new[] { "ITInventTelegramProbe", "ITInventMaxProbe" })
        {
            try
            {
                foreach (var process in System.Diagnostics.Process.GetProcessesByName(processName))
                {
                    try
                    {
                        process.Kill(entireProcessTree: true);
                        stoppedProcesses.Add(process.Id);
                    }
                    catch (Exception)
                    {
                        // process already gone
                    }
                    finally
                    {
                        process.Dispose();
                    }
                }
            }
            catch (Exception ex)
            {
                _log.Warn($"Failed to stop probe process {processName}: {ex.Message}");
            }
        }

        var marker = Path.Combine(Path.GetDirectoryName(_statusFile) ?? Path.GetTempPath(), "message_probes_disabled.json");
        try
        {
            AtomicFile.WriteAllText(marker, new JsonObject
            {
                ["disabled_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
                ["telegram"] = true,
                ["max"] = true,
            }.ToJsonString());
        }
        catch (Exception ex)
        {
            _log.Warn($"Failed to persist probe-disabled marker: {ex.Message}");
        }

        _log.Info($"Message probes disabled: tasks={stoppedTasks.Count} processes={stoppedProcesses.Count}");
        return new JsonObject
        {
            ["phase"] = "disabled",
            ["stopped_tasks"] = stoppedTasks,
            ["stopped_pids"] = stoppedProcesses,
            ["persisted"] = File.Exists(marker),
        };
    }

    internal async Task DownloadPackageAsync(string rawUrl, string destination, CancellationToken cancellationToken)
    {
        var initialUri = ResolvePackageUri(rawUrl);
        var credentialsAllowed = IsSameOriginAsScanServer(initialUri);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromMinutes(30));
        await DownloadWithResumeAsync(initialUri, credentialsAllowed, destination, timeout.Token).ConfigureAwait(false);
    }

    private Uri ResolvePackageUri(string rawUrl)
    {
        var text = Text.Sanitize(rawUrl);
        if (text.Length == 0 || text.Any(char.IsControl) || text.StartsWith(@"\\", StringComparison.Ordinal) || text.StartsWith("//", StringComparison.Ordinal))
        {
            throw new ArgumentException("package url is empty or unsafe");
        }

        Uri uri;
        if (!text.Contains("://", StringComparison.Ordinal))
        {
            if (text.Contains('\\', StringComparison.Ordinal))
            {
                throw new ArgumentException("package url is unsafe");
            }

            var baseUri = new Uri(_serverBase.TrimEnd('/') + "/");
            uri = new Uri(baseUri, text.TrimStart('/'));
            if (!uri.AbsolutePath.StartsWith(baseUri.AbsolutePath, StringComparison.OrdinalIgnoreCase))
            {
                throw new ArgumentException("relative package url escapes the scan API base");
            }
        }
        else if (!Uri.TryCreate(text, UriKind.Absolute, out uri!))
        {
            throw new ArgumentException("package url is invalid");
        }

        if (uri.Scheme is not ("http" or "https") || uri.UserInfo.Length > 0)
        {
            throw new ArgumentException("package url scheme is unsupported");
        }

        return uri;
    }

    private bool IsSameOriginAsScanServer(Uri uri)
    {
        var server = new Uri(_serverBase);
        return string.Equals(uri.Scheme, server.Scheme, StringComparison.OrdinalIgnoreCase)
               && string.Equals(uri.Host, server.Host, StringComparison.OrdinalIgnoreCase)
               && uri.Port == server.Port;
    }

    private async Task DownloadWithResumeAsync(Uri initialUri, bool credentialsAllowed, string destination, CancellationToken cancellationToken)
    {
        const long maxDownloadBytes = 512L * 1024 * 1024;
        const int attempts = 10;
        Exception? lastError = null;
        for (var attempt = 1; attempt <= attempts; attempt++)
        {
            var have = File.Exists(destination) ? new FileInfo(destination).Length : 0;
            if (have > maxDownloadBytes)
            {
                throw new PackageDownloadException("Download exceeds the 512 MB agent limit");
            }

            try
            {
                using var response = await SendDownloadRequestAsync(initialUri, credentialsAllowed, have, cancellationToken).ConfigureAwait(false);
                var status = (int)response.StatusCode;
                if (status == 416)
                {
                    return;
                }

                if (status >= 300)
                {
                    throw new PackageDownloadException($"Package download failed status={status}");
                }

                var partial = status == 206;
                if (partial)
                {
                    var range = response.Content.Headers.ContentRange;
                    if (have <= 0
                        || range is null
                        || !string.Equals(range.Unit, "bytes", StringComparison.OrdinalIgnoreCase)
                        || range.From != have)
                    {
                        throw new PackageDownloadException("Package resume returned an invalid Content-Range");
                    }
                }

                if (response.Content.Headers.ContentLength is { } contentLength
                    && (partial ? have + contentLength : contentLength) > maxDownloadBytes)
                {
                    TryDelete(destination);
                    throw new PackageDownloadException("Download exceeds the 512 MB agent limit");
                }

                await using var source = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
                var mode = partial && have > 0 ? FileMode.Append : FileMode.Create;
                await using var target = new FileStream(destination, mode, FileAccess.Write, FileShare.None, 81920, FileOptions.Asynchronous | FileOptions.WriteThrough);
                var buffer = new byte[81920];
                var total = mode == FileMode.Append ? have : 0;
                while (true)
                {
                    var read = await source.ReadAsync(buffer, cancellationToken).ConfigureAwait(false);
                    if (read <= 0)
                    {
                        break;
                    }

                    total += read;
                    if (total > maxDownloadBytes)
                    {
                        target.Close();
                        TryDelete(destination);
                        throw new PackageDownloadException("Download exceeds the 512 MB agent limit");
                    }

                    await target.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
                }

                target.Flush(flushToDisk: true);
                return;
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (PackageDownloadException)
            {
                throw;
            }
            catch (Exception ex)
            {
                lastError = ex;
                _log.Warn($"Package download interrupted attempt={attempt}/{attempts} bytes_present={have}: {ex.GetType().Name}");
                if (attempt < attempts)
                {
                    await Task.Delay(TimeSpan.FromSeconds(Math.Min(5, attempt)), cancellationToken).ConfigureAwait(false);
                }
            }
        }

        throw new InvalidOperationException($"Package download failed after {attempts} attempts: {lastError?.GetType().Name ?? "unknown"}");
    }

    private async Task<HttpResponseMessage> SendDownloadRequestAsync(
        Uri initialUri,
        bool credentialsAllowed,
        long resumeFrom,
        CancellationToken cancellationToken)
    {
        var current = initialUri;
        for (var redirectCount = 0; redirectCount <= 5; redirectCount++)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, current);
            if (resumeFrom > 0)
            {
                request.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(resumeFrom, null);
            }

            if (credentialsAllowed && IsSameOriginAsScanServer(current) && CurrentApiKey.Length > 0)
            {
                request.Headers.Add("X-API-Key", CurrentApiKey);
            }

            var response = await _downloadHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
            var status = (int)response.StatusCode;
            if (status is not (301 or 302 or 303 or 307 or 308))
            {
                return response;
            }

            var location = response.Headers.Location;
            response.Dispose();
            if (location is null)
            {
                throw new PackageDownloadException("Package redirect did not include a Location header");
            }

            var next = location.IsAbsoluteUri ? location : new Uri(current, location);
            if (next.Scheme is not ("http" or "https") || next.UserInfo.Length > 0)
            {
                throw new PackageDownloadException("Package redirect target is unsafe");
            }

            credentialsAllowed = credentialsAllowed && IsSameOriginAsScanServer(next);
            current = next;
        }

        throw new PackageDownloadException("Package download exceeded the redirect limit");
    }

    private sealed class PackageDownloadException : InvalidOperationException
    {
        public PackageDownloadException(string message)
            : base(message)
        {
        }
    }

    private static string HashFile(string path)
    {
        using var stream = File.OpenRead(path);
        using var sha = SHA256.Create();
        return Convert.ToHexString(sha.ComputeHash(stream)).ToLowerInvariant();
    }

    private static int RunInstaller(string fileName, IEnumerable<string> arguments, CancellationToken cancellationToken)
    {
        var info = new System.Diagnostics.ProcessStartInfo
        {
            FileName = fileName,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        foreach (var argument in arguments)
        {
            info.ArgumentList.Add(argument);
        }

        System.Diagnostics.Process? startedProcess;
        try
        {
            startedProcess = System.Diagnostics.Process.Start(info);
        }
        catch (Exception ex)
        {
            throw new InstallerLaunchException($"Failed to start {fileName}", ex);
        }

        if (startedProcess is null)
        {
            throw new InstallerLaunchException($"Failed to start {fileName}");
        }

        using var process = startedProcess;
        var deadline = DateTime.UtcNow.AddMinutes(15);
        while (!process.WaitForExit(1000))
        {
            if (cancellationToken.IsCancellationRequested)
            {
                try
                {
                    process.Kill(entireProcessTree: true);
                }
                catch (Exception)
                {
                    // ignore
                }

                throw new OperationCanceledException(cancellationToken);
            }

            if (DateTime.UtcNow > deadline)
            {
                try
                {
                    process.Kill(entireProcessTree: true);
                }
                catch (Exception)
                {
                    // ignore
                }

                throw new TimeoutException($"{fileName} did not finish in 15 minutes");
            }
        }

        return process.ExitCode;
    }

    private sealed class InstallerLaunchException : Exception
    {
        public InstallerLaunchException(string message)
            : base(message)
        {
        }

        public InstallerLaunchException(string message, Exception innerException)
            : base(message, innerException)
        {
        }
    }

    private static string SanitizeFileName(string? raw, string fallback)
    {
        var value = Text.Sanitize(raw);
        if (value.Length == 0)
        {
            value = fallback;
        }

        var builder = new StringBuilder(value.Length);
        foreach (var symbol in value)
        {
            builder.Append(char.IsLetterOrDigit(symbol) || symbol is '.' or '_' or '-' ? symbol : '_');
        }

        var cleaned = builder.ToString().Trim('.', ' ');
        if (cleaned.Length == 0)
        {
            cleaned = fallback;
        }

        return cleaned.Length > 120 ? cleaned[..120] : cleaned;
    }

    private async Task<bool> TaskResultAsync(string taskId, string status, JsonObject? result, string error,
        CancellationToken cancellationToken, bool requireAck = false)
    {
        try
        {
            var body = new JsonObject
            {
                ["agent_id"] = _agentId,
                ["status"] = status,
                ["result"] = result,
                ["error_text"] = error,
            };
            using var request = new HttpRequestMessage(HttpMethod.Post, $"{_serverBase}/tasks/{Uri.EscapeDataString(taskId)}/result")
            {
                Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"),
            };
            request.Headers.Add("X-API-Key", CurrentApiKey);
            using var response = await _http.SendAsync(request, cancellationToken).ConfigureAwait(false);
            if ((int)response.StatusCode is < 200 or >= 300)
            {
                _log.Warn($"Task result failed task={taskId} status={(int)response.StatusCode}");
                return false;
            }

            if (!requireAck)
            {
                return true;
            }

            return InventoryClient.IsValidAck(await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false));
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _log.Warn($"Task result error task={taskId}: {ex.Message}");
            return false;
        }
    }

    private static JsonObject StatsNode(ScanRunStats stats) => new()
    {
        ["phase"] = stats.Phase,
        ["scanned"] = stats.Scanned,
        ["queued"] = stats.Queued,
        ["skipped"] = stats.Skipped,
        ["analysis_incomplete"] = stats.AnalysisIncomplete,
        ["local_incomplete"] = stats.AnalysisIncomplete,
        ["local_clean"] = stats.LocalClean,
        ["incidents"] = stats.Incidents,
    };

    private IEnumerable<string> TargetRoots()
    {
        var overrides = Text.Sanitize(Environment.GetEnvironmentVariable("SCAN_AGENT_ROOTS"));
        if (overrides.Length > 0)
        {
            return Text.Dedupe(overrides.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                .Where(Directory.Exists);
        }

        var roots = new List<string>();
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders");
            foreach (var name in new[] { "Desktop", "Personal", "{374DE290-123F-4565-9164-39C4925E467B}" })
            {
                var raw = Text.Sanitize(key?.GetValue(name));
                if (raw.Length > 0)
                {
                    roots.Add(Environment.ExpandEnvironmentVariables(raw));
                }
            }
        }
        catch (Exception)
        {
            // current user shell folders unavailable
        }

        var usersRoot = Path.Combine(Environment.GetEnvironmentVariable("SystemDrive") ?? "C:", "Users");
        var skippedUsers = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "all users", "default", "default user", "public", "defaultapppool",
        };

        if (Directory.Exists(usersRoot))
        {
            foreach (var userDir in Directory.EnumerateDirectories(usersRoot))
            {
                if (skippedUsers.Contains(Path.GetFileName(userDir)))
                {
                    continue;
                }

                foreach (var sub in new[] { "Desktop", "Documents", "Downloads" })
                {
                    var candidate = Path.Combine(userDir, sub);
                    if (Directory.Exists(candidate))
                    {
                        roots.Add(candidate);
                    }
                }

                try
                {
                    roots.AddRange(Directory.EnumerateDirectories(userDir, "OneDrive*"));
                }
                catch (Exception)
                {
                    // ignore
                }
            }
        }

        foreach (var name in new[] { "OneDrive", "OneDriveConsumer", "OneDriveCommercial" })
        {
            var value = Text.Sanitize(Environment.GetEnvironmentVariable(name));
            if (value.Length > 0)
            {
                roots.Add(value);
            }
        }

        foreach (var part in _extraRoots.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            roots.Add(part);
        }

        return Text.Dedupe(roots).Where(Directory.Exists);
    }

    public static (List<Dictionary<string, object?>> Matches, string Excerpt) ScanTextFile(
        string path,
        ScanPatternEngine engine,
        HashSet<string>? patternIds)
    {
        const int chunkChars = 1_000_000;
        const int overlapChars = 1_000;
        const int maxMatches = 100;

        var matches = new List<Dictionary<string, object?>>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var excerpt = string.Empty;

        Encoding encoding;
        try
        {
            var probe = new byte[64 * 1024];
            using var stream = File.OpenRead(path);
            var read = stream.Read(probe, 0, probe.Length);
            encoding = IsValidUtf8(probe, read) ? new UTF8Encoding(false) : Encoding.GetEncoding(1251);
        }
        catch (Exception)
        {
            encoding = Encoding.UTF8;
        }

        using (var reader = new StreamReader(path, encoding, detectEncodingFromByteOrderMarks: true, bufferSize: 64 * 1024))
        {
            var buffer = new char[chunkChars];
            var carry = string.Empty;
            while (true)
            {
                var read = reader.ReadBlock(buffer, 0, buffer.Length);
                if (read <= 0)
                {
                    break;
                }

                var chunk = carry + new string(buffer, 0, read);
                if (excerpt.Length < 4000)
                {
                    excerpt = chunk.Length > 4000 ? chunk[..4000] : chunk;
                }

                foreach (var hit in engine.Scan(chunk, patternIds))
                {
                    var key = $"{Text.Sanitize(hit.GetValueOrDefault("pattern"))}|" +
                              $"{Text.Sanitize(hit.GetValueOrDefault("value"))}|" +
                              $"{Text.Sanitize(hit.GetValueOrDefault("snippet"))}";
                    if (seen.Add(key))
                    {
                        matches.Add(hit);
                    }
                }

                if (matches.Count >= maxMatches)
                {
                    break;
                }

                carry = chunk.Length > overlapChars ? chunk[^overlapChars..] : chunk;
            }
        }

        return (matches.Take(maxMatches).ToList(), excerpt);
    }

    private static bool IsValidUtf8(byte[] buffer, int length)
    {
        try
        {
            new UTF8Encoding(false, throwOnInvalidBytes: true).GetString(buffer, 0, length);
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private string TryHash(string path)
    {
        try
        {
            using var stream = File.OpenRead(path);
            using var sha = SHA256.Create();
            return Convert.ToHexString(sha.ComputeHash(stream)).ToLowerInvariant();
        }
        catch (Exception)
        {
            return string.Empty;
        }
    }

    private static string UserFromPath(string path)
    {
        var parts = path.Split('\\', StringSplitOptions.RemoveEmptyEntries);
        for (var index = 0; index < parts.Length - 1; index++)
        {
            if (parts[index].Equals("Users", StringComparison.OrdinalIgnoreCase))
            {
                return parts[index + 1];
            }
        }

        return string.Empty;
    }

    private static HashSet<string>? NormalizeStringSet(JsonNode? node)
    {
        if (node is not JsonArray array)
        {
            return null;
        }

        return array
            .Select(item => Text.Sanitize(item?.ToString()))
            .Where(value => value.Length > 0)
            .ToHashSet(StringComparer.Ordinal);
    }

    private static HashSet<string>? NormalizeExtensions(JsonNode? node)
    {
        var normalized = NormalizeStringSet(node);
        if (normalized is null)
        {
            return null;
        }

        return normalized
            .Select(value => value.StartsWith('.') ? value.ToLowerInvariant() : "." + value.ToLowerInvariant())
            .Where(value => TextExtensions.Contains(value) || ImageExtensions.Contains(value)
                            || OfficeExtensions.Contains(value) || value == ".pdf")
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
    }

    private void WriteStatus()
    {
        try
        {
            var pending = Directory.Exists(_outboxPending)
                ? Directory.EnumerateFiles(_outboxPending, "*.json").Count()
                : 0;
            var status = new JsonObject
            {
                ["updated_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
                ["last_ingest_ok_at"] = _lastIngestOkAt,
                ["last_error"] = _lastError,
                ["outbox_pending"] = pending,
                ["version"] = AgentVersion.Value,
            };
            AtomicFile.WriteAllText(_statusFile, status.ToJsonString());
        }
        catch (Exception)
        {
            // status is best effort
        }
    }

    private bool MoveToDead(string path)
    {
        try
        {
            var target = Path.Combine(_outboxDead, Path.GetFileName(path));
            if (File.Exists(target))
            {
                File.Delete(target);
            }

            File.Move(path, target);
            return true;
        }
        catch (Exception ex)
        {
            _log.Warn($"Scan outbox dead-letter move failed: {ex.Message}");
            return false;
        }
    }

    private static bool TryDelete(string path)
    {
        try
        {
            File.Delete(path);
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    public void Dispose()
    {
        Stop();
        _http.Dispose();
        _downloadHttp.Dispose();
    }
}

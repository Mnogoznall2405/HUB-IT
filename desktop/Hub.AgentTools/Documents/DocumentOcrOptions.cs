namespace Hub.AgentTools.Documents;

/// <summary>
/// Configuration for the optional native-OCR fallback behind read_pages. Disabled by default:
/// when HUB_DOCUMENTS_OCR_ENABLED is not set to an affirmative value the PDF pipeline behaves
/// exactly as the hardened slice — no worker process is ever launched, no model path is probed.
/// All model data must be local, integrity-verified and offline; the worker never downloads.
/// </summary>
public sealed record DocumentOcrOptions
{
    public bool Enabled { get; init; }
    public string WorkerPath { get; init; } = "";
    public string ModelsDir { get; init; } = "";
    public string StructureModelsDir { get; init; } = "";
    public string TessdataDir { get; init; } = "";
    public string TessdataBestDir { get; init; } = "";
    public string WordlistsDir { get; init; } = "";
    public string ManifestPath { get; init; } = "";
    public string WorkerSha256 { get; init; } = "";
    public string BrokerPipeName { get; init; } = "";

    // hard ceiling — caller configuration can only tighten, never loosen. a scanned page costs
    // ~20-30 s of CPU OCR on office hardware; the batch budget must stay bounded even when the
    // model requests the maximum 20 pages
    public const int HardMaxTimeoutMs = 600_000;
    public int TimeoutMs { get; init; } = 240_000;

    // pages with fewer visible glyphs than this are treated as scans needing OCR — a text layer
    // with only whitespace or artifact characters is not usable content
    public const int MinUsefulTextChars = 10;

    public static DocumentOcrOptions FromEnvironment()
    {
        var enabledRaw = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_ENABLED") ?? "";
        var enabled = enabledRaw.Equals("1", StringComparison.OrdinalIgnoreCase)
            || enabledRaw.Equals("true", StringComparison.OrdinalIgnoreCase);
        var timeout = 240_000;
        var timeoutRaw = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_TIMEOUT_MS");
        if (int.TryParse(timeoutRaw, out var parsed))
            timeout = Math.Clamp(parsed, 5_000, HardMaxTimeoutMs);
        return new DocumentOcrOptions
        {
            Enabled = enabled,
            WorkerPath = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_WORKER") ?? "",
            ModelsDir = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_MODELS") ?? "",
            StructureModelsDir = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_STRUCTURE_MODELS") ?? "",
            TessdataDir = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_TESSDATA") ?? "",
            TessdataBestDir = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_TESSDATA_BEST") ?? "",
            WordlistsDir = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_WORDLISTS") ?? "",
            ManifestPath = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_MANIFEST") ?? "",
            WorkerSha256 = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_WORKER_SHA256") ?? "",
            BrokerPipeName = Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_BROKER_PIPE") ?? "",
            TimeoutMs = timeout,
        };
    }

    /// <summary>
    /// Validates that a launch is possible at all. Missing configuration must surface as a
    /// deterministic warning-bearing no-op, never as a half-launched process or a thrown
    /// internal error in front of the model.
    /// </summary>
    public bool IsLaunchable(out string reason)
    {
        if (!Enabled)
        {
            reason = "disabled";
            return false;
        }
        // Broker-mediated mode needs only the session-scoped pipe name. Worker and model paths
        // intentionally remain broker-owned and are not launch prerequisites inside the container.
        if (BrokerPipeName.Length > 0)
        {
            reason = "";
            return true;
        }
        if (WorkerPath.Length == 0 || !Path.IsPathFullyQualified(WorkerPath) || !File.Exists(WorkerPath))
        {
            reason = "worker executable not found";
            return false;
        }
        if (!WorkerPath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
        {
            reason = "worker path is not an executable";
            return false;
        }
        if (WorkerSha256.Length > 0 && (WorkerSha256.Length != 64 || !WorkerSha256.All(Uri.IsHexDigit)))
        {
            reason = "worker executable integrity pin is invalid";
            return false;
        }
        if (ModelsDir.Length == 0 || !Path.IsPathFullyQualified(ModelsDir) || !Directory.Exists(ModelsDir))
        {
            reason = "OCR model directory not found";
            return false;
        }
        // the integrity manifest is mandatory for every backend — without it the worker has no
        // trusted baseline and must not launch at all
        if (ManifestPath.Length == 0 || !Path.IsPathFullyQualified(ManifestPath) || !File.Exists(ManifestPath))
        {
            reason = "integrity manifest not found";
            return false;
        }
        if (TessdataDir.Length > 0 && !Directory.Exists(TessdataDir))
        {
            reason = "tessdata directory not found";
            return false;
        }
        if (WordlistsDir.Length > 0 && !Directory.Exists(WordlistsDir))
        {
            reason = "wordlists directory not found";
            return false;
        }
        reason = "";
        return true;
    }
}

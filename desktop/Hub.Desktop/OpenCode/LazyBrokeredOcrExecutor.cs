using System.IO;
using System.Security.Cryptography;
using Hub.AgentIsolation;
using Hub.Desktop.Diagnostics;

namespace Hub.Desktop.OpenCode;

/// <summary>
/// Deferred broker-side OCR provisioning. The expensive part of OCR provisioning (copying the
/// ~422 MiB payload into a session-scoped scratch profile and rehashing the copy against the
/// pinned manifest) does not need to happen on the broker bind critical path: the payload is
/// already integrity-validated in place by the whole-tree artifact validation, and the copy is
/// re-verified against the manifest whenever provisioning runs, so deferring it to the first
/// actual OCR invocation does not weaken any validation invariant. Sessions that never invoke
/// OCR — the common case — skip the copy and rehash entirely.
///
/// Provisioning is single-flight across concurrent first invocations and its outcome (success or
/// failure) is cached for the session lifetime, mirroring the eager fail-closed semantics: a
/// provisioning failure disables OCR for the session with no retry storm and never falls back to
/// direct in-container execution. If the session is disposed while provisioning is still in
/// flight, the freshly created executor is disposed by the provisioning continuation itself, so
/// no scratch AppContainer profile can leak.
/// </summary>
internal sealed class LazyBrokeredOcrExecutor : IDisposable
{
    // The OCR payload manifest is a few KiB of JSON; anything larger is malformed or hostile.
    private const long MaxManifestBytes = 1024 * 1024;

    private readonly string _ocrRoot;
    private readonly byte[] _pinnedManifestBytes;
    private readonly IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry>? _ocrTreePins;
    private readonly object _gate = new();
    private Task<OpenCodeBrokeredOcrExecutor?>? _provisioning;
    private OpenCodeBrokeredOcrExecutor? _resolved;
    private bool _disposed;

    private readonly Action<int, DateTimeOffset>? _workerSlotAcquired;

    private LazyBrokeredOcrExecutor(
        string ocrRoot,
        byte[] pinnedManifestBytes,
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry>? ocrTreePins,
        Action<int, DateTimeOffset>? workerSlotAcquired)
    {
        _ocrRoot = ocrRoot;
        _pinnedManifestBytes = pinnedManifestBytes;
        // Defensive copy: the verification trust root must be immutable for the session lifetime
        // even if a caller ever hands in a mutable dictionary it keeps writing to.
        _ocrTreePins = ocrTreePins is null
            ? null
            : new System.Collections.ObjectModel.ReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry>(
                new Dictionary<string, OpenCodeRuntimeArtifactManifestEntry>(ocrTreePins, StringComparer.OrdinalIgnoreCase));
        _workerSlotAcquired = workerSlotAcquired;
    }

    /// <summary>
    /// Cheap structural preflight mirroring the early exits of the eager path: when the payload
    /// is absent or the worker pin is malformed the broker exposes no OCR pipe at all, exactly as
    /// before. Only the expensive copy/seal/rehash is deferred. The payload manifest — the trust
    /// root for the deferred copied-tree rehash — is read and hash-pinned HERE, at bind time,
    /// against the hash produced by the whole-tree artifact validation. This keeps the deferred
    /// provisioning anchored to bind-time validation even though it runs minutes later: a source
    /// tree mutated after validation can no longer redirect the trust root, because the pinned
    /// bytes — not the mutable source manifest — drive verification and every worker invocation.
    /// </summary>
    public static LazyBrokeredOcrExecutor? TryCreate(
        string ocrRoot,
        string? modelManifestSha256,
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry>? ocrTreePins,
        Action<int, DateTimeOffset>? workerSlotAcquired = null)
    {
        if (string.IsNullOrWhiteSpace(modelManifestSha256) || modelManifestSha256.Length != 64)
            return null;
        // Without immutable pins for the complete ocr/** tree the deferred provisioning cannot
        // verify the executed worker dependency tree; OCR stays disabled (fail-closed).
        if (ocrTreePins is null || ocrTreePins.Count == 0)
            return null;
        var worker = Path.Combine(ocrRoot, "worker", "Hub.Documents.Worker.exe");
        var models = Path.Combine(ocrRoot, "models", "ppocrv5-cyrillic");
        var structure = Path.Combine(ocrRoot, "models", "structure");
        var tessdata = Path.Combine(ocrRoot, "tessdata-fast");
        var tessdataBest = Path.Combine(ocrRoot, "tessdata-best");
        var manifest = Path.Combine(ocrRoot, "MANIFEST.json");
        if (!File.Exists(worker) || !Directory.Exists(models) || !Directory.Exists(structure)
            || !Directory.Exists(tessdata) || !Directory.Exists(tessdataBest) || !File.Exists(manifest))
        {
            return null;
        }

        byte[] manifestBytes;
        try
        {
            var manifestInfo = new FileInfo(manifest);
            if (manifestInfo.Length == 0 || manifestInfo.Length > MaxManifestBytes)
                return null;
            manifestBytes = File.ReadAllBytes(manifest);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            return null;
        }

        var actualManifestHash = Convert.ToHexString(SHA256.HashData(manifestBytes));
        if (!string.Equals(actualManifestHash, modelManifestSha256, StringComparison.OrdinalIgnoreCase))
        {
            DesktopLog.Warning("Brokered OCR payload manifest failed the bind-time integrity pin; OCR disabled for this session.");
            return null;
        }

        return new LazyBrokeredOcrExecutor(ocrRoot, manifestBytes, ocrTreePins, workerSlotAcquired);
    }

    public async Task<BrokeredOcrPipeExecution> ExecuteAsync(
        BrokeredOcrRequest request,
        byte[] inputBytes,
        CancellationToken cancellationToken)
    {
        OpenCodeBrokeredOcrExecutor? executor;
        try
        {
            // The caller token applies only to this caller's wait: cancellation detaches the caller
            // but never cancels or poisons the shared session-scoped provisioning flight.
            executor = await ProvisionOnceAsync().WaitAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (ObjectDisposedException)
        {
            throw new BrokeredOcrException("provisioning-disposed", "The brokered OCR session is already torn down.");
        }

        if (executor is null)
        {
            throw new BrokeredOcrException("provisioning-failed", "Brokered OCR provisioning failed; OCR is unavailable for this session.");
        }

        try
        {
            return await executor.ExecuteAsync(request, inputBytes, cancellationToken).ConfigureAwait(false);
        }
        catch (ObjectDisposedException) when (_disposed)
        {
            // The session can be torn down after provisioning handed out the executor but before
            // this caller entered it; surface the stable brokered error contract instead of a
            // raw framework exception. The filter keeps unrelated disposed-object defects visible
            // instead of misclassifying them.
            throw new BrokeredOcrException("provisioning-disposed", "The brokered OCR session is already torn down.");
        }
    }

    private Task<OpenCodeBrokeredOcrExecutor?> ProvisionOnceAsync()
    {
        lock (_gate)
        {
            if (_provisioning is not null)
                return _provisioning;
            if (_disposed)
                throw new ObjectDisposedException(nameof(LazyBrokeredOcrExecutor));
            // Provisioning deliberately ignores caller cancellation: it is session-scoped shared
            // state, so one caller cancelling must not poison or abort it for every other caller.
            _provisioning = Task.Run(ProvisionCore);
            return _provisioning;
        }
    }

    private OpenCodeBrokeredOcrExecutor? ProvisionCore()
    {
        OpenCodeBrokeredOcrExecutor? created;
        try
        {
            created = OpenCodeBrokeredOcrExecutor.TryCreate(
                _ocrRoot,
                _ocrTreePins,
                _workerSlotAcquired,
                pinnedManifestBytes: _pinnedManifestBytes);
        }
        catch (Exception exception)
        {
            // Same fail-closed contract as the eager bind path: provisioning failure disables OCR
            // for this session only, never a silent fallback to direct in-container execution.
            DesktopLog.Warning($"Lazy brokered OCR provisioning failed; error_type={exception.GetType().Name}");
            created = null;
        }

        lock (_gate)
        {
            if (_disposed)
            {
                // The session was torn down while the copy/rehash was still running; dispose the
                // freshly created executor here so its scratch AppContainer profile cannot leak.
                try { created?.Dispose(); } catch { }
                return null;
            }

            _resolved = created;
            return created;
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed)
                return;
            _disposed = true;
            try { _resolved?.Dispose(); } catch { }
            _resolved = null;
        }
    }
}

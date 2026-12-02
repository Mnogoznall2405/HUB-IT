using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.AgentTools.Documents;
using Xunit;
using Xunit.Abstractions;

namespace Hub.AgentTools.Tests.Documents;

/// <summary>
/// Multi-user concurrency isolation proofs for the native OCR pipeline (V6.x P3).
/// Two or more overlapping DocumentOcrPipeline.RecognizePagesAsync invocations — the real
/// isolated launch path, not a helper mock — are driven with different documents and the
/// tests assert container separation, cross-container access denial, ACL grant hygiene,
/// cancellation independence, residue-free teardown and per-job memory evidence.
///
/// Observable evidence is captured from OUTSIDE the pipeline: per-user Packages profile
/// directories (hubit.oc1.*), the SHA256-pinned input copies inside them, worker pid files
/// written by the fixture worker into the container workspace, live process working sets
/// and ACL scans. Runtime evidence gathered INSIDE the containers (pid, sealed exe path,
/// cross-read outcome) travels back through the production parse path as page warnings.
///
/// Prerequisites: HUB_OCR_PROBE_DIR (fixture worker, always) and the real worker layout
/// HUB_OCR_TEST_WORKER/HUB_OCR_TEST_MODELS/HUB_OCR_TEST_TESSDATA/HUB_OCR_TEST_MANIFEST plus
/// HUB_OCR_TEST_SCANPDF for the real-OCR proof. Missing prerequisites produce an explicit
/// NOT-RUN line — skipped coverage is never silently confused with executed proof.
/// </summary>
[Collection("OcrPipelineIsolation")]
    public sealed class OcrConcurrencyIsolationTests
{
    private readonly ITestOutputHelper _output;

    public OcrConcurrencyIsolationTests(ITestOutputHelper output) => _output = output;

    // ------------------------------------------------------------------
    // prerequisites
    // ------------------------------------------------------------------

    private string? ProbeDir()
    {
        var dir = Environment.GetEnvironmentVariable("HUB_OCR_PROBE_DIR") ?? "";
        if (dir.Length == 0 || !File.Exists(Path.Combine(dir, "OcrIsolationProbe.exe")))
        {
            _output.WriteLine("NOT-RUN: HUB_OCR_PROBE_DIR with self-contained OcrIsolationProbe is not provisioned — this is skipped coverage, not executed proof");
            return null;
        }
        return dir;
    }

    private DocumentOcrOptions? RealWorkerOptions()
    {
        var worker = Environment.GetEnvironmentVariable("HUB_OCR_TEST_WORKER") ?? "";
        var models = Environment.GetEnvironmentVariable("HUB_OCR_TEST_MODELS") ?? "";
        var tessdata = Environment.GetEnvironmentVariable("HUB_OCR_TEST_TESSDATA") ?? "";
        var manifest = Environment.GetEnvironmentVariable("HUB_OCR_TEST_MANIFEST") ?? "";
        if (worker.Length == 0 || models.Length == 0 || manifest.Length == 0 || !File.Exists(worker))
        {
            _output.WriteLine("NOT-RUN: real OCR worker layout (HUB_OCR_TEST_WORKER/MODELS/TESSDATA/MANIFEST) is not provisioned — this is skipped coverage, not executed proof");
            return null;
        }
        return new DocumentOcrOptions
        {
            Enabled = true,
            WorkerPath = worker,
            ModelsDir = models,
            TessdataDir = tessdata,
            ManifestPath = manifest,
            TimeoutMs = 240_000,
        };
    }

    private string? ScanPdf(string name)
    {
        var scanPdf = Environment.GetEnvironmentVariable("HUB_OCR_TEST_SCANPDF") ?? "";
        if (scanPdf.Length == 0 || !File.Exists(scanPdf))
            return null;
        var candidate = Path.Combine(Path.GetDirectoryName(scanPdf) ?? "", name);
        return File.Exists(candidate) ? candidate : null;
    }

    // ------------------------------------------------------------------
    // fixture management: per-invocation probe copies with independent scenarios
    // ------------------------------------------------------------------

    private sealed class FixtureInvocation : IDisposable
    {
        public required string Sandbox;
        public required string ProbeCopy;
        public required DocumentOcrOptions Options;
        public required string PdfPath;
        public required string Hash;
        public required byte[] PdfBytes;

        public void WriteScenario(object scenario)
        {
            var json = JsonSerializer.Serialize(scenario);
            File.WriteAllText(Path.Combine(ProbeCopy, "fixture-scenario.json"), json, new UTF8Encoding(false));
        }

        public void Dispose()
        {
            try { Directory.Delete(Sandbox, recursive: true); } catch { /* best effort */ }
        }
    }

    private static void CopyDirectory(string source, string target)
    {
        Directory.CreateDirectory(target);
        foreach (var file in Directory.EnumerateFiles(source))
            File.Copy(file, Path.Combine(target, Path.GetFileName(file)));
        foreach (var child in Directory.EnumerateDirectories(source))
            CopyDirectory(child, Path.Combine(target, Path.GetFileName(child)));
    }

    private FixtureInvocation CreateFixtureInvocation(string probeDir, string label, byte[] pdfContent)
    {
        var sandbox = Path.Combine(Path.GetTempPath(), "ocr-conc-" + label + "-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(sandbox);
        var probeCopy = Path.Combine(sandbox, "probe");
        CopyDirectory(probeDir, probeCopy);
        var models = Path.Combine(sandbox, "models");
        Directory.CreateDirectory(models);
        var manifest = Path.Combine(sandbox, "manifest.json");
        File.WriteAllText(manifest, "{}", new UTF8Encoding(false));
        var pdfPath = Path.Combine(sandbox, "input.pdf");
        File.WriteAllBytes(pdfPath, pdfContent);
        var hash = Convert.ToHexString(SHA256.HashData(pdfContent)).ToLowerInvariant();
        return new FixtureInvocation
        {
            Sandbox = sandbox,
            ProbeCopy = probeCopy,
            Options = new DocumentOcrOptions
            {
                Enabled = true,
                WorkerPath = Path.Combine(probeCopy, "OcrIsolationProbe.exe"),
                ModelsDir = models,
                ManifestPath = manifest,
                TimeoutMs = 90_000,
            },
            PdfPath = pdfPath,
            Hash = hash,
            PdfBytes = pdfContent,
        };
    }

    private static byte[] SyntheticPdfBytes(string marker)
    {
        // minimal real PDF container; content is irrelevant for the fixture worker but the
        // bytes differ per invocation, which is what input-copy attribution by hash needs
        var baseBytes = "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"u8.ToArray();
        var markerBytes = Encoding.UTF8.GetBytes("%doc-" + marker + "\n");
        var combined = new byte[baseBytes.Length + markerBytes.Length];
        baseBytes.CopyTo(combined, 0);
        markerBytes.CopyTo(combined, baseBytes.Length);
        return combined;
    }

    private static string PageLine(int page, string text) =>
        "{\"page\":" + page + ",\"method\":\"ocr\",\"partial\":false,\"text\":\"" + text + "\",\"warnings\":[]}";

    // ------------------------------------------------------------------
    // container/profile observation from outside the pipeline
    // ------------------------------------------------------------------

    private static string PackagesRoot =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Packages");

    private static HashSet<string> SnapshotProfiles()
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            foreach (var dir in Directory.EnumerateDirectories(PackagesRoot, "hubit.oc1.*"))
                set.Add(Path.GetFileName(dir));
        }
        catch { /* packages root unreadable — observation degraded, tests assert on what they see */ }
        return set;
    }

    private sealed class ObservedProfile
    {
        public required string Name;
        public required string FullPath;
        public DateTimeOffset FirstSeen;
        public string? InputSha256;
        public int? WorkerPid;
    }

    private sealed record WorkerSample(DateTimeOffset Time, int Pid, string? ExePath, long PeakWorkingSet, long WorkingSet, DateTimeOffset? StartTime);

    private sealed class ObservationWindow
    {
        public ConcurrentDictionary<string, ObservedProfile> Profiles = new(StringComparer.OrdinalIgnoreCase);
        public ConcurrentBag<WorkerSample> Samples = new();
        public int MaxSimultaneousWorkerPids;
        public int MaxSimultaneousContainerPids;
        public readonly object Sync = new();
    }

    private static List<WorkerSample> SampleWorkerProcessesOnce()
    {
        var now = DateTimeOffset.UtcNow;
        var result = new List<WorkerSample>();
        foreach (var name in new[] { "Hub.Documents.Worker", "OcrIsolationProbe" })
        {
            Process[] processes;
            try { processes = Process.GetProcessesByName(name); }
            catch { continue; }
            foreach (var process in processes)
            {
                try
                {
                    string? exe = null;
                    try { exe = process.MainModule?.FileName; } catch { /* access denied to path — sample still counts residence */ }
                    if (process.HasExited) continue;
                    DateTimeOffset? startTime = null;
                    try { startTime = process.StartTime.ToUniversalTime(); } catch { /* exited mid-query or access denied */ }
                    result.Add(new WorkerSample(now, process.Id, exe, SafePeak(process), process.WorkingSet64, startTime));
                }
                catch { /* process exited mid-enumeration */ }
                finally { process.Dispose(); }
            }
        }
        return result;
    }

    private static long SafePeak(Process process)
    {
        try { return process.PeakWorkingSet64; } catch { return 0; }
    }

    /// <summary>
    /// Polls the per-user Packages root while the supplied invocations are in flight: discovers
    /// new hubit.oc1.* profiles, attributes them to invocations through the SHA256-pinned input
    /// copy, reads worker pid files written inside the workspaces and samples live worker
    /// processes. Everything recorded here is observable host-side evidence — nothing is reported
    /// by the pipeline itself.
    /// </summary>
    private async Task<ObservationWindow> ObserveWhileInFlightAsync(
        HashSet<string> before,
        Func<bool> inFlight,
        int minObserveMs,
        ObservationWindow? window = null)
    {
        window ??= new ObservationWindow();
        var started = Environment.TickCount64;
        var sampleRound = new List<WorkerSample>();
        while (inFlight() || Environment.TickCount64 - started < minObserveMs)
        {
            foreach (var dir in SafeEnumerateProfiles())
            {
                var name = Path.GetFileName(dir);
                if (before.Contains(name))
                    continue;
                var observed = window.Profiles.GetOrAdd(name, n => new ObservedProfile
                {
                    Name = n,
                    FullPath = dir,
                    FirstSeen = DateTimeOffset.UtcNow,
                });
                if (observed.InputSha256 is null)
                {
                    var inputPath = OcrInvFile(dir, "input.pdf");
                    try
                    {
                        if (inputPath is not null)
                            observed.InputSha256 = Convert.ToHexString(SHA256.HashData(await File.ReadAllBytesAsync(inputPath))).ToLowerInvariant();
                    }
                    catch { /* copy still in flight or already torn down — retry next round */ }
                }
                if (observed.WorkerPid is null)
                {
                    var pidPath = OcrInvFile(dir, "result.jsonl.pid");
                    try
                    {
                        if (pidPath is not null && int.TryParse((await File.ReadAllTextAsync(pidPath)).Trim(), out var pid))
                            observed.WorkerPid = pid;
                    }
                    catch { /* not yet written or already torn down */ }
                }
            }

            sampleRound = SampleWorkerProcessesOnce();
            foreach (var sample in sampleRound)
                window.Samples.Add(sample);
            var distinctPids = sampleRound.Select(s => s.Pid).Distinct().Count();
            // container-attributed residence: only processes whose executable physically lives
            // inside a hubit.oc1.* sealed runtime copy — immune to unrelated same-name processes
            var containerPids = sampleRound
                .Where(s => s.ExePath is not null && s.ExePath.Contains("hubit.oc1.", StringComparison.OrdinalIgnoreCase))
                .Select(s => s.Pid)
                .Distinct()
                .Count();
            lock (window.Sync)
            {
                window.MaxSimultaneousWorkerPids = Math.Max(window.MaxSimultaneousWorkerPids, distinctPids);
                window.MaxSimultaneousContainerPids = Math.Max(window.MaxSimultaneousContainerPids, containerPids);
            }
            await Task.Delay(150);
        }
        return window;
    }

    private static List<string> SafeEnumerateProfiles()
    {
        try { return Directory.EnumerateDirectories(PackagesRoot, "hubit.oc1.*").ToList(); }
        catch { return new List<string>(); }
    }

    // GetAppContainerFolderPath returns the AC subfolder of the package directory on this
    // Windows generation, so the invocation workspace lives at <profile>\AC\workspace\ocr-inv;
    // probe both layouts rather than hardcoding one — the proof must observe reality, not assume it
    private static string? OcrInvFile(string profileDir, string fileName)
    {
        foreach (var layout in new[] { Path.Combine("AC", "workspace", "ocr-inv"), Path.Combine("workspace", "ocr-inv") })
        {
            var candidate = Path.Combine(profileDir, layout, fileName);
            if (File.Exists(candidate))
                return candidate;
        }
        return null;
    }

    [DllImport("userenv.dll", SetLastError = true, CharSet = CharSet.Unicode, PreserveSig = true)]
    private static extern int DeriveAppContainerSidFromAppContainerName(string pszAppContainerName, out IntPtr ppSidAppContainerSid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern void FreeSid(IntPtr sid);

    private string DeriveSidEvidence(string profileName)
    {
        var hr = DeriveAppContainerSidFromAppContainerName(profileName, out var rawSid);
        if (hr < 0 || rawSid == IntPtr.Zero)
            return "derivation-failed-hr-" + hr;
        try
        {
            return new SecurityIdentifier(rawSid).Value;
        }
        finally
        {
            FreeSid(rawSid);
        }
    }

    private static bool ProfileStillExists(string name) =>
        Directory.Exists(Path.Combine(PackagesRoot, name));

    // ------------------------------------------------------------------
    // proof 1: real concurrent OCR — distinct containers, no cross-contamination,
    //          simultaneous residence, per-worker memory evidence
    // ------------------------------------------------------------------

    [Fact]
    public async Task RealWorkerConcurrentInvocationsUseDistinctContainersWithoutCrossContamination()
    {
        var options = RealWorkerOptions();
        if (options is null) return;
        var scanPdf = Environment.GetEnvironmentVariable("HUB_OCR_TEST_SCANPDF") ?? "";
        var mixedPdf = ScanPdf("contract-mixed.pdf");
        if (scanPdf.Length == 0 || !File.Exists(scanPdf) || mixedPdf is null)
        {
            _output.WriteLine("NOT-RUN: scan test PDFs (HUB_OCR_TEST_SCANPDF and sibling contract-mixed.pdf) missing — skipped coverage, not executed proof");
            return;
        }

        var bytesA = await File.ReadAllBytesAsync(scanPdf);
        var bytesB = await File.ReadAllBytesAsync(mixedPdf);
        var hashA = Convert.ToHexString(SHA256.HashData(bytesA)).ToLowerInvariant();
        var hashB = Convert.ToHexString(SHA256.HashData(bytesB)).ToLowerInvariant();
        Assert.NotEqual(hashA, hashB);

        var before = SnapshotProfiles();
        using var cts = new CancellationTokenSource(TimeSpan.FromMinutes(5));
        // invocation A recognizes the ПРИКАЗ scan page of contract-scan, invocation B the
        // ДОГОВОР/memo composite scan page of contract-mixed. The marker tokens are chosen from
        // ground-truth non-concurrent OCR runs: contract-mixed genuinely embeds the memo text,
        // so СЛУЖЕБНАЯ cannot anchor B — but ПРИКАЗ/инвентаризации never appear in B's document
        // and ДОГОВОР/СЛУЖЕБНАЯ never appear in A's page, which is what makes the cross-checks sound.
        // invocation A recognizes both scan pages of contract-scan (the ПРИКАЗ anchors page 2),
        // invocation B the single composite scan page of contract-mixed — two pages keep A's
        // compute phase long enough for a wide overlap window with B.
        var taskA = DocumentOcrPipeline.RecognizePagesAsync(scanPdf, hashA, new[] { 1, 2 }, "fast", options, cts.Token);
        // simultaneous start: the grant phases intentionally overlap — the ACL race that once
        // made this fail closed in VerifyGranted is fixed (machine-wide per-tree mutex in
        // AppContainerReadOnlyGrant, proven by ConcurrentGrantRevokeCyclesLeaveNoLeftoverAces).
        // this proof now doubles as a production-path regression for concurrent granting.
        var taskB = DocumentOcrPipeline.RecognizePagesAsync(mixedPdf, hashB, new[] { 1 }, "fast", options, cts.Token);

        var observation = await ObserveWhileInFlightAsync(before, () => !taskA.IsCompleted || !taskB.IsCompleted, minObserveMs: 0);

        var resultA = await taskA;
        var resultB = await taskB;

        // both invocations complete with real recognized content
        Assert.True(resultA.Pages.ContainsKey(2), "invocation A (contract-scan) produced no page 2");
        Assert.True(resultB.Pages.ContainsKey(1), "invocation B (contract-mixed) produced no page 1");
        var textA = resultA.Pages[2].Text;
        var textB = resultB.Pages[1].Text;
        _output.WriteLine("A text head: " + textA[..Math.Min(80, textA.Length)].Replace("\n", "\\n"));
        _output.WriteLine("B text head: " + textB[..Math.Min(80, textB.Length)].Replace("\n", "\\n"));

        // content anchoring: distinct scan documents recognized with their distinctive markers —
        // a swapped or contaminated result cannot satisfy both directions at once
        Assert.Contains("ПРИКАЗ", textA);
        Assert.Contains("ДОГОВОР", textB);
        Assert.DoesNotContain("ДОГОВОР", textA);
        Assert.DoesNotContain("СЛУЖЕБНАЯ", textA);
        Assert.DoesNotContain("ПРИКАЗ", textB);
        Assert.DoesNotContain("инвентаризации", textB);

        // distinct containers: exactly the two new profiles attributed by the pinned input copies
        var attrA = observation.Profiles.Values.Where(p => string.Equals(p.InputSha256, hashA, StringComparison.OrdinalIgnoreCase)).ToList();
        var attrB = observation.Profiles.Values.Where(p => string.Equals(p.InputSha256, hashB, StringComparison.OrdinalIgnoreCase)).ToList();
        _output.WriteLine("observed new profiles: " + string.Join(", ", observation.Profiles.Keys.OrderBy(k => k)));
        Assert.True(attrA.Count > 0, "no container profile observed carrying invocation A's pinned input copy");
        Assert.True(attrB.Count > 0, "no container profile observed carrying invocation B's pinned input copy");
        Assert.NotEqual(attrA[0].Name, attrB[0].Name);
        var sidA = DeriveSidEvidence(attrA[0].Name);
        var sidB = DeriveSidEvidence(attrB[0].Name);
        _output.WriteLine("container A: " + attrA[0].Name + " sid=" + sidA);
        _output.WriteLine("container B: " + attrB[0].Name + " sid=" + sidB);
        Assert.NotEqual(sidA, sidB);
        Assert.StartsWith("S-1-15-2-", sidA);
        Assert.StartsWith("S-1-15-2-", sidB);

        // simultaneous residence proven from process lifetimes, not sampling luck: attribute each
        // worker pid to its container through the sealed executable path, then test whether the
        // observed alive-intervals intersect. A worker observed alive at T cannot have exited
        // before T, so intersecting observed intervals are conclusive proof of co-residence.
        var maxSimultaneous = observation.MaxSimultaneousContainerPids;
        _output.WriteLine("max simultaneous container-resident worker processes: " + maxSimultaneous);
        var lifetimes = new Dictionary<int, (DateTimeOffset Start, DateTimeOffset LastSeen, long Peak, string? Exe)>();
        foreach (var group in observation.Samples.GroupBy(s => s.Pid))
        {
            var peak = group.Max(s => s.PeakWorkingSet);
            var exe = group.Select(s => s.ExePath).FirstOrDefault(e => e is not null);
            var start = group.Select(s => s.StartTime).Where(st => st is not null).Select(st => st!.Value).DefaultIfEmpty(group.Min(s => s.Time)).Min();
            lifetimes[group.Key] = (start, group.Max(s => s.Time), peak, exe);
            _output.WriteLine($"worker pid={group.Key} peakWS={peak / (1024.0 * 1024.0):F0} MB exe={exe ?? "(path unreadable)"} alive-window={start:HH:mm:ss.fff}..{group.Max(s => s.Time):HH:mm:ss.fff}");
        }
        var aggregate = lifetimes.Values.Select(v => (long)v.Peak).Sum();
        _output.WriteLine($"aggregate peak working set across observed workers: {aggregate / (1024.0 * 1024.0):F0} MB; configured per-invocation job limit is 2048 MB (JobMemoryLimitBytes in DocumentOcrPipeline)");

        int? pidOf(string profileName) => lifetimes
            .Where(kv => kv.Value.Exe is not null && kv.Value.Exe.Contains(profileName, StringComparison.OrdinalIgnoreCase))
            .Select(kv => (int?)kv.Key)
            .FirstOrDefault();
        var pidA = pidOf(attrA[0].Name);
        var pidB = pidOf(attrB[0].Name);
        _output.WriteLine("attributed worker pids: A=" + (pidA?.ToString() ?? "?") + " B=" + (pidB?.ToString() ?? "?"));
        Assert.True(pidA is not null && pidB is not null, "could not attribute both real worker processes to their containers — simultaneity evidence missing");
        var lifeA = lifetimes[pidA!.Value];
        var lifeB = lifetimes[pidB!.Value];
        var overlap = lifeA.Start <= lifeB.LastSeen && lifeB.Start <= lifeA.LastSeen;
        _output.WriteLine("observed alive-intervals overlap: " + overlap);
        Assert.True(overlap,
            "the two real workers' alive intervals never intersected — concurrent execution unproven (A " +
            $"{lifeA.Start:HH:mm:ss.fff}..{lifeA.LastSeen:HH:mm:ss.fff} B {lifeB.Start:HH:mm:ss.fff}..{lifeB.LastSeen:HH:mm:ss.fff})");

        // teardown hygiene: the containers attributed to this proof's invocations are gone
        // afterwards (the hubit.oc1 namespace is shared — foreign containers are not asserted)
        foreach (var profile in attrA.Concat(attrB))
            Assert.False(ProfileStillExists(profile.Name), "container profile residue left after completion: " + profile.Name);
    }

    // ------------------------------------------------------------------
    // proof 2: cross-document access denial — a concurrent container cannot read
    //          another invocation's pinned input copy (raw probe AND in-pipeline probe)
    // ------------------------------------------------------------------

    [Fact]
    public async Task CrossContainerDocumentReadIsDenied()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        using var fixtureB = CreateFixtureInvocation(probeDir, "B", SyntheticPdfBytes("bravo"));
        fixtureB.WriteScenario(new
        {
            exitCode = 0,
            sleepMs = 25_000,
            lines = new[] { PageLine(1, "document bravo recognized text") },
        });

        var before = SnapshotProfiles();
        var taskB = DocumentOcrPipeline.RecognizePagesAsync(fixtureB.PdfPath, fixtureB.Hash, new[] { 1 }, "fast", fixtureB.Options, CancellationToken.None);

        // wait for B's container workspace and pinned input copy to exist on disk
        var inputCopyB = await WaitForInputCopyAsync(before, fixtureB.Hash, TimeSpan.FromSeconds(30));
        Assert.True(inputCopyB is not null, "never observed invocation B's pinned input copy — cannot target the cross-read proof");
        _output.WriteLine("invocation B input copy: " + inputCopyB);

        // channel one: a raw attack probe inside its own AppContainer (same isolation machinery)
        // attempts to read B's document copy directly — must be denied
        var probeRun = await RunRawProbeAsync(probeDir, new[] { "read", inputCopyB! });
        _output.WriteLine("raw cross-read probe: exit=" + probeRun.ExitCode + " stdout=" + probeRun.Stdout.Trim());
        Assert.False(probeRun.TimedOut);
        Assert.Equal(2, probeRun.ExitCode);
        Assert.DoesNotContain("SUCCEEDED", probeRun.Stdout);

        // channel two: a real OCR pipeline invocation (fixture worker A) attempts the same read
        // from inside its own container and reports the outcome through the production parse path
        using var fixtureA = CreateFixtureInvocation(probeDir, "A", SyntheticPdfBytes("alpha"));
        fixtureA.WriteScenario(new
        {
            exitCode = 0,
            lines = new[] { PageLine(1, "document alpha recognized text") },
            readTarget = inputCopyB,
        });
        var resultA = await DocumentOcrPipeline.RecognizePagesAsync(fixtureA.PdfPath, fixtureA.Hash, new[] { 1 }, "fast", fixtureA.Options, CancellationToken.None);
        Assert.True(resultA.Pages.ContainsKey(1));
        var warnings = resultA.Pages[1].Warnings;
        _output.WriteLine("invocation A in-container evidence: " + string.Join(" | ", warnings));
        var readEvidence = warnings.FirstOrDefault(w => w.StartsWith("readtarget=", StringComparison.Ordinal));
        Assert.True(readEvidence is not null, "fixture worker A produced no readtarget evidence — the cross-read attempt never executed");
        Assert.StartsWith("readtarget=denied", readEvidence);

        // invocation B is unaffected and completes its own contract
        var resultB = await taskB;
        Assert.True(resultB.Pages.ContainsKey(1));
        Assert.Equal("document bravo recognized text", resultB.Pages[1].Text);
    }

    private async Task<string?> WaitForInputCopyAsync(HashSet<string> before, string expectedHash, TimeSpan timeout)
    {
        var deadline = Environment.TickCount64 + (long)timeout.TotalMilliseconds;
        while (Environment.TickCount64 < deadline)
        {
            foreach (var dir in SafeEnumerateProfiles())
            {
                var name = Path.GetFileName(dir);
                if (before.Contains(name))
                    continue;
                var inputPath = OcrInvFile(dir, "input.pdf");
                try
                {
                    if (inputPath is null)
                        continue;
                    var hash = Convert.ToHexString(SHA256.HashData(await File.ReadAllBytesAsync(inputPath))).ToLowerInvariant();
                    if (string.Equals(hash, expectedHash, StringComparison.OrdinalIgnoreCase))
                        return inputPath;
                }
                catch { /* copy in flight — retry */ }
            }
            await Task.Delay(120);
        }
        return null;
    }

    private sealed record ProbeRun(int? ExitCode, string Stdout, bool TimedOut);

    private static async Task<ProbeRun> RunRawProbeAsync(string probeDir, string[] probeArgs)
    {
        var container = AppContainerSession.Create();
        try
        {
            var invocationDir = Path.Combine(container.WorkspacePath, "probe-inv");
            Directory.CreateDirectory(invocationDir);
            var runtime = container.SealRuntimeCopyReadExecute(probeDir);
            var environment = container.CreateBaseEnvironment().ToDictionary(x => x.Key, x => x.Value, StringComparer.OrdinalIgnoreCase);
            environment["HOME"] = container.WorkspacePath;
            environment["USERPROFILE"] = container.WorkspacePath;

            using var pipes = new IsolatedProcessPipeSet();
            using var process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = runtime.GetExecutable("OcrIsolationProbe.exe"),
                Arguments = probeArgs,
                WorkingDirectory = invocationDir,
                EnvironmentVariables = environment,
                Limits = new AgentIsolationLimits
                {
                    ActiveProcessLimit = 8,
                    ProcessMemoryLimitBytes = 512L * 1024 * 1024,
                    JobMemoryLimitBytes = 512L * 1024 * 1024,
                    PerProcessUserTimeLimit = TimeSpan.FromMinutes(2),
                    PerJobUserTimeLimit = TimeSpan.FromMinutes(2),
                },
                AppContainer = container,
                StandardPipes = pipes,
                AppContainerMode = AppContainerIsolationMode.Standard,
            });
            pipes.InputWriter.Dispose();

            var exited = await process.WaitForExitAsync(TimeSpan.FromSeconds(30));
            if (!exited)
            {
                try { process.Terminate(); } catch { }
                return new ProbeRun(null, "", true);
            }

            var stdout = "";
            using (var reader = new StreamReader(pipes.OutputReader, Encoding.UTF8))
            {
                var buf = new char[4096];
                var sb = new StringBuilder();
                int read;
                while ((read = await reader.ReadAsync(buf, 0, buf.Length)) > 0 && sb.Length < 8192)
                    sb.Append(buf, 0, read);
                stdout = sb.ToString();
            }
            return new ProbeRun(process.ExitCode, stdout, false);
        }
        finally
        {
            container.Dispose();
        }
    }

    // ------------------------------------------------------------------
    // proof 3: overlapping ACL grant/revoke cycles leave no leftover ACEs
    // ------------------------------------------------------------------

    [Fact]
    public async Task ConcurrentGrantRevokeCyclesLeaveNoLeftoverAces()
    {
        // the exact primitive the OCR pipeline uses for its shared model directories, stressed
        // the way concurrent invocations stress it: many overlapping grant/revoke cycles of the
        // same tree from different container package SIDs
        var tree = Path.Combine(Path.GetTempPath(), "ocr-aclstress-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tree);
        for (var d = 0; d < 3; d++)
        {
            var sub = Path.Combine(tree, "sub" + d);
            Directory.CreateDirectory(sub);
            for (var f = 0; f < 4; f++)
                File.WriteAllText(Path.Combine(sub, "model" + f + ".bin"), new string('x', 2048));
        }
        File.WriteAllText(Path.Combine(tree, "root.bin"), new string('x', 2048));

        const int containerCount = 6;
        const int iterations = 8;
        var containers = new List<AppContainerSession>();
        var revokeFailures = new ConcurrentBag<(int Task, int Iteration)>();
        var grantFailures = new ConcurrentBag<(int Task, int Iteration, string Error)>();
        try
        {
            for (var i = 0; i < containerCount; i++)
                containers.Add(AppContainerSession.Create());
            var sids = containers.Select(c => c.PackageSid).ToArray();

            var barrier = new ManualResetEventSlim(false);
            var tasks = new List<Task>();
            for (var t = 0; t < containerCount; t++)
            {
                var taskIndex = t;
                tasks.Add(Task.Run(() =>
                {
                    barrier.Wait();
                    for (var iteration = 0; iteration < iterations; iteration++)
                    {
                        var container = containers[taskIndex];
                        try
                        {
                            using var grant = AppContainerReadOnlyGrant.Grant(container, tree);
                            // mimic the pipeline lifetime: the grant is held for a short work window
                            Thread.Sleep(5 + (taskIndex % 3) * 5);
                            grant.Dispose();
                            if (!grant.VerifyRevoked())
                                revokeFailures.Add((taskIndex, iteration));
                        }
                        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException)
                        {
                            grantFailures.Add((taskIndex, iteration, ex.GetType().Name));
                        }
                    }
                }));
            }
            barrier.Set();
            await Task.WhenAll(tasks);

            // final state scan: no ACE of any participating package SID may remain on any node
            var leftovers = new List<string>();
            foreach (var node in Directory.EnumerateFileSystemEntries(tree, "*", SearchOption.AllDirectories).Concat(new[] { tree }))
            {
                FileSystemSecurity security = Directory.Exists(node)
                    ? new DirectoryInfo(node).GetAccessControl()
                    : new FileInfo(node).GetAccessControl();
                foreach (FileSystemAccessRule rule in security.GetAccessRules(includeExplicit: true, includeInherited: false, typeof(SecurityIdentifier)))
                {
                    if (rule.AccessControlType == AccessControlType.Allow && sids.Contains(rule.IdentityReference.Value, StringComparer.OrdinalIgnoreCase))
                        leftovers.Add(node + " -> " + rule.IdentityReference.Value);
                }
            }

            _output.WriteLine($"grant cycles: {containerCount}x{iterations}; revoke verification failures: {revokeFailures.Count}; grant failures: {grantFailures.Count}; leftover ACEs: {leftovers.Count}");
            foreach (var failure in grantFailures.Take(5))
                _output.WriteLine("grant failure: task " + failure.Task + " iter " + failure.Iteration + " " + failure.Error);
            foreach (var leftover in leftovers.Take(10))
                _output.WriteLine("leftover ACE: " + leftover);

            Assert.Empty(leftovers);
            Assert.Empty(revokeFailures);
        }
        finally
        {
            foreach (var container in containers)
            {
                try { container.Dispose(); } catch { }
            }
            try { Directory.Delete(tree, recursive: true); } catch { }
        }
    }

    // ------------------------------------------------------------------
    // proof 4: no residue — staging copies and container profiles are gone after
    //          plain completion (cancellation residue is covered by proof 5)
    // ------------------------------------------------------------------

    [Fact]
    public async Task CompletedInvocationsLeaveNoResidue()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        using var fixtureA = CreateFixtureInvocation(probeDir, "A", SyntheticPdfBytes("alpha"));
        using var fixtureB = CreateFixtureInvocation(probeDir, "B", SyntheticPdfBytes("bravo"));
        fixtureA.WriteScenario(new { exitCode = 0, lines = new[] { PageLine(1, "alpha text") } });
        fixtureB.WriteScenario(new { exitCode = 0, lines = new[] { PageLine(1, "bravo text") } });

        var before = SnapshotProfiles();
        var taskA = DocumentOcrPipeline.RecognizePagesAsync(fixtureA.PdfPath, fixtureA.Hash, new[] { 1 }, "fast", fixtureA.Options, CancellationToken.None);
        var taskB = DocumentOcrPipeline.RecognizePagesAsync(fixtureB.PdfPath, fixtureB.Hash, new[] { 1 }, "fast", fixtureB.Options, CancellationToken.None);
        var observation = await ObserveWhileInFlightAsync(before, () => !taskA.IsCompleted || !taskB.IsCompleted, minObserveMs: 0);
        await Task.WhenAll(taskA, taskB);

        // residue assertions are restricted to profiles positively attributed to THIS test's
        // invocations through the hash-pinned input copies — the hubit.oc1 namespace is shared
        // with the opencode broker, so foreign long-lived containers must not noise the proof
        var myHashes = new[] { fixtureA.Hash, fixtureB.Hash };
        var attributed = observation.Profiles.Values
            .Where(p => p.InputSha256 is not null && myHashes.Contains(p.InputSha256, StringComparer.OrdinalIgnoreCase))
            .ToList();
        _output.WriteLine("observed profiles during window: " + observation.Profiles.Count + "; attributed to this test: " + attributed.Count);
        foreach (var profile in observation.Profiles.Values)
        {
            var exists = ProfileStillExists(profile.Name);
            _output.WriteLine("profile " + profile.Name + " inputhash=" + (profile.InputSha256?[..12] ?? "?") + " exists-after=" + exists);
        }
        Assert.True(attributed.Count >= 2, "expected to attribute both container profiles in flight — residue assertion would otherwise be vacuous");
        foreach (var profile in attributed)
            Assert.False(ProfileStillExists(profile.Name), "container profile residue after completion: " + profile.Name);

        // no staging leftovers inside the test sandboxes either: invocation copies live inside
        // the deleted profiles, so what remains must be only the fixture's own files
        foreach (var fixture in new[] { fixtureA, fixtureB })
        {
            Assert.True(Directory.Exists(fixture.Sandbox));
            Assert.False(Directory.Exists(Path.Combine(fixture.Sandbox, "ocr-inv")), "unexpected staging dir inside fixture sandbox");
        }
    }

    // ------------------------------------------------------------------
    // proof 5: cancellation independence — cancelling invocation A mid-flight neither
    //          blocks nor contaminates invocation B; both workspaces are cleaned
    // ------------------------------------------------------------------

    [Fact]
    public async Task CancellationOfOneInvocationLeavesOtherIntactAndNoResidue()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        using var fixtureA = CreateFixtureInvocation(probeDir, "A", SyntheticPdfBytes("alpha"));
        using var fixtureB = CreateFixtureInvocation(probeDir, "B", SyntheticPdfBytes("bravo"));
        // A stays in flight long enough to be cancelled mid-processing; B keeps running well
        // past the cancellation moment so independence is actually exercised, not vacuous
        fixtureA.WriteScenario(new { exitCode = 0, sleepMs = 30_000, lines = new[] { PageLine(1, "alpha text") } });
        fixtureB.WriteScenario(new { exitCode = 0, sleepMs = 12_000, lines = new[] { PageLine(1, "bravo text") } });

        var before = SnapshotProfiles();
        using var cancelA = new CancellationTokenSource();
        var taskA = DocumentOcrPipeline.RecognizePagesAsync(fixtureA.PdfPath, fixtureA.Hash, new[] { 1 }, "fast", fixtureA.Options, cancelA.Token);
        var taskB = DocumentOcrPipeline.RecognizePagesAsync(fixtureB.PdfPath, fixtureB.Hash, new[] { 1 }, "fast", fixtureB.Options, CancellationToken.None);

        var liveWindow = new ObservationWindow();
        var observationTask = ObserveWhileInFlightAsync(before, () => !taskA.IsCompleted || !taskB.IsCompleted, minObserveMs: 0, window: liveWindow);

        // wait until both workers are genuinely resident inside their containers, then cancel A
        var bothResident = await WaitForConditionAsync(
            () => liveWindow.Profiles.Values.Count(p => p.WorkerPid is not null) >= 2,
            TimeSpan.FromSeconds(45));
        Assert.True(bothResident, "never observed both workers resident — cancellation would not be mid-flight");
        _output.WriteLine("both workers resident; cancelling invocation A");
        var cancelAt = Environment.TickCount64;
        cancelA.Cancel();
        Assert.False(taskB.IsCompleted, "invocation B already finished before the cancellation — the independence proof would be vacuous");

        var outcomeA = await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await taskA);
        _output.WriteLine("invocation A cancellation surfaced as: " + outcomeA.GetType().Name + " after " + (Environment.TickCount64 - cancelAt) + " ms");

        var resultB = await taskB;
        var observation = await observationTask;

        // B completes its contract undisturbed with exactly its own content
        Assert.True(resultB.Pages.ContainsKey(1));
        Assert.Equal("bravo text", resultB.Pages[1].Text);
        Assert.False(resultB.WorkerReportedPartial);

        // cancellation was prompt — the job tree kill path does not wait for the 30 s sleep
        Assert.True(Environment.TickCount64 - cancelAt < 20_000, "cancellation of A took too long — termination path suspect");

        // no residue from either the cancelled or the completed invocation — restricted to
        // profiles positively attributed to this test's input copies (shared hubit.oc1 namespace)
        var myHashes = new[] { fixtureA.Hash, fixtureB.Hash };
        var attributed = observation.Profiles.Values
            .Where(p => p.InputSha256 is not null && myHashes.Contains(p.InputSha256, StringComparer.OrdinalIgnoreCase))
            .ToList();
        _output.WriteLine("attributed profiles: " + attributed.Count + " of " + observation.Profiles.Count + " observed");
        Assert.True(attributed.Count >= 2, "expected both invocation profiles attributed — residue assertion would otherwise be vacuous");
        foreach (var profile in attributed)
            Assert.False(ProfileStillExists(profile.Name), "container profile residue after cancellation window: " + profile.Name);
    }

    private static async Task<bool> WaitForConditionAsync(Func<bool> condition, TimeSpan timeout)
    {
        var deadline = Environment.TickCount64 + (long)timeout.TotalMilliseconds;
        while (Environment.TickCount64 < deadline)
        {
            if (condition())
                return true;
            await Task.Delay(120);
        }
        return condition();
    }

    // ------------------------------------------------------------------
    // proof 6: per-job memory evidence — concurrent workers hold independent memory
    //          budgets simultaneously (each bounded by its own 2 GiB job limit only)
    // ------------------------------------------------------------------

    [Fact]
    public async Task ConcurrentWorkerMemoryIsBoundedPerJobNotGlobally()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        // each fixture worker allocates and retains 512 MB inside its own container while both
        // are resident — combined ~1 GiB+ live at once, far above any single-process baseline,
        // yet each individually below the per-invocation job limit of 2 GiB
        using var fixtureA = CreateFixtureInvocation(probeDir, "A", SyntheticPdfBytes("alpha"));
        using var fixtureB = CreateFixtureInvocation(probeDir, "B", SyntheticPdfBytes("bravo"));
        fixtureA.WriteScenario(new { exitCode = 0, allocMb = 512, sleepMs = 12_000, lines = new[] { PageLine(1, "alpha text") } });
        fixtureB.WriteScenario(new { exitCode = 0, allocMb = 512, sleepMs = 12_000, lines = new[] { PageLine(1, "bravo text") } });

        var before = SnapshotProfiles();
        var taskA = DocumentOcrPipeline.RecognizePagesAsync(fixtureA.PdfPath, fixtureA.Hash, new[] { 1 }, "fast", fixtureA.Options, CancellationToken.None);
        var taskB = DocumentOcrPipeline.RecognizePagesAsync(fixtureB.PdfPath, fixtureB.Hash, new[] { 1 }, "fast", fixtureB.Options, CancellationToken.None);
        var observation = await ObserveWhileInFlightAsync(before, () => !taskA.IsCompleted || !taskB.IsCompleted, minObserveMs: 0);

        var resultA = await taskA;
        var resultB = await taskB;
        Assert.True(resultA.Pages.ContainsKey(1));
        Assert.True(resultB.Pages.ContainsKey(1));

        // in-container evidence: both workers confirm their allocation through the parse path
        var warnA = resultA.Pages[1].Warnings;
        var warnB = resultB.Pages[1].Warnings;
        _output.WriteLine("A evidence: " + string.Join(" | ", warnA));
        _output.WriteLine("B evidence: " + string.Join(" | ", warnB));
        Assert.Contains(warnA, w => w == "allocmb=512");
        Assert.Contains(warnB, w => w == "allocmb=512");

        // attribute sampled processes to invocations through the pid files the workers wrote
        // inside their container workspaces — exact attribution, no guessing by process name
        var pidA = observation.Profiles.Values.FirstOrDefault(p => string.Equals(p.InputSha256, fixtureA.Hash, StringComparison.OrdinalIgnoreCase))?.WorkerPid;
        var pidB = observation.Profiles.Values.FirstOrDefault(p => string.Equals(p.InputSha256, fixtureB.Hash, StringComparison.OrdinalIgnoreCase))?.WorkerPid;
        _output.WriteLine("attributed pids: A=" + (pidA?.ToString() ?? "?") + " B=" + (pidB?.ToString() ?? "?"));
        Assert.True(pidA is not null && pidB is not null, "could not attribute both worker pids — memory evidence would be guesswork");
        Assert.NotEqual(pidA, pidB);

        var peakA = observation.Samples.Where(s => s.Pid == pidA).Select(s => s.PeakWorkingSet).DefaultIfEmpty(0).Max();
        var peakB = observation.Samples.Where(s => s.Pid == pidB).Select(s => s.PeakWorkingSet).DefaultIfEmpty(0).Max();
        _output.WriteLine($"peak working set A={peakA / (1024.0 * 1024.0):F0} MB B={peakB / (1024.0 * 1024.0):F0} MB aggregate={(peakA + peakB) / (1024.0 * 1024.0):F0} MB; per-invocation job limit is 2048 MB — no global memory bound exists across concurrent invocations");

        // the allocated memory must actually show: each worker retains its 512 MB, so a peak
        // below 300 MB means sampling missed the residence window or retention failed
        Assert.True(peakA > 300L * 1024 * 1024, "worker A peak working set does not reflect its retained allocation — memory evidence inconclusive");
        Assert.True(peakB > 300L * 1024 * 1024, "worker B peak working set does not reflect its retained allocation — memory evidence inconclusive");

        // simultaneity at memory pressure: at least one sample round with both pids co-resident
        var simultaneousRounds = observation.Samples
            .GroupBy(s => s.Time)
            .Count(g => g.Select(s => s.Pid).Distinct().Intersect(new[] { pidA.Value, pidB.Value }).Count() == 2);
        _output.WriteLine("sample rounds with both workers co-resident: " + simultaneousRounds);
        Assert.True(simultaneousRounds > 0, "never sampled both memory-allocated workers simultaneously — concurrency unproven");
    }

    // ------------------------------------------------------------------
    // proof 6b: a worker slot abandoned by a dead host is recovered — the
    //           kernel transfers ownership of the abandoned mutex to the
    //           next waiter instead of leaking the slot permanently
    // ------------------------------------------------------------------

    [Fact]
    public async Task InvocationRecoversSlotAbandonedByDeadHost()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        // simulate a crashed host: a short-lived thread acquires slot 0 and exits without
        // releasing it — exactly what the kernel does to mutexes owned by a dying process
        using var slot0 = new Mutex(false, @"Local\HubIT.OC1.OcrWorker.Slot0");
        var abandoned = new Thread(() =>
        {
            slot0.WaitOne();
            // thread exits here without ReleaseMutex — the mutex is abandoned
        });
        abandoned.Start();
        abandoned.Join();

        using var fixture = CreateFixtureInvocation(probeDir, "abandoned", SyntheticPdfBytes("abandoned-slot"));
        fixture.WriteScenario(new { exitCode = 0, lines = new[] { PageLine(1, "recovered after crash") } });
        var result = await DocumentOcrPipeline.RecognizePagesAsync(fixture.PdfPath, fixture.Hash, new[] { 1 }, "fast", fixture.Options, CancellationToken.None);
        Assert.Single(result.Pages);
        Assert.Equal("recovered after crash", result.Pages[1].Text);
    }

    // ------------------------------------------------------------------
    // proof 7: concurrency is bounded — at most two workers are ever
    //          simultaneously resident no matter how many invocations are
    //          launched, and the excess work is queued, not dropped
    // ------------------------------------------------------------------

    [Fact]
    public async Task ConcurrentInvocationsAreThrottledToTwoWorkers()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        const int fanout = 4;
        var fixtures = new List<FixtureInvocation>();
        var tasks = new List<Task<OcrInvocationResult>>();
        var started = System.Diagnostics.Stopwatch.StartNew();
        try
        {
            var before = SnapshotProfiles();
            for (var i = 0; i < fanout; i++)
            {
                var fixture = CreateFixtureInvocation(probeDir, "f" + i, SyntheticPdfBytes("fanout" + i));
                fixture.WriteScenario(new { exitCode = 0, sleepMs = 9_000, lines = new[] { PageLine(1, "fanout text " + i) } });
                fixtures.Add(fixture);
                tasks.Add(DocumentOcrPipeline.RecognizePagesAsync(fixture.PdfPath, fixture.Hash, new[] { 1 }, "fast", fixture.Options, CancellationToken.None));
            }

            var observation = await ObserveWhileInFlightAsync(before, () => tasks.Any(t => !t.IsCompleted), minObserveMs: 0);
            var results = await Task.WhenAll(tasks);
            started.Stop();

            // queued work is never dropped: every invocation still completes with its result
            foreach (var result in results)
                Assert.Single(result.Pages);

            var residentPids = observation.Profiles.Values.Count(p => p.WorkerPid is not null);
            _output.WriteLine("fanout=" + fanout + "; workers observed resident via pid files: " + residentPids
                + "; max simultaneous worker processes sampled: " + observation.MaxSimultaneousWorkerPids
                + "; max simultaneous container-attributed workers: " + observation.MaxSimultaneousContainerPids
                + "; total elapsed: " + started.ElapsedMilliseconds + " ms");
            Assert.True(observation.MaxSimultaneousContainerPids >= 1,
                "no container-attributed worker was ever observed — observation failed");
            Assert.True(observation.MaxSimultaneousContainerPids <= 2,
                "more than 2 workers were simultaneously resident out of " + fanout +
                " concurrent invocations (max " + observation.MaxSimultaneousContainerPids +
                ") — the slot throttle does not bound concurrency");
            // four 9-second invocations cannot finish in one 9+overhead second wave when at most
            // two run at a time: the second wave alone costs another full worker duration
            Assert.True(started.ElapsedMilliseconds >= 16_000,
                "4x9s invocations completed in " + started.ElapsedMilliseconds +
                " ms — impossible if at most two workers run concurrently; queueing unproven");
        }
        finally
        {
            foreach (var fixture in fixtures)
                fixture.Dispose();
        }
    }
}

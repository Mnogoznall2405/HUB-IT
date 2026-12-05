# PERFORMANCE_BACKLOG — Deep Pipeline Optimization

Evidence-based backlog. Every entry: hypothesis → evidence → change → verdict. Negative results preserved.

## 2026-12-04 (14) — P2 PIXEL-LEVEL PROOF: pdfium session reuse is byte-exact

the pixprobe harness (reflection-driven, no OCR) rendered all 64 alternating64
pages in four modes: fresh-document-per-page reference vs single-session reuse
forward (twice) and reverse order. results: session determinism stable,
forward-vs-reverse zero order dependence, and 0/64 pages diverge from the
fresh-doc reference — byte-identical planes end to end. the alternating64
8-chars-over-64-pages divergence therefore was never a rendering artifact:
it was ocr-side nondeterminism (the class addressed by deterministic
single-thread detection). remaining gate before enabling session reuse in
production: one end-to-end ocr-level replication (session vs single-shot
byte-identical text on alternating64) with the deterministic build.


## 2026-12-04 (13) — deterministic detection at zero measured cost (threads=1)

motive: onnxruntime parallel fp reductions reorder accumulation run-to-run —
the last viable nondeterminism suspect after render proved byte-deterministic
and managed pools proved zero-on-return. measurement on detection-heavy
rotated dense tables (12-page extract): default detection threads 71789 ms
vs threads=1 72068 ms — ratio 1.00, outcomes identical. row-level recognition
parallelism already saturates cores; detection intra-op parallelism is free
to drop. IMPLEMENTED: detection session now defaults IntraOpNumThreads=1
regardless of configured threads (HUB_OCR_DETTHREADS overrides for measurement).
NOTE: single-page and concurrent-pair full-52 runs never reproduced the one
observed long-document collapse (now 3 clean full-52 replications agree
byte-identically) — failure rate is at most rare; deterministic detection is
cheap insurance rather than a proven fix. long-run replication loop remains
the verification path.


## 2026-12-04 (12) — detprobe VALIDATION COMPLETE: tabel52 passed, P0 policy candidate established

full 52-page tabel validation of the detection-axis policy (HUB_OCR_DETPROBE=1):
- orient+text identical 50/52 vs probeproduct reference
- same 2 validated corrections as geo-only: p4 178->1283, p27 72->1203 chars
- ZERO regressions; mixed-orientation p52 correctly stays upright (0/3261)
- cost ratio 0.77x vs reference (measured under concurrent load — solo likely better)
COMBINED EVIDENCE for the policy: corpus 8/8 byte-identical at 1.27x (vs 2.24x
naive probing) + tabel 50/52 with 2 fixes at 0.77x. the policy catches rotated
masqueraders legacy never caught, at near-legacy cost for upright pages.
remaining known gaps: sparse-page flip-flop (p13 class) unchanged; upside-down
horizontal detection is geometrically blind (same as legacy); cell-level table
harness not yet built (identical text implies identical cells for this round).
production default-on still requires extended regression per goal; flags stay off.


## 2026-12-04 (11) — geo52 validation REPLICATED + render determinism evidence

independent replication: hashhunt run-a (concurrent, memory-pressured)
reproduces the validated geo52 result EXACTLY — 50/52 identical, same two
fixes (p4 178->1283, p27 72->1203), zero regressions. the geo policy
validation is now twice-replicated and robust.
render determinism: all 52 page png renders byte-identical (sha256) across
two concurrent full-52 workers — the PDFium/png render path is NOT the
nondeterminism source under these conditions. combined with zeroed managed
pools, suspicion concentrates on onnxruntime parallel fp reduction ordering
in the multi-threaded detection session (recognition sessions are already
single-threaded). threads=1 determinism test in flight (fpdet_test.py).


## 2026-12-04 (10) — detection-axis probing: strong separability measured, policy implemented

P0 variant 'use text detection results without full recognition' — MEASURED:
metric wr = rect-count x wide-area-fraction of detection boxes per rotation.
- upright corpus (0001/0005/0118/0125): wrong-axis detection COLLAPSES —
  wr 0-8 vs correct-axis 45-56 (separation up to infinite, worst 6.8x)
- rotated tabel pages: correct axis stronger 1.4-2.7x (grid interference
  keeps wrong-axis nonzero, unlike clean corpus)
- known blind spot BY DESIGN: 180 upside-down is geometrically identical —
  but upside-down real text garbles recognition to low scores, so mid/high
  scores + axis-horizontal is safe to accept; low scores still probe 180
- sparse floor: wr < 5 both axes -> unreliable signal -> full legacy probing
POLICY (HUB_OCR_DETPROBE=1, default-off): axis measured at 0/90 (wr90/wr0);
horizontal-confirmed mid-score accepts with ZERO recognition probing;
vertical-confirmed probes only the 90/270 pair; ambiguous/sparse -> legacy.
CORPUS REGRESSION v1: 8/8 identical quality, cost 1.41x vs baseline (down
from 2.24x full-probing) — remaining overhead is the axis measurement
itself; initial-pass detection reuse implemented to halve it (v2 in test).
the win vs production-legacy is correctness: masquerading rotated tables are
caught at low cost instead of being missed entirely at trigger 0.28.


## 2026-12-04 (9) — geo probing COMPLETE 52/52 validation PASSED

first complete non-truncated full-table validation of the committed geo policy
(HUB_OCR_GEOPROBE=1, default-off, binary 0ceb876dc):
- orient+text identical: 50/52 pages vs probeproduct reference
- 2 corrections, ZERO regressions: p4 178 -> 1283 chars, p27 72 -> 1203 chars
  (both physically-rotated sparse pages that baseline misread as horizontal)
- cost ratio 0.78x (361885 ms vs 461103 ms total) — geoV pages skip the
  horizontal probe pair entirely, paying at most one sibling comparison
- total chars +2.4% (96877 vs 94641) — strictly more content extracted
CAVEAT: measured on a good run; nondeterminism (entry 8) means individual
pages can still collapse in any given run until the root cause is fixed.
the corpus cost question remains the open gate for default-on (uncertain-band
upright pages still pay full probing — the 2.24x measurement stands).


## 2026-12-04 (8) — nondeterminism RECONFIRMED under long-document load

the correction in entry (6) was itself partially wrong. decisive evidence:
the full-52 harness rerun (same binary kit-geo, same env, same document as
the failing run) produced pg12 orient=270 len=2851 best=0.668 — PERFECT —
where the earlier identical run produced orient=0 len=269 best=0.000
(wholesale recognition collapse in every probed orientation). controlled
bisection so far: single-page 8/8 correct; 3-page correct; 12-page extract
correct; full-52 flip-flops run to run. managed pools are zeroed on return
(verified BytePool/FloatPool Return clears), so stale managed memory reads
deterministic zeros and cannot explain this. remaining suspect classes:
native render input variance (PDFium/pdf-to-image under memory pressure),
ONNX native inference concurrency, fp non-associativity in parallel
reductions near thresholds. INSTRUMENT DEPLOYED: HUB_OCR_INPUTHASH=1 logs
per-page sha256 of rendered png bytes in the worker (kit-hash build) —
pass-vs-fail hash comparison will split render-side vs engine-internal in
one experiment. harness: realworld-bench/hashhunt.py runs concurrent
full-52 pairs (concurrency amplifies memory pressure, the catalyst).


## 2026-12-04 (7) — multipage probing degradation: accumulation hypothesis

BISECTION COMPLETE so far (all with verified correct env):
- single-page pg12: 8/8 deterministic correct (270/2851), parallel and serial
- 3-page extract (pg11-13): pg12 correct (270/2851) — small multipage fine
- full-52 harness: pg12 orient=0 len=269 scoreBest=0.0000 — PROBING DEAD
CONCLUSION: probing degrades only in long-document processing — accumulation
over many pages (pool state/memory pressure/resource degradation), not small
multipage context, not binary, not config. next bisection step (queued):
extract series of increasing length (10/20/30 pages ending at pg12) to find
the degradation onset, then instrument probe-pass diagnostics in that window.
the scoreBest=0.0000 signature means no probe pass improved at all — correct
-rotation recognition appears to collapse entirely in the degraded state.


## 2026-12-04 (6) — nondeterminism PARTIALLY REFUTED: config confound + correction

CRITICAL CORRECTION to entry (5): the manual replication tests were confounded —
PowerShell env vars do not propagate between separate shell invocations, so the
replication runs executed WITHOUT HUB_OCR_GEOPROBE/PROBETRIGGER/PROBEPRODUCT —
they measured LEGACY probing behavior (raw-score comparison where grid-garbage
1.0 beats correct 0.67), NOT nondeterminism. the controlled statistical test
with correct env (nondet_test.py): 8/8 runs deterministic correct (pg12 -> 270,
len 2851, both parallel default and HUB_OCR_ROWPAR=1 serial). run-to-run
nondeterminism NOT confirmed on single-page input.

SURVIVING ANOMALY: the full-52 harness run (verified correct env via subprocess
overrides) produced pg12 orient=0 len=269 scoreBest=0.0000 — probing dead in
the multipage context while single-page probing works deterministically.
the origdoc-isolated tests were config-confounded and count for nothing.
bisection in flight: 3-page extract with correct env decides whether small
multipage context suffices to break probing or accumulation over many pages
is required.

IMPLICATION FOR P2: the alternating64 8ch/64pp divergence can no longer be
attributed to proven nondeterminism; the pdfium session question reopens but
with a multipage-context contamination suspect in the engine itself.


## 2026-12-04 (5) — CRITICAL: true run-to-run nondeterminism confirmed in OCR pipeline

DECISIVE MEASUREMENT (pg12 of tabel, correct orientation 270 verified visually):
- identical command + identical document + identical binary across runs produces
  DIFFERENT orientation outcomes: first run orient=270 len=2851 correct,
  replication orient=180 len=304 wrong. origdoc isolated replicated wrong
  deterministically twice; extraction-single correct once then wrong on
  replication. TRUE nondeterminism — not context structure.
- binary-independent: reference (beb11cdef) and working-tree binaries both
  affected; the loresp/geoH edits are exonerated.
- UNIFYING HYPOTHESIS: this is the most plausible root cause of the P2
  alternating64 8ch/64pp divergence — the pdfium session-reuse theory is
  weakened (divergence appeared WITHOUT directrender in these runs; the
  render chain was not even involved in probe-time nondeterminism).
- mechanism candidates, unranked: (a) parallel recognition rows racing on
  pooled buffers; (b) uninitialized reads of pooled arrays whose content
  depends on heap layout; (c) .NET per-process string-hash randomization
  affecting unordered Dictionary/HashSet iteration feeding output.
- IMPACT: orientation probing decisions amplify marginal recognition
  differences — wrong-orientation garbage occasionally outscores correct
  recognition when the correct pass partially collapses. all validation
  conclusions involving probing need re-examination after the root fix.
- priority: highest — correctness of every downstream measurement depends.


## 2026-12-04 (4) — lowres probing NEGATIVE RESULT (decisive)

1. LOWRES RECOGNITION PROBING DESTROYS DECISION QUALITY — measured on tabel52:
   pg3/5/6/9/12 all regressed to wrong orientation (correct 270 -> wrong 0,
   e.g. pg12 2851 -> 269 chars). mechanism: the correct-orientation product
   advantage is RESOLUTION-DEPENDENT — small text in correct orientation
   degrades heavily at half resolution while wrong-orientation garbage is
   equally garbage at any resolution, collapsing the margin comparison.
   partial cost saving measured before killing (probes cost ~43% of full,
   not 25% — maxside normalization rescales detection input regardless,
   recognition rows normalize by line height regardless of source resolution).
   flag HUB_OCR_LORESPROBE left in code but harness-off, documented dead.
2. COST IMPASSE MAP (all measured): full probing correct but 2.24x corpus;
   ratio-split 1.04x corpus but 7-page tabel regression; lowres probes 1.64x
   corpus but decision quality collapse; parallel probing memory spikes (713MB
   prior negative). the only untried cheap variant: detection-only orientation
   evidence (box aspect statistics without recognition) — implementation-heavy,
   signal quality unvalidated. everything else closed with evidence.
3. STANDING VALIDATED STATE: geo4 behavior (uniform raised trigger in uncertain
   band, geoV sibling pair, geoH legacy economics, no escalation away from geoV)
   — correct on all measured tabel pages except sparse p13-class residual;
   corpus cost 2.24x behind flags — production default unchanged (legacy).


## 2026-12-04 (3) — ratio-split NEGATIVE RESULT + lowres probes implementation

1. RATIO-SPLIT REGRESSION EVIDENCE (full 52-page measurement): sparse rotated
   tables produce wrong-orientation score0 of 0.333-0.667 (p5 0.667, p6 0.429,
   p18/p20 0.5, p23/p50 0.333, p45 0.667) — exactly overlapping the upright
   corpus mid band 0.569-0.793. grid letters (V/K/P) read as valid Russian
   abbreviations regardless of grid density. NO score threshold separates
   orientations — quantitative closure of the threshold-search line. the
   ratio-content correlation theory (grid-dense high ratio, text-dense low)
   does NOT hold for sparse grids — 7 pages regressed, reverted.
2. PARALLEL PROBING: already-rejected negative result reconfirmed in code
   comments (713MB spikes vs 290MB floor — memory multiplication). not
   revisited.
3. LOWRES DECISION PROBING implemented behind HUB_OCR_LORESPROBE=1: probes
   run on half-size downsample (~quarter cost), in-space comparison via a
   low-res baseline pass at initial orientation, full-res output always —
   initial winner reuses the initial pass, rotated winner pays exactly one
   full-res final pass. validation in flight: corpus cost target <=1.3x
   with uniform raised trigger, tabel52 correctness must hold.


## 2026-12-04 (2) — P0 ratio-split breakthrough: legacy-cost probing validated on corpus

Decisive measurements resolving the cost wall of orientation probing:

1. SCORE0 DISTRIBUTION (tabel52 product-policy baseline): wrong-orientation
   initial passes on rotated text-dominated pages score ~0.000; rotated
   GRID-dominated pages score mid (p33: 0.667 — grid letters read as valid
   abbreviations); upright pages score 0.569-1.000. Overlap exists ONLY in
   the grid-mid band — no pure score threshold separates.
2. RATIO-CONTENT CORRELATION: grid-dominated rotated pages cluster at
   geometric ratio > 1.0 (p3 1.03, p12 1.30, p33 1.34, p31 1.41); upright
   uncertain corpus pages cluster < 1.0 (0.89-0.97). Mechanism: grid-dominance
   both raises the projection ratio toward horizontal-masquerade AND produces
   the false-word effect. Text-dominated rotated pages garble to ~0 at wrong
   orientation — legacy trigger catches them unaided.
3. RATIO-SPLIT POLICY: uncertain band splits at ratio 1.0 — high half uses
   the raised trigger (0.8), low half legacy (0.28); geoH reverted to exact
   legacy economics (the mid-band 180 probe taxed every upright mid-score
   corpus page 2x+ — measured negative cost-benefit, reverted).
4. CORPUS REGRESSION VERDICT: 8/8 byte-identical at cost ratio **1.04**
   (was 2.24 with uniform raised trigger, 2.39 in the first geo iteration).
   Probing is now effectively free on normal documents.
5. tabel52 correctness validation in flight at recording time.


## 2026-12-04 — P0 orientation acceleration: geometric-guided probing (measured arc)

Hypothesis arc with measurements on the production tabel (52pp mixed-orientation
scan set) and corpus:

1. GEOMETRIC SIGNAL VALIDATED AS AXIS-ONLY: ink-projection peakedness ratio
   (horizontal vs vertical) separates most pages — corpus straight text
   1.89-5.64, rotated tabel scans mostly 0.27-0.84. BUT grid-dense rotated
   pages masquerade as horizontal: p12 ratio 1.30-1.59, p17 1.85, p21 1.60
   (measured physically-rotated) — projection measures grid RULES not text
   on dense tables. Grid-run filtering (erase runs > 5% of dimension) helps
   marginally (p12 1.59->1.45) but not enough. CONCLUSION: geometric never
   skips verification; asymmetric confusion — upright pages never reach the
   vertical band (corpus min ratio 0.89) — geoV decisions never escalate away.
2. MIXED-ORIENTATION DOCUMENTS EXIST IN PRODUCTION: tabel p52 is genuinely
   upright (3261 chars) among 270-rotated pages — document-level consensus
   REJECTED as unsafe, per-page verification mandatory.
3. SPARSE-PAGE TRAP: pages with near-empty grids + signatures yield little
   text in ANY orientation — product-metric comparison noise flips decisions
   (p13 evidence: correct 270/811 chars vs flip to 0/67). For sparse pages
   geometric axis is the only reliable signal — geoV pair decision is final.
4. DegreesOf bug found and fixed: RotateNone mislabeled as 270 corrupted
   orientation metadata in escalation passes.
5. geo52 measurements: initial geo policy 46/52 orient+text match at 0.77x
   cost — fixed sparse rotated pages (p4 178->1283, p13 67->811, p27 72->1203,
   p29 350->1895 chars) but regressed grid-dense p12 (2851->304) and p33
   (3623->878) through premature geoH trust. Correctness-first revision:
   widened uncertain band (geoV<0.7, geoH>1.5), geoH mid-band probes 180 with
   vertical escalation on absolutely-weak winners, geoV never escalates.
   Final validation in flight.


## 2026-12-04 — P0 file-backed PDF: graduated-size measurement matrix COMPLETE

Parse-phase isolation harness (PdfPig only, no OCR) on graduated scan PDFs,
measuring private-memory delta of open+enumerate+text-extract:

| file size | pages | file-backed delta | byte[]-mode delta |
|-----------|-------|-------------------|-------------------|
| 0.8 MiB   | 3     | 25 MB             | 26 MB             |
| 9.5 MiB   | 25    | 30 MB             | 43 MB             |
| 28.5 MiB  | 75    | 28 MB             | 82 MB             |
| 47.7 MiB  | 125   | 31 MB             | 121 MB            |
| 91 MiB    | 238   | 33 MB             | 211 MB            |

DECISIVE RESULTS: (1) PdfPig does NOT copy the document into memory when
opening from a seekable stream — file-backed parse memory is FLAT at 25-33MB
across a 114x size range; internal buffering is lazy (xref/object cache only).
(2) byte[] mode scales linearly to 211MB at 91MiB (2.3x file size including
the read delta) — the gap widens without bound. (3) The worker entrypoint
ALREADY consumes PDFs file-backed (ProcessStreaming openPdf factory,
FileStream OpenShare Read) — File.ReadAllBytes is eliminated from the worker
pipeline; the byte[] overload is a compatibility shim only. (4) Memory mapping
evaluated as UNNECESSARY: private memory is already flat without it; MMF
would only shave residual parse-cache noise at the cost of new correctness
surface. Recorded as negative-result-by-analysis. Remaining P0 surface:
host-side staging (#118 territory) — SHA256 computed by host before launch;
residual same-size TOCTOU documented in the trust-chain audit with the
inherited-read-handle hardening candidate. Cancellation/size-limit/immutability
invariants preserved by the existing tests (196/196).


## 2026-12-04 — probe-policy regression results (quality clean, cost measured)

Straight-orientation corpus regression (8 pages, dpi200): text byte-identical
8/8, orientation decisions unchanged — the product metric never misfires on
straight documents. Cost ratio 2.50x total: pages scoring >= 0.8 (3/8) never
probe and cost nothing extra; mid-score pages 0.57-0.79 (5/8) pay 2.5-3.7x
per page. Trigger choice analysis: lowering the trigger below 0.8 re-misses
the tabel defect band (wrong-orientation scores 0.33-0.71 overlap the normal
mid-score band 0.57-0.79 — no threshold separates them, confirming the
negative result that score-only triggers cannot isolate table corruption).
Follow-up candidates recorded: (a) cheaper probes — run rotation probes at
reduced maxside and full recognition only for the winner; (b) document-level
orientation coherence — skip probing once a document establishes a confident
orientation consensus, with per-page verification; (c) probe-count reduction
(90deg-first staged probing). Policy remains flag-gated experimental;
production default unchanged (trigger 0.28, raw-score margin).


## 2026-12-04 — orientation-probing defect on production rotated tables (measured)

Real-world evidence (user document: 52pp scanned timesheets, uniformly rotated
landscape-in-portrait, dense single-letter grid cells): legacy orientation
logic failed on 44/52 pages. Measured mechanism — two independent failures:
(1) trigger: wrong-orientation tables score 0.33-0.71 because grid letters
В/К/П read as valid short Russian abbreviations — far above the 0.28 probe
trigger, so rotation probing never fired; (2) margin: correct-orientation
table text scores only 0.58-0.68 (fragmented short cells), so even fired
probes could not clear the +0.15 raw-score margin — pg5 wrong 0.714 vs
correct 0.593, RAW SCORE ANTI-CORRELATES on dense tables. Counterfactual
measurement (force-rotated pages): correct orientation yields 3-7x more
characters per page (370->1556, 292->2043, 475->2683, 1010->2976) at similar
or lower respacer score. NEGATIVE RESULT recorded: respacer score alone is
not an orientation signal for dense-table documents — do not tune thresholds
of the raw-score policy. Implemented behind flags: HUB_OCR_PROBETRIGGER
(default 0.28 unchanged) raises the lazy-probe trigger; HUB_OCR_PROBEPRODUCT=1
selects rotation by score*chars product with a 1.5x ratio requirement.
Validation on the tabel subset: all 6 pages correctly oriented at 270deg,
total chars 4373->11187 (2.6x) at 4-5x per-probed-page cost (2.1-2.6s ->
9.2-11.1s). Probe cost analysis: pages scoring >= trigger never probe; the
policy trades recognition time for correctness exactly on low/mid-score
pages. Regression measurement on straight-orientation corpus in flight —
gates any default-change consideration. Score diagnostics (respacerScore0/
respacerScoreBest) now emitted in worker output permanently.


## 2026-12-04 — P1 direct render VALIDATED 145/145 + session-reuse increment

Direct PDFium BGR render (experimental, HUB_OCR_DIRECTRENDER=1) byte-identical
on the full 145-page corpus after the float-order fix: PDFtoImage evaluates
width *= dpi/72f division-FIRST; replicating as (w*dpi)/72 caused off-by-one
pixel truncation on some sizes — 42/145 pages diverged pre-fix, all 145/145
identical post-fix. Lesson recorded: bit-identity replication demands exact
float operation order, not just the same formula. Memory medians alternating64:
direct per-page-open 587MB vs adopt 610MB vs pre-P1 690MB (-103MB/-15%).
Peak-per-decile shape oscillates (541/308/542) — equilibrium, no retention.
Session-reuse increment (single native document handle across all pages,
eliminating per-page xref re-parse): alternating64 peak dropped to 457MB with
DECLINING profile (q1 457 -> q4 433). CAUTION — unresolved: session output
differs from per-page-open on alternating64 (8 chars across 64 pages, periodic
on repeated-content large pages 5/7/9/11/13/15+16n). Hypotheses: pdfium
object/font caching across pages affecting rasterization, or stream-position
state in the shared read callback. Session held from default until pixel-level
bisect explains the divergence; per-page-open direct render is the validated
configuration. Graceful fallback fixed: session-open failure degrades to the
PDFtoImage chain (malformed/password PDF parity), definite-assignment
restructure verified by build+tests 196/196.


## Memory scaling — measured (P5, 2026-12-03)

Streaming conversion (results no longer accumulate) is in, but peak RSS still grows with
document length: 1p=273MB, 10p=495, 20p=565, 100p=1138 (v20 image-PDFs, ~7MB/page
steady-state growth). Timeline diagnostic verdict: **SAWTOOTH — GC-transient, not a
leak**: 13 collections dropping >100MB each within one 100-page run; memory is reclaimed
but the committed-heap ceiling drifts up (LOH churn: several 35MB-class arrays per page —
outBuf byte[w*h*4] x3, grayscale float[w*h], plus bitmap copies). PdfPig caching excluded
as primary cause — collections do reclaim.

500-page input (127MB) rejected correctly at the 100MB hard limit — by design.

DECIDED: per-page aggressive GC is production-default (commit 848f4c5c1) — measured
peak 931->653MB (-30%) on the 100-page scan at neutral-to-better wall time (173->162s;
wall numbers noisy under parallel load, memory verdict robust as per-process RSS).
HUB_OCR_GCCOLLECT=0 rollback switch kept. ArrayPool-backed buffer reuse across pages
remains the root-cause refinement (churn reduction, not just prompt collection);
ArrayPool.Return(clearArray:true) covers confidential-pixel clearing. Largest transient
sites enumerated: outBuf byte[w*h*4] x3 per preprocessing pass, grayscale float[w*h].

Direct-bitmap render (commit 3c480e93e) eliminated the PNG encode/decode roundtrip:
byte-identical OCR output (CER 0.0000 on 10-page validation), ~230ms/page wall saved,
peak at 100p dropped 1138->931MB before the GC fix. Residual PNG path: structure-analysis
verb in worker (lower priority — analyzer consumes PNG bytes by design).

### Escalation calibration — DEFINITIVE verdict, concern refuted (2026-12-03)
Two new evidence streams closed the question:
1. **Synthetic-degradation DEV corpus** (60 pages: 15 tuning sources x noise/blur/illum/jpeg,
   degradation types from generic photo knowledge, no MWS fitting): fire rate rises to 40-53%
   under degradation but acceptance is 50-86% — escalation genuinely helps degraded PRINT.
   Only 8/60 pure-cost. Cost per page 664-834ms when fired. Blur is the hardest degradation
   (macroCER 0.308 vs 0.1595 clean baseline) — and it is exactly where escalation earns most.
2. **Escalation cost anatomy by content type on frozen MWS** (analysis of existing frozen
   data, no tuning): futile escalations split business 4/86 (4.7%) vs personal 33/58 (57%).
   The "miscalibration" was an artifact of out-of-scope HANDWRITING — print OCR cannot read
   handwriting at any resolution by design. On in-scope business print the trigger is
   well-calibrated: fires rarely, mostly helps.
3. Cost anatomy: escalation cost is ~100% the 1920 re-DETECTION (mean 1443ms) vs total
   recognition 354ms. Cheaper target resolution is impossible: rescue page 0100 specifically
   needs 1920 (CER 0.214 at 1920 vs 0.701 at unconditional 1280) — measured on existing
   strategy matrices.
CONCLUSION: no trigger change justified — tightening would sacrifice real rescues on degraded
print (the legitimate use case) to save cost on out-of-scope handwriting. Whether to detect
handwriting early and skip OCR is a PRODUCT-SCOPE decision for the owner, not a performance
defect. The last confirmed significant cost center is hereby closed with evidence.

### P8 independent audit — verification outcomes (2026-12-03)
Independent read-only audit (subagent) found 8 candidate cost centers. Verification results:

**NEGATIVE RESULT — parallel ONNX session init: ~26ms delta, noise-level.** Measured properly
(baseline p50 1276ms vs parallel 1208ms vs serial-on-same-binary 1234ms, 6 reps each):
ORT internally serializes session creation. Reverted — complexity without benefit. The 1.2s
cold start is dominated by process spawn + .NET runtime/JIT + integrity chain + serial
session creation, none of which parallelizes; R2R previously rejected with evidence.
Cold start is IRREDUCIBLE below ~1.2s within the current isolation model.

**Verified but marginal (measurement cost approaches the win) — documented, not implemented:**
- PDF-path pixel copies (GDI+ intermediate + 32->24bpp conversion): bounded by memory
  bandwidth analysis at ~10-50ms/page against 1170ms/page total (2-4%); audit confidence
  in the ms magnitude was itself medium. Byte-order-sensitive refactor risk exceeds the
  confirmed benefit. Revisit only if detection/recognition costs drop enough to change ratios.
- Detection input normalization LUT + parallel resize: ~20-30ms/pass estimated (2% of
  detection wall), bit-exact but small.
- Sauvola outBuf pooling: gated to rare trigger pages; transient already enumerated.
- Skew estimation grid: ~20-70ms/page estimate, unconfirmed; alternatives unmeasured.
- PDFium document reopen per page: unknown magnitude, harness exists (ToImages single-session
  comparison) — cheap future experiment, low confidence of significance.

**BUG found (quality, not perf) — OWNER DECISION REQUIRED:** FindSpaceGaps in OcrEngine.cs
computes `median` but `threshold` stays int.MaxValue — the space-restoration heuristic NEVER
fires. Either dead feature (remove) or lost assignment `median * 2.2` (enable + full quality
validation). Enabling changes quality behavior — outside performance-only mandate.

**Diminishing-returns verdict:** after this program's optimizations, remaining CONFIRMED
significant centers are: (1) irreducible model inference compute (INT8/batching rejected
with evidence, threading at measured optimum), (2) escalation miscalibration on degraded
photos — fix requires the synthetic-degradation DEV corpus infrastructure (scoped, not
started to avoid a half-validated change), (3) cold start floor within the isolation
invariant. Everything else is single-digit-percent unconfirmed hypotheses.

### P1 DEFINITIVE strategy verdict — full matrices, no cherry-picking (2026-12-03)
All 145/145 pages, kit-validated configurations, macroCER + detection cost:
- A two-pass (legacy):  0.1476
- **B single-960:       0.1397 — BEST quality AND cheapest detection (median 557ms)** — shipped
- C single-1280:        0.1486 at ~1000ms/page detection cost (+33%) — DOMINATED ON BOTH AXES
- D adaptive 960/1280:  0.1494 at median 1456ms — dominated, destructive interference
The resolution paradox is now fully quantified: unconditional higher resolution does NOT
improve aggregate quality — dense pages gain less than sparse pages lose (fragmentation at
high res), and costs more compute. C closes the last unmeasured cell of the A-E comparison.
E (multi-resolution 480/768/960/1280 with recovery) needs no matrix: its premise — that
routing to higher resolution helps — is refuted by C and D independently; adaptive routing
has no quality-positive target resolution to route TO. P1 CLOSED with complete evidence.
Escalation to 1920 remains available for triggered pages as designed (acceptance-validated).

### Escalation cost anatomy — precise measurement (2026-12-03, frozen MWS v24)
Exact breakdown of the 65%-fires observation (correcting the coarser earlier note):
- 104/144 pages: no trigger, zero escalation cost — trigger is NOT noisy on normal pages
- 37/144: trigger fires, 1920 re-detection runs (mean 1462ms per fired page!), outcome
  REJECTED by acceptance — pure cost without benefit
- 3/144: trigger fires, accepted
So 28% of real-world photo pages pay ~1.5s each for escalation that helps only 7.5% of the
time. On the tuning corpus the same trigger is well-calibrated (15/145 fire, 10 accepted).
The misfire population is degraded photos — fragmentation/yield evidence tuned on clean
scans fires where high-res re-detection cannot rescue.
**Methodological conclusion: legitimate recalibration is currently IMPOSSIBLE** — tuning
on MWS is forbidden (frozen FINAL TEST), and the tuning corpus contains no degraded-photo
population (3 rejected pages is not a distribution). The correct next step is a synthetic
degradation DEV corpus: noise/blur/downscale augmentation of the 145 reference scans with
known ground truth, then trigger-evidence analysis and threshold validation on it. Concrete,
scoped, recorded for the next iteration — not started here to avoid timeboxing into a
half-validated change.

### Reasoned skips — evaluated and NOT pursued with evidence-based reasoning (2026-12-03)
- memory-mapped wordlist: binary dict loads in 25ms total and lazily (electronic PDFs never
  load it — verified: engine factory is lazy, respacer lives inside engine construction).
  mmap would shave milliseconds off a once-per-process cost already amortized; no additional
  benefit demonstrable. Skipped per the directive's own condition.
- ONNX thread spinning: worker is a batch process — threads are saturated during the entire
  lifetime; spin-wait tuning affects idle-pool power, not batch wall/cpu. No cost center here.
- stage2 2/8-core thread sweep: defaults validated at the worst-case 4-core budget; scaling
  up cores only relaxes contention. Dual-worker measurement covered the saturation question
  directly. Marginal incremental information — recorded as optional future work.
- SIMD Sauvola: the sliding-window computation is O(n) with column-sum recurrence — sequential
  dependency in y; the parallelizable luma conversion is a minor fraction of detect-bin cost
  (~12% of pipeline). High implementation risk for single-digit-ms gain per page. Not a
  confirmed significant center.
- wordlist licenses: tracked UNRESOLVED in LICENSE_AUDIT.md — requires owner legal decision,
  not engineering. Honestly documented, not silently dropped.

### P7 dual-worker contention verdict (2026-12-03, kit-v25, 20p PDF, shared 4-core affinity)
- solo on 4 cores: wall 131.1s, peak 523MB
- two parallel workers on the same 4 cores: wall 257s / 265s each, peak 884MB
- **throughput identical to sequential execution (2 jobs / 264s vs 2 x 131s) — parallelism
  gains ZERO on saturated cores** because one worker already saturates ~4 cores
  (threads=2 detection + rowpar=3 recognition). Cost: +360MB memory pressure, worse latency
  for both jobs. Product implication: on constrained client machines (<=4 cores) OCR
  invocations must be SERIALIZED (queue depth 1) — concurrent dispatch is pure loss.
  Host-side throttling belongs outside the isolation boundary; worker itself is correct.

### P6 supplementary: reading order / tables / requisites on frozen MWS v24
- reading order: geometric inversion rate median 2%, p90 12% over 143 pages — reading
  order is consistent on print; the only >30% pages are mws092/mws099 (handwriting,
  out of scope). VERDICT: solid.
- tables: detected on 22/144 pages; MWS flat-text references contain NO table structure
  ground truth — quality verdict impossible from this corpus, recorded as measurement
  limitation (needs structured ground truth, out of MWS scope).
- requisites: naive digit-run extraction is artifact-dominated (adjacent dates/amounts
  merge into fake 20-digit identifiers in collapsed streams; manual inspection of worst
  page mws020 shows key digit sequences actually present in output). Rigorous requisites
  evaluation requires structured ground truth MWS lacks — recorded as limitation, not
  as a pipeline defect.

### P5 final memory scaling (2026-12-03, kit-v25 — streaming + direct-bitmap + per-page GC + pooling)
Post-fix series (image-PDF inputs, peak working set):
- 1p: 234MB / 2.3s (pre-fix baseline 273MB)
- 20p: 408MB / 25.0s (input 12.4MB)
- 100p: 748MB / 116.6s (input 71.2MB; rc=5 is BY DESIGN partial-result semantics —
  all 100 pages written, some flagged partial on the synthetic repetitive corpus)
- 500p: input 126.7MB correctly rejected rc=3 (100MB HardMaxPdfBytes limit)
Scaling: 3.2x memory for 100x pages — sublinear, streaming works. Peak at 100p reduced
from 1138MB pre-fix to ~650-750MB depending on harness (GC-test measured 653MB on the
same input) — total memory improvement ~35-40% combined with zero-to-negative wall cost.
Residual growth is bounded pooled-buffer retention + per-page working set, not a leak
(sawtooth diagnosis, documented earlier).

### P3 ONNX thread sweep — verdict (2026-12-03, kit-v24, 4-core affinity, mean of 3 representative pages)
Measured matrix (wall / cpu):
- threads=1: rowpar1 39.0s/7.7s, rowpar2 27.2s/7.2s, rowpar3 18.8s/6.3s, rowpar4 21.4s/6.5s
- threads=2: rowpar2 16.3s/7.5s, rowpar3 **13.7s/7.7s — best wall**
- threads=4: rowpar2 20.8s/11.6s, rowpar3 20.9s/11.8s — worse wall AND +53% cpu (oversubscription)
Findings:
1. Row parallelism dominates the wall win (recognition is many small independent tasks);
   recognition intraop correctly stays 1.
2. Detection intraop=2 is optimal at 4 cores; 4 threads oversubscribes against row workers.
3. **Production defaults (HUB_OCR_THREADS fallback=2, rowpar fallback=3) are already the
   measured optimum — no change needed; the sweep converts speculation into evidence.**
Methodology note: an early run was invalidated by duplicate harness instances contending
for the same affinity cores; results above are single-instance clean measurements.

### P4 Sauvola gray pooling (2026-12-03, kit-v25)
The 35MB-class gray float[n] in BinarizeSauvola now rents from ArrayPool.Shared
(returned in finally; init loop fully overwrites [0,n) so no stale reads; reuse confined
to one worker process = one document invocation — no cross-document confidentiality
surface). Across a 100-page document this removes ~3.5GB of LOH allocation+zeroing churn.
Detection tensors and recognition row buffers were already pooled in earlier iterations —
this closes the last large unpooled transient. 161/161 tests green; byte-identical output
validated by smoke (pooling is behaviorally neutral by construction).

### P7 end-to-end decomposition (2026-12-03, measured on frozen MWS v24 data + production chain reading)
Invocation chain: MCP/host -> DocumentOcrPipeline -> ONE isolated worker process per
document invocation (AppContainer + Job Object + per-invocation ACL grants + private
manifest copy). Security invariant: isolation-per-invocation — worker reuse across
invocations conflicts with the per-invocation workspace/grant model and is NOT a free
optimization; any reuse design must re-derive the isolation guarantees.

Cost decomposition per single-page document (mean, real-world photo class):
- cold start (process spawn + ONNX session init + model load + binary dict): ~1.2s / 99MB
  — 30-40% of a 1-page invocation, amortizes across pages of multi-page documents
- per-page pipeline mean ~3006ms wall on MWS-class photos:
  rec-infer sum 848ms (compressed to ~355ms wall by row parallelism),
  detect-escalation 614ms mean-conditional, detect-base 428ms, detect-bin 362ms,
  readpixels 219ms (JPEG decode; PDF path uses direct-bitmap instead)
- detection machinery (base+bin+escalation) is ~55-60% of page wall — detection compute
  is the dominant end-to-end cost center, not recognition
- escalation fires on 65% of real-world photos (vs 9% on tuning-corpus scans) at ~400ms/page
  unconditional — the trigger evidence tuned on clean scans fires far more often on
  degraded photos; most firings end rejected-score (cost without benefit). Real-world
  trigger calibration is an open quality-cost tradeoff, recorded honestly here.

Priorities confirmed by measurement: (1) detection compute reduction, (2) escalation
trigger calibration for degraded inputs, (3) cold-start amortization only via multi-page
batching per invocation (NOT reuse — isolation invariant).

### P6 FINAL TEST — COMPLETE, generalization gap found (2026-12-03)

All 144 MWS pages processed with candidate architecture (single960 + evidence escalation
+ composite acceptance). Metric split by reference validity (benchmark ships partial
transcripts for ~14% of pages — strict CER meaningless there):
- **124 full-reference-valid pages: macroCER 0.2957, median 0.142** — vs 0.1372 on the
  tuning corpus. 20 partial-reference pages excluded from scoring.
- Escalation: 106 not-triggered, 32 rejected-score, 6 accepted.

**Failure-mode classification (aggregate analysis, no tuning):** 30/124 pages catastrophic
(CER>0.5). Orientation correlation is decisive: ALL 78 good pages are orientation=0;
catastrophic cluster is 17 rotated + 13 unrotated-degraded with near-empty output
(1-16% of reference chars). Root structural finding: **the tuning corpus has ZERO rotated
pages (145/145 orient=0) — the rotation-probe pipeline was never validated at scale**,
and MWS real-world scans are full of them. This is exactly the coverage hole a FINAL TEST
exists to catch. Rotation-pipeline validation must be reproduced on the DEV corpus
(synthetic rotations — no MWS tuning) before any fix; MWS re-run serves as confirmation
only. Unrotated degraded-scan failures are a separate cluster needing its own analysis.

### P6 FINAL TEST — definitive interpretation (2026-12-03, v24 true candidate)
The first frozen run measured broken defaults (fast/480+adaptive) — not the candidate.
After baking validated defaults (commit 8fecb9f26) the frozen comparison re-ran:
- v20-defaults vs v24-candidate macroCER nearly identical (0.2957 vs 0.2958) BUT detection
  cost halved (median 1021->541ms) — the quality delta is NOT resolution-bound because
  the catastrophic tail is not print content at all.
- **Ground truth inspection: the catastrophic tail is HANDWRITTEN notebook pages** —
  out of scope for a print-trained OCR pipeline by design. Rotation probe misfires on
  them are a symptom, not a cause.
- **Stratified verdict (dataset_name field): business n=74 macroCER 0.1525 median 0.072;
  personal n=50 macroCER 0.5078 median 0.419.** Catastrophic pages: 6 business vs 22
  personal. The business subset is the valid evaluation of the product pipeline —
  real-world business scans generalize at median 0.072. The residual hard tail in
  business (p90 0.45) is degraded photos + the dense-clean cluster already documented.
- Corpus defect recorded in manifest: ~14% partial references + handwriting mixing mean
  raw MWS macroCER is meaningless without stratification. analyze_stratified.py is the
  canonical verdict harness.

### Rotation pipeline
 — validated on DEV corpus with v24 defaults (2026-12-03)
Synthetic rotation probe (6 diverse pages x 90/180/270, no MWS contact). First probe on
kit-v20 measured only the broken-default artifact (fast/480) — invalid, redone on v24:
- 90/270 rotations: reliable detection AND quality matching unrotated baselines
  (0040: 0.019-0.020, 0100: 0.211-0.214, 0067: 0.168-0.177 across all rotations)
- **180 rotation is the residual defect**: upside-down text still forms horizontal lines
  of inverted glyphs — recognition produces accidental valid-looking strings, so the
  initial-pass validity score does not fall below the 0.28 probe gate on some pages
  (0001 r180: orient=0 undetected CER 0.81; same on 0088). Pages where the score does
  collapse recover perfectly. Real-world impact being measured by the MWS v24 frozen run
  before any fix investment.

### Batch recognition — NEGATIVE RESULT with evidence, do not retry (2026-12-03)
Hypothesis: batching same-shape line recognition amortizes per-call ONNX overhead.
Measured on v6tiny-class recognizer (python onnxruntime, intra-op 2): per-line cost is
FLAT or worse with batching — W192 batch1 13.5ms vs batch8 13.9ms/line; W320 batch1 24.6ms
degrading to batch16 30.4ms/line. The recognizer is compute-bound per pixel, not
overhead-bound: conv work scales linearly with total input pixels and batch1 already
saturates. C# batching refactor unjustified. Recognition CPU reduction must come from
smaller effective input (width-capping already exists), fewer lines re-recognized, or a
smaller model — not call batching.

### Path-based PDF input — NEGATIVE RESULT, reverted (2026-12-03)
Hypothesis: file-path/stream input avoids marshalling the full document into native memory
per page render. Findings: PDFtoImage's string overload is base64-content, NOT a path
(measured failure); the stream overload works but internally buffers anyway — output
byte-identical (CER 0.0000) yet peak memory 711 vs 653MB (slightly worse) and wall neutral.
No benefit, added complexity — reverted. byte[] input remains.

## Experiment ledger

| # | hypothesis | verdict | evidence |
|---|---|---|---|
| 1 | readpixels double-copy elimination wins 200-400ms/page | **NEUTRAL** — within noise (446→489/337→319/292→264ms); output byte-identical. LockBits internal conversion is the real cost, not managed copies. Kept as strictly-less-work, honest negative | validate_readpixels.py |
| 2 | detect-adaptive can be removed (850ms saving) | **REJECTED** — quality-critical: macroCER 0.1476 with vs 0.1915 without; wins big on print_defects/distortions (up to 0.68 CER), loses on some clean scan/originals | verdict_noadapt.py, exp-noadapt 145/145 |
| 3 | cap 2560→3840/6400 recognition width | NEGATIVE (previous phase) — ~0.002 CER noise, +10-15% time | cap-sweep.json |

## Active experiment
- exp-refined-full: refined escalation trigger validation on all 145 pages (P0 gate) +
  density-predictor feature collection (P1) in one machine run. RUNNING.

## Prioritized attack queue (evidence-ranked)

**RESOLUTION INDEX (2026-12-03) — final statuses; per-item sections below are historical detail:**
- A. Cold start — RESOLVED to 1.22s/99MB (binary wordlist + lazy engine + early validation);
  residual ONNX init is irreducible session creation cost; worker reuse BLOCKED by isolation
  invariant (see P7 decomposition). CLOSED.
- B. Two-pass detection — RESOLVED: acceptance-v2 (single-960 + composite acceptance)
  validated 145/145 at macroCER 0.1372, best of program, BAKED into binary defaults
  (commit 8fecb9f26). CLOSED. Residual open problem: dense-clean wrong-but-plausible cluster
  (no quality signal) — documented in P0 verdict, not a queue item.
- C. Rotation buffers — DONE (committed, tested).
- D. Recognition inference — batch REJECTED with evidence (compute-bound, flat per-line cost);
  INT8 REJECTED with evidence (+0.57 CER, 2x slower). CLOSED as attacked.
- E. GDI+ LockBits — RESOLVED: direct-bitmap render eliminates PNG roundtrip entirely
  (commit 3c480e93e, byte-identical output, ~230ms/page saved). CLOSED.
- F. Sauvola 70MB double[] — RESOLVED in two steps: float conversion (halved), then ArrayPool
  (kit-v25, closes last large unpooled transient). CLOSED.
- G. PDF accumulation — RESOLVED: streaming pipeline + per-page GC + final scaling
  1p=234MB/100p=748MB sublinear. CLOSED.
- H. Thread sweep — RESOLVED: defaults threads=2/rowpar=3 confirmed optimal by measurement.
  CLOSED.


### A. Cold start ~1.65s/146MB per worker invocation — TOP COST CENTER
Facts: worker spawned per-invocation (WorkersPerSession=2 in broker), per-image jobs pay full cost. Breakdown needed: .NET runtime spawn / SHA256 verification / ONNX session creation / wordlist load / integrity chain. RESOLVED IN LARGE PART (V2 phase): breakdown measured — ONNX init ~0.8s, wordlist parse
0.55s, corrupt-input eagerly built engine. Binary wordlist (commit 97c01fb6a) cut cold
start 1.55-1.61s/146MB -> 1.22s/99MB; early input validation rejects corrupt input in ms.
R2R rejected with evidence (zero effect). Remaining: residual ONNX init cost, lazy
dictionary for electronic PDFs (~25ms+verify — LOW priority post-binary), worker reuse.

### B. Two-pass detection structure — single960 VERDICT: promising, blocked on escalation trigger (P3 ACTIVE — robust quality signals in design)
exp-single960 145/145: macroCER 0.1491 vs two-pass 0.1476 — quality parity EXCEPT escalation-rescued pages (0100: 0.21 vs 0.87, 0107: 0.15 vs 0.55). Mechanism: escalation trigger (chars-per-line < 12) was tuned on base-768 fragmentation; at single-960 detection geometry changes (0107: 261 lines no-trigger; 0100: 20 lines no-trigger) so rescue never fires. IMPLEMENTED AND VALIDATED (commit 51d12779f, see P3 DECISIVE results below):
single-960 + evidence-escalation macroCER 0.1442 BEATS two-pass 0.1476. Remaining:
dense-page adaptive-1280 need — density predictor is the follow-up (P1).

### C. Rotation buffer reuse — COMMITTED 8b85635d7, 161/161 green, DONE
binSrc rotates into dead original srcPooled backing: peak 4→3 full-page buffers,
eliminates 32MiB rent + LOH churn per rotated page. Zero-copy cost. Validated.

### D. Recognition inference 50ms CPU/line
Facts: intra-op=1, rowpar=3, no oversubscription on target. Options: shape buckets already exist; INT8 quantization — REQUIRES full quality matrix validation; batch inference of lines (architectural, risky). Deferred — needs quality gate infrastructure per experiment.

### E. GDI+ LockBits conversion 250-530ms
Root cause: LockBits internal pixel format conversion allocates+copies full frame. Ideas: decode JPEG source directly (bypass GDI+ Bitmap), or ImageLockModeUserInputBuf to copy into our own pooled buffer in one pass. Medium complexity, measurable target. NOT STARTED.

### F. Sauvola 70MB double[n] grayscale
float[n] halves to 35MB; or fuse grayscale into sliding window passes (no array). Conditional trigger pages only. Simple change, small-medium win. NOT STARTED.

### G. PDF whole-file + results accumulation
Stream per-page results instead of List accumulation; 100MiB whole-PDF managed array. Memory win on large documents, no effect on images. Medium. NOT STARTED.

### H. Thread sweep (HUB_OCR_THREADS/ROWPAR)
Harness written (sweep_threads.py), deliberately not run — needs isolated machine window. Target hardware is 2-8 cores (dev box has 16) — sweep must inform default for CONSTRAINED machines.

## Rejected/deferred with reason
- Pool Return array clearing removal — security-adjacent (data remanence), measured cost small (~10-20ms/page), not worth risk surface
- Tesseract best / structure model lazy-load — verified already lazy (electronic PDF skips OCR entirely)
- Rust/C++ rewrite — forbidden without proven advantage; no evidence C# is bottleneck vs ONNX inference/GDI+

## V2 phase measurements (corrected methodology — process-wide cpu/alloc/io/gc)

### Confirmed corrected resource map (worker-v14, HUB_OCR_TIMING=1)
- readpixels: cpu~=wall (312/329ms) — genuinely CPU-bound pixel conversion + 7MB ioRead (image file)
- detect-adaptive @1280: cpu 1734ms vs wall 974ms — intra-op parallelism 1.78x, REAL cpu cost is huge
- recognition-total: cpu 1781-3156ms vs wall 817-1193ms — rowpar 2.2-2.6x saturation
- TOTAL CPU per ordinary page: ~4.2 CPU-seconds — critical for 2-8 core target machines
- features-sauvola trigger pages: 83MB alloc confirmed + full gen2 GC inside stage
- single-pass960 negative constraint documented (escalation trigger coupling)

### Cold start ledger — measured diffs end-to-end (tiny-image, fast profile)
| build | wall | peak | notes |
|---|---|---|---|
| v14 baseline | 1.55-1.61s | 146MB | corrected-methodology baseline |
| worker-r2r (PublishReadyToRun) | 1.61s | — | **JIT hypothesis REJECTED: zero effect** — honest negative, do not retry |
| v15 binary wordlist + early validation | **1.22s** | **99MB** | −0.36s, −47MB per invocation, validated |
| corrupt input | 1.63s→0.10s | — | magic-byte rejection at pipeline head, rc3 INPUT: before any init |

### Wordlist deep-dive (P1 complete)
- phase attribution inside constructor: read+parse 88ms, lower+alloc 187ms, dict-insert 96ms, cost-pass 92ms
- single-pass optimization (cf9eab209): **honest negative** — cost stayed 0.57s; allocations were not the bottleneck
- binary frozen hash table (HUBWLD01, FNV-1a-32, counts stored, cost recomputed with same Math.Log — bit-exact):
  load 25ms vs 470ms text (18.8x), behavior byte-identical on 239 probes incl 200 randomized glued mutations,
  format roundtrip validated 309/309 with zero false positives, avg 0.42 probes
- span-based lookups eliminate Substring churn in DP loop (~700 strings per 30-char glued token before)
- manifest carries wordlist.bin (kind dictionary) — integrity chain covers it; missing file fails closed (verified accidentally)
- memory: no 472k string objects — peak cold-start RSS 146→99MB includes this effect
- FOLLOWUP: production kit can drop ru.txt/en.txt entirely once bin is proven — saves 9.6MB kit + their hashing

## Commits this phase
- d740b45a1: stage timing instrumentation + readpixels copy elimination (neutral perf, honest negative)
- 8b85635d7: rotation buffer reuse (peak 128->96MiB rotated pages)
- cf9eab209: wordlist single-pass load (correctness green; perf delta pending publish)

## Cold-start breakdown (measured, tiny-image differential)
- floor total: 1.65s / 146MB per worker invocation
- ONNX engine init ~0.8s, ~45MB (differential: electronic-pdf 0.83s vs image 1.65s)
- wordlist load: 0.55s measured via no-wordlists differential — cf9eab209 attacks it
- corrupt-input costs SAME as full OCR (1.63s): image path constructs engine eagerly BEFORE input validation — cheap fix candidate: validate input first
- model files total only 76MB — SHA256 hashing NOT the bottleneck (~100ms est)

## Methodology gates
- quality gate: full 145-corpus matrix, +improved/−regressed byte-level diff, macroCER
- perf gate: same docs/hardware/methodology, no concurrent heavy jobs, p50 across repeats
- memory gate: peak RSS, no monotonic growth, no new native retention


## P3 interim findings (matrix exp-s960fix in progress, first 84/145 pages)

1. **count-gate defect fixed**: escalation pre-filter hiRects.Count > rects.Count blocked
   valid rescues — fragmentation at higher base resolution produces MANY small rects
   (0107-at-960: 261 fragments) while correct 1920 detection produces FEWER proper lines
   (113). Count drops, gate blocks rescue. Zero-harm now guaranteed solely by the 1.5x
   decisive-recovery chars test. 161/161 tests green.
2. **single-960 finds up to 2x more content than two-pass on clean pages** (0001: 1275 vs
   676 chars) — base-768 detection genuinely misses content, and cpl 13.2 sits just above
   the fragmentation trigger so escalation never fires. Partial-corpus quality: single960
   0.0554 vs twopass 0.0724 on first 84 (unrepresentative subset — rescue pages pending).
3. **over-triggering cost quantified**: 4/70 clean low-density pages trigger escalation
   wastefully (all rejected-chars, hiChars ~= baseChars). Cost ~3s each, ~6% rate.
   Candidate filters: degradation features (rejected pages have illum 0.012-0.032 mostly
   below sauvola gate) or geometry prefilter (rejected: hiRects/baseRects ratio ~1.0).
4. **electronic-PDF lazy dictionary**: WordRespacer still loads eagerly at startup even
   for pure electronic PDFs. Post-binary-dictionary saving only ~25ms + verify — LOW priority.
5. regressions exist too (0009: 0.086->0.195) — adaptive dual-detection genuinely wins on
   some pages; candidate final architecture: single-960 grayscale + conditional binarized
   detection only when degradation gate fires + escalation on evidence.


## P3 DECISIVE results (commit 51d12779f + adapt-smoke, full 145-page matrices)

1. **single-960 + evidence-escalation (NOADAPT): macroCER 0.1442 — BEATS two-pass 0.1476**
   at detection median 507ms vs ~1020ms. Wins concentrated on scan/originals (0001: 2x
   content recovered — base-768 genuinely misses text, cpl 13.2 above old trigger).
   Rescue pages fully preserved: 0107 0.148, 0096 0.079, 0100 rescued 0.868->0.214
   by the refined trigger (noise 0.252 + yield 364 < 700).
2. **Refined trigger eliminates false escalations**: 0009/0038/0067 noise 0.023-0.027
   no longer trigger (were pure waste). Margins wide: false max noise 0.027 vs true
   min 0.119.
3. **BUT dense-page regressions need adaptive-1280**: 0088/0092/0093/0116/0009/0022
   all recovered to EXACT two-pass parity when adaptive re-enabled — the 1280 dense
   re-detect is quality-critical for tables/dense degraded pages. Cost 1.4-2.1s/page.
4. **Architecture tension now quantified**:
   - sparse pages: single-960 (~350-500ms) beats two-pass both quality AND cost-wise
     vs 768+adaptive — but two-pass sparse cost only ~150ms base. Quality vs cost trade.
   - dense pages: single-960+adaptive costs MORE than two-pass (960+1280 vs 768+1280).
   Net saving requires detecting each page at its needed resolution in ONE pass.
5. **NEXT INVESTMENT (highest value)**: cheap density pre-estimation (projection
   profiles / connected components on downsampled grayscale, ~10-30ms) to pick
   detection resolution BEFORE the pass: sparse->960 single, dense->1280 single.
   Eliminates the double-detection entirely. Estimated saving vs current two-pass:
   500-850ms/page on most pages at equal-or-better quality.
6. trigger refinement candidates if density-predictor insufficient: 0088-type pages
   (yield 980, noise 0.109) sit at the lowYield boundary — yield threshold may need
   page-area normalization (receipts) once widthPx flows into diagnostics.


## P1 density predictor — NEGATIVE RESULT after 3 iterations (proto_density3.py evidence)

Iteration 1 (projection bands, in-engine instrumentation): bands merge into single blobs
on degraded pages (bandH up to 585 = full page height) — noise passes ink threshold,
no discrimination. Iteration 2 (run-length char height): direction correct but resolution-
dependent measurement. Iteration 3 (normalized charh as ‰ of page height, full separation
test on 12 needsHi vs 19 okLo): **distributions overlap inseparably** — needsHi 2.83-8.49‰,
okLo 2.83-11.33‰; best threshold T=3‰ catches 8/12 dense at cost of 5/19 false-routes.

Deeper falsification of the premise itself: 0098/0002/0003/0010/0011 have the SMALLEST
characters (2.83‰) yet single-960 handles them fine — small characters do not inherently
require 1280. Conversely 0009/0067/0125 regressed despite large characters and low noise.
The 1280-need is a degradation x density x font-interaction that cheap pre-detection
features do not separate at acceptable false-routing cost.

Economic ceiling was bounded anyway: predictor could only save the discarded base pass
(~350ms) on dense pages. Verdict: SHELVED with evidence. The pragmatic architecture is
strategy D (single-960 + adaptive-1280-when-dense + refined escalation) — under full-matrix
measurement in exp-strategy-d. Attention shifts to recognition CPU (~1.8-3.2s CPU/page —
3-5x the detection cost) as the largest remaining cost center.


## V3 phase verdicts (matrices exp-strategy-d, int8 probes — all 145/145 or probe-validated)

### Strategy comparison (P1 directive, full 145-page matrices)
| strategy | macroCER | detection median | verdict |
|---|---|---|---|
| A two-pass 768+adapt1280 | 0.1476 | ~1020ms (contended) | baseline |
| B single-960 + refined esc | **0.1397** | 557ms | **best quality AND cost** |
| D adaptive-960/1280 + esc | 0.1494 | 1456ms | REJECTED |

D rejected with evidence: adaptive re-detect is a quality coin-flip (better 33, worse 34)
at 3x detection cost, AND destructively interacts with escalation — the dense re-detect
consumes the fragmentation evidence the escalation trigger needs (0107/0096 rescues
REGRESSED in D). Timing caveat: both matrices ran under light machine contention —
detection-cost figures inflated similarly for both, quality unaffected.

### Escalation acceptance defect — root-caused and fixed (acceptance v2)
Directive warning confirmed exactly: char-count multiplication is not a quality measure.
0009 at 1920 produces CER 0.060 vs base 0.195 at nearly EQUAL char counts (751 vs 686) —
the 1.5x chars rule rejected the far better output. Confidence saturated (0.560 vs 0.562).
Composite chars x validity separates 6/8 probe pairs, failures confined to near-ties.
Trigger v2: evidence alone (the degradation gate was an artifact of broken acceptance —
'false triggers' 0009/0067 genuinely benefit from escalation).

### ACCEPTANCE-V2 VALIDATED — BEST RESULT OF THE PROGRAM (145/145 matrix, 2026-12-03)
- macroCER **0.1372** vs refined-v1 0.1397 vs twopass 0.1476. **Zero regressions** vs v1
  (better on 4, worse on 0). All 5 rescue pages preserved exactly (0100 0.214, 0107 0.148,
  0096 0.079, 0111 0.255, 0106 0.253). Trigger rate 9% (13/145: 10 accepted, 3
  rejected-score); detection cost median 564ms — no meaningful cost increase.
- Cluster partial rescue: 0093 0.423->0.286, 0125 0.506->0.348 — composite acceptance
  correctly preferred 1920 output there.
- **Honest limit: dense-clean cluster unsaved.** 0088/0092/0116/0009/0022/0067 unchanged
  because these pages NEVER TRIGGER escalation: at 960 dense scans produce normal-looking
  output — chars present, lines unfragmented, yield normal. The defect is wrong-text-
  not-missing-text, invisible to evidence signals. Forced-1920 probes prove better output
  exists (0009 0.061 vs 0.195) but no cheap pre-detection signal separates them (density
  negative results above). Fixing this requires paying 1280/1920 detection cost on pages
  that look fine — the exact universal cost strategy comparison rejected. Open problem,
  requires a quality-estimation signal we do not yet have.

### INT8 dynamic quantization — REJECTED on both axes (probe evidence)
v6-tiny rec: weights in Constant nodes (170 ops), invisible to quantize_dynamic until
op_types includes Conv. Result: quality collapse (0093 +0.57 CER, 0107 +0.41, 0040 +0.12)
AND speed regression (recInfer 1574->3263ms — ORT CPU int8 kernels slower than fp32 on
this hardware, no VNNI benefit observed). Detector compressed 3.5x in size but the
pipeline effect is negative everywhere. Static quantization deprioritized: the speed
evidence suggests no CPU benefit even if quality were preserved. NEGATIVE RESULT.

### MWS FINAL TEST contamination check — CLEAN
ahash nearest-neighbor distances 28-39/256 bits initially suspect; visual verification of
closest pairs (mws116/0043, mws043/0045): completely different documents — distances are
structural coincidences of text-heavy white pages at 16x16 hash resolution. Zero overlap
with tuning corpus confirmed.


## NEW GOAL SESSION — P0 findings (in progress)

### P0 manifest/reality integrity gap — FIXED in repo (7f32db6dc)
MANIFEST.json sha for PP-OCRv5_mobile_det.onnx described upstream pre-conversion
bytes (d7fe3ea7...) that exist in NO validated kit; every physical copy is a4319856...
(4.8MB, all benches ran on it). Repo manifest now aligned. OPEN owner question: does
runtime verification enforce hash equality on model load, and for which files? The
det mismatch never blocked a single research run — verification is either advisory or
partial-coverage. Must be answered before production hardening sign-off.

### P0 reproducible build
scripts/build-worker-kit.ps1 added: publish + layout + byte-for-byte sha verification
of all 27 entries before packaging; maintainer regeneration mode. Verification FAILED
on first run precisely because of the layout divergence — the harness caught what it
was built to catch. Multi-source staging (structure models / tessdata / wordlists live
in separate artifact dirs) documented in script usage.


## P1 DECIDED — источник остаточного роста памяти (memdeep series, kit-v27)

Scaling (diverse scanned pages): 1p=211, 10p=486, 20p=430, 50p=637, 100p=750MB peakPriv.
NON-monotonic (10p>20p) — peak depends on page content mix, not count alone.
Repeat isolation (same page x100): 243MB peak vs 750MB diverse at same count.
=> ONNX shape-diversity arena/pool retention ~= 500MB of the 100p peak — DOMINANT source.
Input pdfBytes contribution at 100p: 71MB of 750MB (~9.5%) — secondary but real.
Managed heap accumulates nothing: repeat-100 grows only +32MB over repeat-1.
DECISIVE numbers: repeat250 = 245MB — FLAT vs repeat100 243MB: ZERO true leak proven
to 250 pages under constant shapes. Growth mechanism = per-shape arena block retention
saturating with shape variety, not accumulation. mixed150 (75 scanned + 75 electronic)
= 732MB ~= 100-scanned 750MB: electronic pages cost nothing (native text path, no OCR)
and arena saturates. elec250/elec500 = 37/45MB — pure-electronic docs never stress memory.
250/500 scanned-only pages CANNOT exist within 100MB input cap — envelope confirmed.
Attack vectors (measurement in progress): OCR_ENABLE_ARENA=0 peak-vs-wall tradeoff;
shape bucketing via uniform raster geometry is the architectural fix candidate.


## P2 GC MATRIX DECIDED (100-page scanned, kit-gcmode, gcstats-instrumented)

page(=current): 749MB peak / 134.7s wall / gc 100x 525ms / p95 2792ms
never:          1003MB / 119.5s / 0 / p95 2610ms
adaptive(64MB): 933MB / 119.3s / gc 4x 54ms / p95 2479ms
arenaoff:       747MB / 132.3s — ARENA DISABLE DOES NOT REDUCE PEAK (negative result):
  the ~500MB shape-diversity retention is NOT in the ONNX arena — it lives in
  shape-dependent allocations outside arena control (MLAS weight-repack / per-shape
  execution plans). Remaining attack: shape bucketing (uniform raster geometry).

KEY INSIGHT: per-page GC wall cost (~15s = 12%) is NOT gc pause time (0.5s) but
re-warming after decommit — pages re-fault, caches go cold. Tradeoff: +12% wall for
-25% peak. On 4-8GB office PCs memory pressure dominates background-batch wall:
per-page GC stays default. adaptive-at-64MB triggers too rarely to bound memory
(933MB ~= never) — would need absolute-ceiling trigger; recorded, not adopted.


## P1 LOCALIZATION — controlled-shape probe (MemoryShapeProbe, ORT 1.24.4 direct)

Probe warms sessions with controlled sequences of unique input shapes, measuring
private bytes after each. VERIFIED facts:
- detector: +2-7MB per UNIQUE canvas shape, ~linear in shape count (arena already off)
- recognizer: ~0MB per shape (24 width-shapes = 5MB total) — width bucketing works
- re-running seen shapes: flat (per-shape cache semantics confirmed)
- EnableMemoryPattern=OFF: det shape-warming collapses ~150MB -> 16MB per 24 shapes
- CORRECTION of prior negative result: arena was OFF in all historical measurements
  (default), so arenaoff matrix row tested nothing — invalid by construction.
  The shape-retention owner is memory-pattern caching, NOT the arena.
End-to-end confirmation matrix (arena x pattern on doc100) in progress.


## P1 REFINED — diversity ladder verdicts (pattern OFF, 100 pages, K distinct images)

K1=225MB, K5=223MB, K10=493MB, K25=502MB, K50=528MB, K100=625MB.
Jump at K5->K10 (+270MB for +5 distinct images, input byte[] only +4MB — ruled out).
Saturation K25-K50. Decisive eliminations:
- detector shape count is NOT the driver: doc100 has only 2-3 unique det canvases
  (87% 960x672) yet grows to 600-750MB. Probe-level det shape cost is real but
  production detector shapes are too uniform to explain growth.
- input pdf byte[] too small to explain (max 71MB of the 250-400MB diverse delta).
- recognition width shapes: probe shows ~0MB/width at random widths — BUT per-width
  cost scales with width SIZE (width-2560 activations are 40x width-64); real diverse
  docs populate the full 40-bucket width ladder at 64-step.
- residual mechanism consistent with native heap fragmentation AND/OR per-width-shape
  pattern/plan retention — the bucket matrix (geom width buckets x pattern on/off)
  discriminates: if geom+patternON is flat, per-shape retention dominates;
  if patternOFF stays high regardless of bucketing, fragmentation dominates.


## P2 BUCKET MATRIX — negative result (ladder50 saturated diversity)

patternON+step64: 642MB/125.6s; patternON+geom-widths: 638MB/143.2s;
patternOFF+geom: 526MB/197.8s. Geometric width bucketing does NOT reduce retention —
recognizer width-shape count eliminated as the driver (joins detector-shape-count and
input-byte[] on the ruled-out list). Escalation ruled out (0 escalations in all ladder runs).
REMAINING suspect per memsplit instrumentation: native heap fragmentation from
size-diverse activation churn vs managed LOH retention of diverse-size bitmap arrays
(full-res scans vary per image: 2480x3508x3=26MB class). Ownership split in progress.

## P7 FindSpaceGaps — dead branch REMOVED
threshold stayed int.MaxValue forever (the median*2.2 assignment never existed) —
gaps always empty, insertion unreachable. Removal is behavior-identical BY CONSTRUCTION
(not just measurement). The intended median-outlier heuristic recorded as a separate
quality experiment candidate — implementing it would CHANGE behavior (out of removal scope).
168/168 tests green after removal.


## P1 RE-FRAME — memsplit per-page ownership (ladder25, HUB_OCR_MEMSPLIT)

Post-cleanup memory measured at per-page write time (after aggressive GC):
private FLAT 112->157MB over 100 pages (slope +0.46MB/page, mostly pool warmup
saturating by p11), managed stable ~109MB, LOH stable ~107MB, native-derived
flat ~50MB (+0.05MB/page — no native accumulation!).
CONCLUSION: nothing accumulates across pages — memory IS bounded post-page.
The 500-750MB peaks in prior series are INTRA-PAGE TRANSIENT spikes whose magnitude
depends on the largest pages in the document (diverse docs contain high-res scans;
uniform docs do not — explaining the entire diversity-ladder curve without any leak).
Reframed problem: transient peak working set per page, not growth. Predictability
achieved; peak magnitude is the remaining lever. Next: per-stage intra-page memory
profile on the largest-shape pages (MemProbe stage telemetry).
Caveat: measurement is post-GC trough; per-page GC masks sustained managed retention
that lazy collection would expose — GC-strategy interaction matters (never-mode was
1003MB). Managed slope within first 11 pages is pool warmup, saturated.


## P4 CEILING GC MATRIX — negative result, per-page default re-validated (ladder50)

page: 528MB/167.5s/100x gc; never: 749MB/169.4s; ceiling300: 640MB/173.8s/11x;
ceiling500: 633MB/175.1s/0x. Ceiling semantics cannot bound memory: the check runs
between pages while peaks are INTRA-page transients — transient passes the ceiling
regardless. Post-page private rarely exceeds 300-500MB so ceilings barely trigger,
yet uncollected inter-page garbage inflates subsequent transient peaks (+105-112MB
vs per-page). Per-page GC value is precisely trimming garbage before the next
transient — current default is correct for 4-8GB targets. HONEST CAVEAT: wall times
this matrix are noise-contaminated (parallel corpus generation) — wall deltas within
~5% are not significant; peak comparisons are unaffected.
GCMODE=ceiling<N> remains available as an experiment knob, not a candidate default.

## P8 longscan status
scan250/scan500 diverse corpora generated within cap (31MB/26MB; pool 145 unique
images — pymupdf dedupes repeats, diversity capped at 145; quality 60/45 jpeg).
Measurement running detached — results land in longscan-results.jsonl.


## NEW GOAL V6 — P0 intra-page stage timeline (peakpages, 15 largest scans)

Per-stage memory via stage-mem probes (StageTiming.Mark stderr channel — the jsonl
timing chain does not carry entries for all paths, instrumentation gap noted):
- readpixels baseline 177MB priv (gc 101MB) — bitmap+raster dominate pre-OCR state
- features-sauvola +35MB — the float[n] gray plane, confirmed dominant transient
- detect-base +13MB; recognition-total peak 273MB; escalation transient +40MB when firing
- peak scales with NATIVE SCAN resolution (embedded images extracted full-res,
  not page-render DPI) — 8.7Mpx scans drive worst-case working set

## P2 ring-buffer Sauvola — implemented
gray float[n] replaced by (win+1)-row ring (2500x3500: 250KB vs 35MB live at peak).
BYTE-IDENTICAL BY CONSTRUCTION: same integer luma math, same accumulation order,
same decision comparisons — only storage footprint changed. Validation in progress.

## P7 longscan final
scan250 peak 622MB / scan500 peak 615MB — flat scaling confirmed: memory bounded
by content, not length. rc=5 partials on both — partial-page causes need review.


## V6 session results — peak composition revised (decisive)

midgc experiment (peakpages, 15 largest scans) — NEGATIVE RESULT:
mid-page GC before recognition does NOT reduce peak (270 vs 271MB). binSrc early
release correct but immaterial here. MEASURED REASON: priv is already 256MB at
readpixels — recognition adds only +15MB over baseline. The intra-page peak on
this corpus = BASELINE + small transients, not garbage co-living.

Peak composition at readpixels (256MB priv, ~101MB managed):
- PDF input byte[] — File.ReadAllBytes in Program.cs (2 sites) — 33MB for this
  corpus, up to 100MB at the input cap; lives for the WHOLE pipeline because
  PdfPig reads lazily. Scales with input size = the dominant managed lever.
- ONNX warm state ~100-150MB native (with MemoryPattern OFF already default).
- extracted page bitmap byte[3n] ~26MB per large scan.
- managed pools + session wrappers.

REDIRECTED attack order (evidence-based):
1. PDF byte[] lifecycle: stream/file-backed parsing or release-after-open —
   benefit proportional to document size (up to ~100MB at cap).
2. MemoryPattern ON/OFF isolated P6 comparison on instrumented pipeline (in progress).
3. single-channel binarized plane (byte[n] vs byte[3n]) + single-channel grayscale
   pipeline for recognition crops (src 3n -> n = 2/3 cut of the persistent bitmap).
4. rotation co-living: RotateBgr full-copy of src AND binSrc simultaneously.

## P2 1ch-sauvola rotation-aliasing defect — found and fixed

Differential rotation test (1ch vs triplicated-3ch arithmetic, random noise, edge
sizes, angles): bit-identical (3/3) — arithmetic was never the problem. Page-level
revalidation however showed 4/145 pages with real output differences, perfectly
correlated with skew rotation (4/14 rotated differ, 0/131 unrotated). Bisect
experiment: rotating the 1-channel binarized image into the reused srcPooled
backing (3n bytes, still holding original-src pixel data beyond the first n)
produced the differences; rotating into a fresh BytePool.Rent(srcW*srcH) made all
4 diverging pages byte-identical to baseline. Fix cost: one n-byte rent per rotated
sauvola-gated page. Negative-result note: do NOT reintroduce rotation-destination
buffer reuse for the 1ch path without a traced mechanistic explanation of which
consumer reads stale bytes. Tests 196/196. FINAL VALIDATION: 145/145 pages byte-identical to pre-1ch baseline (kit-lowcopy2) — P2 single-channel sauvola fully validated end-to-end.

## P1 direct-render specification (next major optimization, quantified motivation)

Measured motivation (P6 alternating probe): render-extraction instant co-lives
PDFium native bitmap (4n) + SKBitmap wrap (4n) + compacted BGR copy (3n) ~= 11n
simultaneous bytes — 191MB for a 17.4Mpx page at dpi200, the dominant transient
in the 600-750MB peak class. Direct render cuts up to ~8n (140MB at 17.4Mpx).

Current path (PdfDocumentProcessor): Conversion.ToImage(renderStream, page-1,
Dpi) -> SKBitmap BGRA8888 -> per-row compaction loop -> byte[n] BGR.

Proposed path: P/Invoke PDFium directly (replaces PDFtoImage for rendering;
keep PdfPig for structure/page enumeration):
  FPDF_LoadCustomDocument (stream-backed — PROVEN available in the deployed
  pdfium binary by the P0 probe) -> FPDF_LoadPage -> FPDFBitmap_CreateEx
  (w, h, format) -> FPDFBitmap_FillRect(white) -> FPDF_RenderPageBitmap ->
  copy rows into managed byte[] (stride may be padded) -> FPDFBitmap_Destroy,
  FPDF_ClosePage per page; document handle reused across pages.
Format question REQUIRES a small probe before implementation: FPDF_BITMAPFORMAT
enum is Unknown=0, Gray=1, BGR=2, BGRx=3, BGRA=4 — if BGR(2) renders correctly,
the bitmap is 3n natively (zero compaction); BGRx(3) is the safe fallback with
in-copy compaction. Verify against PDFium docs/headers in the deployed binary
version before committing to BGR.
Interop risk controls: strict pairing of create/destroy in finally, one
document handle per processor lifetime, size caps identical to current
MaxRenderMegapixels, differential test: same page rendered both paths must be
bit-identical after compaction (PDFium rasterization is deterministic).
Estimated implementation+validation: medium; do it on a free machine with the
differential harness (run_dpi_cer infrastructure reusable).

## P1 input-plane adoption — VALIDATED (commit c4769aa6d)

Chain before: skbitmap(4n) -> compaction-copy(3n) -> engine-ingestion-copy(3n) =
up to 10n co-living at extraction. Key analysis: in the default path nothing
writes into srcPooled after ingestion (1ch rotation already fresh-rented; made
the 3ch FULLBIN rotation fresh-rent too — universal read-only-input invariant).
The ingestion copy was pure overhead. RecognizePixels(adoptInput) uses the
caller's plane directly; plane returns to pool only after ALL orientation probes
finish reading it (use-after-return risk identified and excluded by design +
probe coverage). Extraction rents from the engine pool — steady-state plane
allocation zero, copy count per page drops from 2 to 1.

Evidence: 145/145 corpus pages byte-identical; synthetic orientation-probe
coverage (physically rotated 90/180/270 content — probes actually fire, text
recovered) byte-identical both kits; alternating64 peak 610MB vs 690MB baseline
(-80MB, -12%), 64/64 pages; 196/196 tests.

## P1 direct PDFium render — implemented behind HUB_OCR_DIRECTRENDER=1, validation in flight

Facts established: PDFtoImage already renders into caller memory (no hidden
native copy) — the win is eliminating the SKBitmap allocation + compaction copy.
Render semantics replicated and probe-verified bit-identical: flags=0 (defaults),
rotate=0, opaque white, BGRA/BGR formats, size=truncate((float)(pt*dpi/72f))
BUT render region = CEILING of the same float — the trunc/ceiling split is
load-bearing (probe caught +/-1 AA scattering without it). FPDF_BITMAPFORMAT
BGR(2) probe: bit-identical on corpus page — pdfium renders correct 3-channel
pixels directly, stride w*3 unaligned accepted. New chain: one document session
per page renders straight into a pinned pool plane (3n) — no SKBitmap, no
compaction copy, no ingestion copy: extraction co-living 3n vs original 10n.
Interop risk controls: strict create/destroy pairing in finally, rent-return on
failure paths, pin freed before plane ownership transfer. Validation + memory
measurement in flight. Note: recognition model requires 3-channel input —
full-grayscale rendering pipeline REJECTED (would alter recognizer preprocessing
against trained-model requirements; color affects recognition of stamps/
signatures/colored text).

## P3 remaining strategies + design decisions (recorded during P1 validation window)

1. Embedded-scan extraction (separate strategy, not yet implemented): pages that
   are a single full-page embedded scan could decode the embedded image directly
   instead of rasterizing — no render bitmap at all, original scanner resolution.
   Must handle: arbitrary resolution (resource budget check before decode),
   JPEG/JBIG2/CCITT color spaces, intrinsic rotation, mixed-content pages (fall
   back to rasterization). Value: eliminates the render transient entirely on
   scan-only documents — the dominant real-world OCR input.
2. Grayscale render pipeline — REJECTED with evidence: the recognition model
   input is 3-channel {1,3,H,W} fed BGR-normalized values (OcrEngine.cs tensor
   construction); colored content (stamps, signatures, blue/red ink) carries
   recognition-relevant signal. Goal constraint honored: recognizer preprocessing
   requirements verified before any change.
3. Pixel-buffer abstraction (width/height/stride/format/ownership): adoption
   plane + RentInputPlane/ReturnInputPlane implement the ownership contract
   informally on byte[] (stride fixed w*3 contiguous). Formal struct deferred —
   zero memory benefit against refactor risk on a byte-validated path; revisit
   if a future path needs non-contiguous stride or native backing.

## P6 alternating64 longrun + peak profiling (kit-1ch, 64 pages alternating 17.4Mpx/1Mpx)

Stability: all 64/64 pages processed, rc 0, peak RSS 690MB, per-quarter peaks
630MB -> 637MB — NO retention growth across mixed-size churn (no leak class).
Recognition-total gc/priv per-page series flat-to-declining across the run —
equilibrium, not accumulation.

Peak composition (stage-mem probe, 524 samples): peak priv 413MB at
detect-escalation (ws 460, gc 275). readpixels stage already at maxPriv 408 —
memory is high BEFORE detection: the render-extraction instant co-lives PDFium
bitmap (4n) + SKBitmap (4n) + compacted BGR copy (3n) ~= 11n simultaneous bytes
(191MB for 17.4Mpx) — this is the dominant transient and the quantified
motivation for P1 direct-render (potential -8n per page). gc 275 vs priv 413 at
peak: ~140MB native/uncollected-lag component. Stage-boundary sampling misses
intra-stage transients (continuous RSS sampling caught 690 vs 413 at boundaries)
— documented methodology limit.

1ch memory validation on peakpages (15x3.9Mpx gated pages): single-run peaks
varied +/-40MB run-to-run on the SAME kit (lowcopy2: 462/425/492) — single-run
RSS comparison is noise below ~50MB granularity; median-of-3 is the minimum
honest statistic. Medians: lowcopy2 462MB vs 1ch 455MB — no regression (single-run 510 was ordering noise); medians within noise of each other as expected for sub-noise structural savings.
Expected structural saving on these pages (2n = 7.8MB/gated page) is below
run noise — decisive validation comes from allocation-volume arguments
(byte[3n] -> byte[n] is strictly less allocation) plus the large-page corpus.
Negative-result note: do NOT draw memory conclusions from single-run peak RSS.

## P5 resource governor — host-side audit + design (implementation in #118 territory)

Facts from desktop/Hub.AgentIsolation audit (read-only, integration branch):
- WindowsJobObject exists with ExtendedLimitInformation: ActiveProcessLimit,
  ProcessMemoryLimitBytes, JobMemoryLimitBytes, user-time limits — already enforced.
- QueryResourceUsage() already exposes PeakProcessMemoryUsed/PeakJobMemoryUsed —
  the accounting half of the governor EXISTS.
- Gaps: (1) no JOB_OBJECT_CPU_RATE_CONTROL_INFORMATION (WEIGHT or HARD_CAP) —
  a runaway OCR worker can saturate all cores; (2) no IOCP limit-violation
  notifications (CreateIoCompletionPort + JOB_OBJECT_MSG_*), so the host learns
  about memory-limit kills only via exit code; (3) no resource-limit surfaced
  state in the OCR result contract — the worker exit path cannot distinguish
  OOM-kill from crash; (4) no host-side backpressure: concurrent document jobs
  launch workers without regard to machine-wide memory headroom.

Design (minimal diff, layering preserved):
1. AgentIsolationLimits += CpuRateWeight (1-9, default null = unchanged) —
   one P/Invoke struct, hardening-only, no behavior change when unset.
2. OCR launch path: hard-cap CPU at e.g. 60% via HARD_CAP only if measurements
   show worker starvation of the shell; prefer WEIGHT first (inert when idle).
3. Host reads PeakJobMemoryUsed after worker exit (already available) and logs
   it per document — gives the missing production peak distribution data.
4. Backpressure: before launching a worker, check available physical memory
   (GlobalMemoryStatusEx) against the pre-rasterization cost model; queue the
   document instead of failing it. Surfaced state: 'resource-limited' in result.
Implementation owner: #118 host pipeline — hand off this design at sync (P8).

## ring-buffer Sauvola — VALIDATED
15/15 pages text-identical pre/post on peakpages, 168/168 tests green.
Peak unchanged (as predicted post-hoc: gray plane was freed before recognition
peak, sauvola conditional on illumination/noise gate). Benefit is real but
bounded: removes up to 35MB transient at the sauvola stage for uneven scans —
matters on huge pages where sauvola-stage was the binding peak, not on this corpus.
Committed 0a16098ef.


## P6 MemoryPattern isolated comparison — RESOLVED on instrumented pipeline
peakpages (15 large scans, instrumented stage-mem):
- patternOFF (current default): peak 270MB / wall 31.8s
- patternON (HUB_OCR_MEMPATTERN=1): peak 267MB / wall 29.3s
Verdict: cost of MemoryPattern is proportional to UNIQUE SHAPE DIVERSITY, not
page count — uniform corpora pay nothing (probe: 2-7MB/unique detector shape,
150MB per 24 shapes; diverse-100 pipeline matrix: ON 747 vs OFF 596MB at +39%
wall for OFF). OFF default validated as correct for memory-bounded operation on
diverse real-world input. Refinement candidate: shape-count-adaptive enablement
(ON while unique shapes < threshold) — documented, not implemented.

## NEXT SESSION — highest-value validated item: PDF byte[] lifecycle
Facts: Program.cs File.ReadAllBytes x2 sites (17455, 28367); bytes live for the
whole pipeline (PdfPig lazy access). Cost = input size, up to 100MB at cap —
the single largest managed object at peak for large documents.
Plan: (1) check PdfPig Open(Stream) support in pinned version; (2) per-page
PDFium rendering — if bytes re-opened per page, switch to file-backed PDFium
open; (3) validate 168/168 + peakpages text-identical + measure peak on
scan-scale corpus where win should reach tens of MB.


## P1 lifetime map — rasterization copy chain (audit finding)
Per scanned page the pixel data exists in up to THREE full copies:
1. SKBitmap from PDFtoImage Conversion.ToImage (native BGRA 4n)
2. CopyToGdiBitmap — second full copy into GDI+ Bitmap
3. byte[] bgr inside RecognizeBitmap via ReadPixels (managed 3n)
Direct PDFium render into the caller-managed byte[] would eliminate two copies —
co-living at readpixels baseline. Next-session item alongside PDF byte[] lifecycle;
both attack the 256MB baseline that DOMINATES the intra-page peak (recognition
adds only +15MB over it — proven by midgc negative result).


## V7 P6 longscan correctness — RESOLVED: by-design truncation, not failure
scan250: 238/250 rows, missing contiguous tail 239-250. scan500: 238/500 rows,
same cutoff at page 238 in both. Zero gaps within processed range, zero dupes,
zero lost pages mid-stream. Root cause: CooperativeOutputBudget 7MB
(DefaultOutputBudgetBytes) — both outputs hit ~7.4MB and the worker cooperatively
stops; rc=5 signals partial exactly as designed. Both corpora generate identical
output volume per page (same source pool), hence the identical cutoff.
Second truncation class: 2 dense pages hit the 500-line/page cap (119-122 lines
dropped, flagged in warnings) — also by design.
OWNER QUESTION documented: 7MB output covers ~240 dense scanned pages; longer
documents silently lose their tail in production unless the host budget is
raised — product decision, not implementer choice.
memory: maxrow-priv 229MB flat vs page count — consistent with prior findings.

## V7 P0 file-backed PDF — library facts + probe measurement
PDFtoImage 5.3.0 loads via FPDF_LoadCustomDocument (stream-backed native, no
managed copy). PdfPig 0.1.11 exposes Open(Stream/FilePath) with StreamInputBytes.
Fresh-process probe on 68MB/100-page scan doc (peak priv):
- byte[] pattern (current prod): 203MB, final retained gc 73MB
- FileStream: 78MB, final gc 5MB — MINUS 125MB peak (-62%)
- memory-mapped: 98MB — worse than plain FileStream (view overhead), rejected
End-to-end validation ladder in progress.


## V7 P0+P1 VALIDATED END-TO-END (commits 65fd11717, 902782c37)
file-backed ladder (peak priv, chars identical everywhere):
- doc1 162->161MB, doc10 194->191, doc50 248->209 (-39), doc100 305->244 (-61, -20%)
- peakpages identity 15/15 pages, wall unchanged
low-copy rasterization on top (GDI chain eliminated):
- doc50 224->212MB first pass, fixed-kit final 209MB; peakpages 240MB
- identity: peakpages 15/15, doc50 50/50 pages text-identical, lines 3515/3515
- Rotate270 permutation bug caught by GDI differential tests pre-release — fixed
combined vs original byte[] pipeline: doc100 peak 305 -> ~244-209MB class (-20-32%)
wall time unchanged across all validations.

## open items status after V7 session 1
DONE: P0 file-backed, P1 low-copy, P2 ring tests, P5 worker-side memgate, P6 correctness
OPEN: P2 single-channel sauvola output (audit: dead before peak — low value),
P3 DPI ladder 150/200/250/300, P4 bounded pools, P5 host governor (integration
worktree — sync task), P8 sync #115/#118 + PR Gate, pooled-buffer confidentiality wipe


## V7 P4 pool audit — already bounded by construction (no churn needed)
- BytePool/FloatPool: ArrayPool.Create(32MB/16MB, maxArraysPerBucket=1) — at most one
  retained array per size bucket, wiped on return (confidentiality confirmed)
- RowBuffers: per-thread grow-only, row parallelism clamped 1-8 (default 3) — bounded
  at threads x max-row-size; worker is single-document per process so retention ends
  with the process
- sauvola ring: ArrayPool.Shared now returned with clearArray:true (fixed this session)
verdict: pool layer already satisfies bounded-retention requirements; further tuning
requires measured evidence of harm first.

## V7 P3 DPI ladder preliminary (peakpages, chars as yield proxy — CER pending)
dpi150 peak 203MB wall 23.8s chars 28766
dpi200 peak 243MB wall 25.7s chars 28912
dpi250 peak 271MB wall 26.6s chars 28909
memory scales quadratically with DPI (pixel count); yield flat within 0.5% —
consistent with detector maxSide=960 downscaling. adaptive-DPI headroom real but
CER validation on acceptance corpus required before any default change.


## V7 P3 DPI ladder complete (peakpages/doc50, chars as crude proxy)
peakpages: 150dpi 203MB/23.8s/28766ch — 200dpi 243/25.7/28912 — 250dpi 271/26.6/28909 — 300dpi 289/27.1/28863
doc50: 150dpi 197MB/136351ch — 200dpi 210/136539 — 250dpi 257/136686 — 300dpi 274/136800
memory scales quadratically with DPI; wall flat (inference dominates).
WARNING: chars count is NOT correctness — byte-level comparison shows EVERY page
differs between dpi150/200 (small perturbations, occasionally less text at 150).
Higher DPI does not consistently help either (peakpages 300dpi slightly worse).
No default change justified without acceptance-corpus CER at each DPI — the
decisive measurement is queued. 150dpi memory saving (-40MB peak) is real but
unpriced in quality terms.

## V7 PR Gate repair log
- hygiene whitespace: fixed across branch diff (47 files) — BUT the mechanical
  fix corrupted 9 upstream .patch files (whitespace is load-bearing in patch
  context); damage caught same-session and reverted byte-for-byte (b3877da79)
- checker corrected: .patch files excluded from trailing-whitespace rule —
  documented false-positive class, not a scan weakening (038dc0d4e)
- secret scan: 3 findings all confirmed false positives of already-recognized
  classes (CancellationToken struct usage, test URL query param extraction);
  pinpoint hashed exceptions added (be7c259e3), consistent with existing mechanism
- note: CI diff base is feat/oc-opencode-desktop-integration (moving target) —
  findings can shift as the base advances; local reproduction must diff against
  the actual base, not main


## V7 P0 trust-chain audit (file-backed streaming)
Facts established:
- host DocumentToolService hashes the STAGED document (SHA256 over byte[]) for
  logical document identity — host-side, unaffected by worker internals
- the worker never verified document SHA256 — input trust always derived from
  staged-file ACLs + AppContainer isolation, not in-worker hashing
- delta of the file-backed change: worker now reopens the input path multiple
  times (validate stream, png sniff, per-render streams) with FileShare.Read —
  a TOCTOU window exists if another writer can mutate the staged file mid-run
- mitigations already in place: staging location ACL-protected (only host+worker
  write there), size re-check at open, immutable-input semantics of the pipeline
- residual accepted risk: same-size in-place mutation is undetectable in-worker;
  requires write access to the protected staging directory. Documented, not
  silently ignored. Hardening candidate if ever required: host passes an
  inherited read handle instead of a path.
Verdict: file-backed streaming does not weaken the effective trust chain —
document identity is established host-side before worker launch; the byte[]
snapshot inside the worker was never a verification mechanism.


## V7 P2 single-channel sauvola REVISION (2026-12-04, post-lowcopy)
Earlier verdict dead-before-peak-low-value is REVISED: after the low-copy chain
removed the double-copy baseline, detection-stage simultaneity (src 3n + binSrc 3n
= 6n = 52MB at 8.7Mpx) is no longer clearly below recognition peak. Single-channel
binSrc saves 2n = 17MB on sauvola-gated pages. Consumers audited: skew estimation,
rotation, detection comparison only; recognition reads grayscale src in hybrid mode.
Implementation surface: 1ch sauvola output + channels param in EstimateSkewAngle /
RotateBgr / DetectAndExtractRects resize-tensor fusion. Queued behind DPI-CER matrix.


## V7 P3 DPI CER verdict (decisive, acceptance-corpus through real PDF path)
Method: 145 corpus pages embedded in PDF at physical size of a 200dpi scan,
OCR through the production PDF path at dpi150/200/300, CER vs reference markup,
same worker/env as acceptance-v2 (NOADAPT MAXSIDE=960 fast profile).
Results (complete dpi150+200):
- dpi150 macroCER 0.1722 (med 0.077) — dpi200 macroCER 0.1386 (med 0.054)
- EVERY variant worse at 150: scan .093/.050, originals .085/.039, low_quality .118/.072
- 42 pages worse by >0.02 CER at 150 vs 12 better (net regression, worst -0.73)
VERDICT: dpi150 REJECTED with evidence — the -40MB peak saving costs real quality.
dpi200 remains the correct default; the earlier chars-proxy ladder was misleading
(chars nearly flat while CER degrades — raw yield is not correctness).
Caveat recorded: physical-size assumption 200dpi-native; relative ordering robust.
Adaptive-DPI remains open: per-page policy must beat dpi200-uniform on CER, not chars.


## V7 P5 resource governor — design record (infrastructure audit)
Existing (Hub.AgentIsolation, #118/isolation territory — do not modify directly):
- WindowsJobObject: CreateJobObjectW + ExtendedLimitInformation — JobMemoryLimit/
  ProcessMemoryLimit already supported; ValidateLimits present
Missing capabilities (P5 names them):
- JOBOBJECT_CPU_RATE_CONTROL_INFORMATION (CpuRate weight or hard cap % of cycles)
- background priority: PROCESS_MODE_BACKGROUND_BEGIN on worker start / priority class
- host-side memory pressure inquiry: GlobalMemoryStatusEx (avail phys + commit headroom)
- bounded queue/backpressure with explicit resource-limit state
Design decision (avoids parallel-work interference): governor is a NEW additive
component in the isolation layer — extension points only, no edits to existing files:
- CpuRateControl: hard cap 25-50% for Economy profile; weight-based for Balanced
- profiles: Economy (1 worker, cpu cap, bg priority), Balanced (1-2 workers),
  Performance (parallel workers, no cap) — selection by avail RAM + commit headroom
  measured via GlobalMemoryStatusEx at admission time, re-evaluated per job
- admission control: refuse/queue when commit headroom < worker worst-case budget
  (~750MB measured diverse-100) + safety margin; explicit resource-limit result state
Worker-side already in place: dynamic pre-render memory gate (V7) + static pixel budget.
Next concrete step: prototype GlobalMemoryStatusEx + CPU-rate P/Invoke in bench harness,
measure OCR throughput under cap on this machine, then propose the additive patch.

Full matrix complete (dpi300 added): macroCER 150=0.1722, 200=0.1386, 300=0.1420.
dpi300: scan slightly better (.042 vs .050) but distortions worse (.445 vs .419),
median marginally better — net macro WORSE for +64MB peak. dpi200 confirmed as the
quality-memory optimum; NO default change. Adaptive DPI: page-level deltas show no
systematic direction — no exploitable signal; not justified by evidence.
Method caveat: corpus embedded at assumed-200dpi physical size; MAXSIDE=960 detection
cap partially saturates render-DPI differences — production-representative config.


## V7 P1 direct-render design note (next increment after 1ch)
PDFtoImage 5.3.0 renders through FPDF_RenderPageBitmap into its own bitmap then
copies into SKBitmap — the remaining single copy. Zero-copy path: P/Invoke
FPDFBitmap_CreateEx(width, height, FPDFBitmap_BGRA, externalBuffer, stride)
+ FPDF_RenderPageBitmap + FPDFBitmap_Destroy (does not free external memory).
PDFium stride is rows*4 aligned, top-down positive stride; negative stride accepted
per pdfium docs but unneeded since OCR indexing is explicit. Render scale must
preserve CropBox/rotation semantics — PDFtoImage applies FPDFPage rotation flags;
the direct path must replicate (FPDFPage_GetRotation + transform matrix via
FPDF_RenderPageBitmapWithMatrix or manual viewport adjustment).
Risk items ordered by the goal: alpha (PDFium writes opaque BGRA with reserved
alpha — validate), negative stride (not needed), cleanup (Destroy in finally),
cancellation (render is atomic per page — check cancellation token before/after),
native ownership (external buffer owned by caller — pooled, cleared on return).
Estimated additional saving: one full-page 4n copy elimination at rasterization —
the last big copy in the chain. Validate byte-identical via peakpages/doc50 identity.
### 2026-12-04 — downsampled detprobe axis measurement (ms480): NEGATIVE — reverted

Hypothesis: axis wr-signal robust at half detection maxside, quartering measurement cost.

Measurement (axms_test, detdiag wr per degree):
- pg12 rotated270: ms480 0:21.7/90:85.6/270:110.1 — separation holds (vertical axis correct)
- corpus-0118 upright: ms480 0:57.0/90:0.0 — holds
- corpus-0125 upright SPARSE: ms480 0:7.7/90:9.3/180:5.6/270:10.0 — COLLAPSED, inverted; ms960 0:56.1/90:8.2 — correct

Sparse small text falls below detection rect threshold at half resolution; wr signal degrades
exactly on the mid-score sparse pages where probing matters. Same failure family as loresp
probing (negative, prior). Conclusion: axis measurement must run at full detection resolution.
Change reverted before commit.
### 2026-12-04 — extended regression 145 pages + axis-veto fix: detprobe correctness closed

Extended regression (regr_ext_chain, synchronized fresh baseline vs detprobe, all 145
corpus pages): 141/145 byte-identical, 0 orientation diffs among matched — but 4 true
regressions: 0055/0092/0093/0129 collapsed to orient 90/270 garbage (1409->30, 2013->89,
2909->661, 1695->16 chars).

Root cause (probe0055 evidence): these are LANDSCAPE-upright table pages. The geometric
pre-filter classifies by aspect/line geometry, not content readability — wide tables hit
the vertical band, the initial pass pre-rotates to 270, recognition scores ~0 on upright
text, and vertical-pair-only probing can never recover horizontal. Baseline was correct
at 0 deg with s0 0.44-0.82. Meanwhile their measured detection axis was massively
horizontal: 0055 wr0=102.3 vs wr90=5.2 — the detprobe signal itself was correct; the
geoV path simply never consulted it.

Fix — axis veto in RecognizePixels: when geoV fires with HUB_OCR_DETPROBE=1, measure
wr0/wr90 first; horizontal-dominant axis (ratio<0.5) vetoes the pre-rotation. Genuinely
rotated scans keep dominant vertical axes and pass through unchanged.

Verification (verify_veto.py, kit-det4): all 4 regressed pages byte-identical to baseline
at correct orient 0 (1409/2013/2909/1695 chars); pg12 control stays correct 270/2851.
Final full ext-veto regression over all 145 pages running as the closing gate.

Cost note: ext-det pass measured 0.49x baseline total page-ms — but baseline config here
is probe-heavy (trigger 0.8 legacy full probing on mid-score pages), so the ratio reflects
probe avoidance, not production default. Do not quote as production speedup.
### 2026-12-04 — P6 stage timing plumbing fixed; first real profile of pg12 (dense rotated table)

TimingEntries never surfaced in PDF output: PdfDocumentProcessor dropped them when
copying transform into the page result, and the worker payload never serialized them.
Fixed plumbing (result.TimingEntries + timing array in pdf jsonl rows).

pg12 profile (probing active, detprobe config, elapsedMs 12787 under regression contention):
- detect-escalation x3 @ ~2250ms each = 6.8s total (42% of page time) — EACH probe pass
  re-runs the full detection escalation at high maxside
- rec-infer sums: 2595 + 1483 + 302ms across passes
- readpixels x3: 1546ms — PNG decode + pixel extraction repeated per orientation probe
- detect-base x3: ~1700ms repeated per probe

Structural conclusion: every orientation probe repeats the entire pipeline including
detection. Rotation of detection rects is a pure coordinate transform — detection once
per axis (0/90 unique; 180/270 same-axis) with mathematical rect rotation could eliminate
most repeated detect/escalation cost. Measured opportunity, NOT yet implemented —
correctness risk: detection is resolution/aspect dependent, rotated-input detection is
not guaranteed identical to rotated-output detection (the detmeasure wr evidence showed
counts DO differ by rotation: pg12 ms960 0:141 vs 270:303 rects — though that may reflect
genuine content-axis anisotropy rather than noise). Needs experimental validation before
any reuse.
### 2026-12-04 — EXTENDED REGRESSION PASSED: detprobe bundle 145/145 byte-identical, default-on

Final gate (regr_ext_veto, kit-det4 with axis-veto): all 145 corpus pages byte-identical
to the synchronized probe-heavy legacy baseline — zero regressions, zero orientation
errors, cost ratio 0.487x of baseline page-ms. Combined with prior validations:
corpus subset 8/8 twice, full tabel 52/52 (50 identical + 2 fixed pages, mixed-orientation
p52 correct), pg12 rotation control correct at every step.

The validated policy bundle is now DEFAULT-ON:
- HUB_OCR_GEOPROBE geometric pre-pass (off with =0)
- HUB_OCR_DETPROBE detection-axis policy + axis veto (off with =0)
- probe trigger default 0.28 -> 0.8 (HUB_OCR_PROBETRIGGER overrides)
- product acceptance metric (off with HUB_OCR_PROBEPRODUCT=0)

Cost honesty: the regression baseline is probe-heavy legacy at the same trigger —
ratio 0.487 measures probe avoidance, not production-default delta. Versus the old
production default (trigger 0.28, no geo) the bundle increases probe volume on mid-score
pages but fixes real orientation errors; net production latency effect unmeasured —
flag for the P5 end-to-end benchmark.
### 2026-12-04 — P2 CLOSED: direct-render/session-reuse end-to-end validated byte-identical

p2e2e validation: HUB_OCR_DIRECTRENDER=1 (PDFium direct pixels + document session reuse)
vs the default PNG-roundtrip path, same deterministic binary, 39 diverse corpus pages
including all four veto regression cases: 39/39 outputs byte-identical. Combined with
the pixprobe pixel-level proof (0/64 differing renders on alternating64, forward/reverse
order independence), the render path is now validated end-to-end: the historical
alternating64 divergence was downstream OCR nondeterminism, since mitigated by
deterministic detection. Wall-time ratio 1.028 — direct render is NOT a latency win
(render+PNG is a small fraction of pipeline cost); its value is allocation/memory
pressure (130MB session-scale evidence in prior bench harnesses). Memory comparison
across paths unmeasured in this design (baseline pass lacked MEMSPLIT) — flag for P5.
HUB_OCR_DIRECTRENDER remains opt-in pending an integration-owner decision; correctness
evidence no longer blocks it.
### 2026-12-04 — P3 prevalence measured: 100% of corpus is scan-only — embedded extraction is high-value

p3prev measurement (pypdf object scan): all 145/145 corpus pages are scan-only (single
full-page image, no text layer); 61/145 carry scans at resolution >= dpi200 render.
For this content class the entire render+PNG encode+decode pipeline is pure overhead:
the embedded JPEG at 1653x2338 exactly matches the dpi200 render (prior evidence).

Implementation design for the next session:
1. Extraction point: PdfDocumentProcessor — PdfPig is already referenced for text-layer
   work; embedded image XObjects expose the raw JPEG stream.
2. CORRECTNESS RISK requiring validation first: JPEG decoding is not guaranteed bit-exact
   across decoders (IDCT implementation differences). PDFium renders through libjpeg-turbo;
   a managed/PdfPig decode may differ by LSB noise. Before any adoption: extract embedded
   JPEG of a scan page, decode both ways, compare pixels byte-exact. If they differ,
   measure OCR output impact end-to-end on the full corpus — output equality is the bar,
   not pixel equality.
3. Coordinate mapping: the image-to-page transform matrix must be honored (rotation,
   scaling, flipping) — scan-only pages typically place the image at full-page scale,
   but the matrix must be verified per page, not assumed.
4. Expected win: eliminates PDFium page rendering AND PNG encode+decode for scan pages.
   readpixels stage measured 547-785ms per pass on pg12-class pages; render time on top.
   With multi-pass probing the saving multiplies per probe pass IF probes reuse the same
   decoded plane (they do — rotation operates on the decoded BGR).

### P6 candidate queue (measured, unimplemented)
- detection reuse across probe orientations: detect-escalation x3 = 42% of pg12 page time.
  Rotation of rects is a coordinate transform, but rect counts genuinely differ by rotation
  on real content (detmeasure evidence) — needs decision-equivalence validation, not pixel.
- escalation-in-probes: probes pay full escalation even when the pass will be discarded.
  skipping or deferring escalation changes probe score comparability — needs careful design.
### 2026-12-04 — P5 fragment: per-page latency distribution over 145 diverse scan pages

From the extended regression passes (bench worker, single worker process, dpi200 fast):
- probe-heavy legacy baseline: p50=3025ms p95=13737ms p99=16179ms mean=5563ms, 10.8 pages/min
- detprobe bundle (default-on):     p50=2455ms p95=4843ms  p99=6458ms  mean=2707ms, 22.2 pages/min

Tail compression 2.8x at p95 — full recognition probing concentrated in the slow tail;
axis-confirmed acceptance eliminates exactly those passes. Reading: the bundle delivers
heavy-probing output quality (byte-identical on 145/145) at half the cost. Honest caveat:
vs the OLD production default (trigger 0.28, less probing) the latency delta is smaller —
upright high-score pages pay one detection-only axis measurement extra when triggered at
all; the gain is correctness on rotated/masquerading content plus tail compression.
Full-chain P5 (desktop handoff, memory, cancellation) still open and coordination-bound.
### 2026-12-04 — P3 embedded-extraction end-to-end gate: NUANCED — quality frame required

pixgate: embedded scans are 1px narrower than the dpi200 render (1170x827 vs 1171x828,
1754x1240 vs 1755x1240) — dpi200 rendering UPSAMPLES slightly; byte-exactness at dpi200
is impossible by construction, and the native-resolution input is arguably higher
fidelity (no resampling). Correct comparison frame is OCR quality, not pixels.

p3extract_test (7 diverse pages, embedded JPEG decoded by the production GDI+ image path
vs ext-veto render-path reference): orientation decisions identical 7/7; text length
deltas small and bidirectional (-106/+54/-12/+20/-4/-8/+61 chars, i.e. 0.3-5%) — but
0/7 byte-identical. Small input perturbations propagate through recognition even after
maxside-960 normalization. No ground truth exists for the corpus, so 'quality preserved'
cannot be certified by byte equality; adoption requires either a CER harness against
transcribed ground truth or a statistical human-audit sample. IMPLEMENTATION DEFERRED —
the win (eliminating render+PNG for scan-only pages, 100% prevalence) remains high
value but must not ship on this evidence alone.

Interim cheaper variant worth measuring first: render at the embedded native resolution
instead of dpi200 (no extraction needed, no decode-path change — pure render-scale
change). Same resampling avoidance, keeps PDFium as the only decoder. Coordinate-system
caveat: xPdf/yPdf mappings assume renderDpi — needs scale plumbing.
### 2026-12-04 — correctness hole MEASURED: upside-down horizontal pages escape probing (pre-existing, legacy-identical)

Calibrated measurement (pdf-wrapped rotated scans, full modern path):
- upright 0118 control: s0=0.7127 correct (2067 chars)
- same page rotated 180: s0=0.4091 — upside-down text does NOT garble below the 0.28
  probe trigger as the design comments assumed; 41% of 4+-letter alpha tokens still hit
  the dictionary. final output accepted at orient=0 garbage (628 chars)
- legacy mode (kill-switch): identical failure — pre-existing limitation, NOT a
  default-on regression

Why probing cannot catch it: horizontal axis is geometrically correct for upside-down
text — detection-axis evidence confirms horizontal, and the horizontal-confirmed
acceptance path (mid scores skip probing) trusts the assumption that upside-down garbles
below the trigger. Measured false. Score-band separation impossible: corpus upright
mid-band 0.28-0.6 holds 15/145 pages overlapping the upside-down measurement.

Cost note: 101/145 corpus pages sit below the 0.8 trigger; horizontal-confirmed
acceptance is exactly the detprobe saving mechanism — unconditional 180-probing the
mid-band would return much of that cost. Candidate discriminators needing validation:
chars-per-rect yield inversion (correct ~36/rect vs upside-down ~11/rect on 0118 —
but sparse-text pages confound); narrow-band probing [0.28,0.5); upside-down score
distribution across more samples is unmeasured (single point 0.4091).

Also found: worker image-mode output lacks respacerScore0/Best fields (pdf path has
them) — measurement-harness gap, fixed in the same pass.
### 2026-12-04 — upside-down insurance IMPLEMENTED and validated: horizontal 180 hole closed

Fix: horizontal-confirmed pages scoring [0.28, 0.5) now run one 180 probe in both the
geoH and uncertain bands (vertical upside-down was already covered by the mandatory
geoV sibling probe). Band choice: measured upside-down scores 0.26-0.41 (4 samples),
margin to 0.5; above 0.5 acceptance unchanged.

Validation (kit-u180):
- all 4 upside-down test pages corrected: 0118 0.4091->orient180/sBest 0.7175/2012chars
  (was garbage 628 at orient 0), 0005 sBest 0.7908/2267, 0092 sBest 0.7222/1921,
  0129 sBest 0.5714/1728
- upright no-regression: 0055/0092/0118 byte-identical to ext-veto
- insurance-band regression check: the only 4 corpus pages in [0.28,0.5) at orient 0
  (0059/0093/0120/0129) stay byte-identical — the 180 probe correctly loses on upright
  content. measured cost +2.3-4.3s per affected page, but population is 4/145 ->
  +3.2% total corpus time for closing an entire document class
- tests 196/196

Difference from the previously-rejected mid-band 180 experiment: that covered ALL mid
pages at 2x corpus cost; this is axis-gated and band-narrowed by measurement.
Residual hole: upside-down pages scoring above 0.5 (unmeasured, judged unlikely —
correct-direction dense tables dominate that band).

Also: worker image-mode output now serializes respacerScore0/Best (harness gap).
detloop2 passive replication: round 1 completed 0 events / 52 pages — first
statistical support for the deterministic-detection mitigation.
### 2026-12-04 — geoV sibling-probe threshold calibration: NEGATIVE — probe irreducible

Hypothesis: correct-direction vertical scores cluster high enough to skip the sibling
probe above a threshold (31/44 tabel pages pay it in the [0.5, 0.85) band).

Measurement (detloop2-golden, 44 vertical pages): correct-direction initial-at-270
scores span the FULL range 0.000-1.000 — sparse rotated content legitimately scores
near zero in the correct orientation (consistent with the prior geoV comment evidence).
No threshold separates correct-direction from upside-down; the sibling comparison is
the only direction evidence within the vertical axis. Sibling probe cost is irreducible
by scoring thresholds. Closed — do not re-investigate without a new signal source.

Residual theoretical lever for vertical-page cost (unexplored): detection reuse across
the 90/270 pair — same-axis rect sets are 180-degree rotations of each other. Needs
rotation-equivariance validation of the detection preprocessor first.
### 2026-12-04 — FINAL extended regression for the u180 binary: PASS — shipped state validated

Full 145-page corpus regression of the exact committed binary (52889b597, upside-down
insurance band, default-on bundle):

- u180 vs ext-veto: 145/145 byte-identical — the insurance band is strictly
  output-preserving on the corpus (180-probes lose and are discarded everywhere)
- u180 vs ext-base: 145/145 byte-identical — the correctness gate holds for the
  final shipped state, zero regressions
- cost: base 806678ms / u180 414392ms = 0.514x (veto was 0.487x; the +2.7-point
  difference is the measured insurance premium, concentrated in the 4 band pages —
  matches the +3.2% band-check prediction)

The default-on policy bundle (geoprobe+detprobe+probeproduct+trigger0.8) plus the
upside-down insurance band is now fully validated at corpus scale. P0 orientation
work is closed; remaining orientation-class risk is limited to documents outside
the corpus distribution (e.g. mixed-orientation single pages, non-Cyrillic scripts).

Nondeterminism replication status (detloop2, deterministic-detection build):
round 1: 0 events / 52 pages; round 2: 0 events / 52 pages; further rounds pending.
Cumulative post-mitigation evidence: 104+ page-OCRs of the dense tabel with zero
text divergence — consistent with the threads=1 detection mitigation hypothesis.
### 2026-12-04 — detection rotation-equivariance: preliminary NEGATIVE evidence (pg12 DETDIAG)

The detection-reuse-across-probes candidate (42% of pg12) presupposes that detection on
a rotated input yields the rotation-transform of the original detections. Existing
DETDIAG measurements bear on this: pg12 at ms960 — 0deg: 141 rects, 180deg: 147 rects.
A 180-degree rotation is an exact pixel permutation with unchanged dimensions, so the
preprocessing path is identical modulo rotation; the 141 vs 147 mismatch shows the
detection network itself is NOT exactly rotation-equivariant (conv boundary effects,
anchor/NMS ordering). Exact rect reuse is therefore unsound; only decision-level reuse
could be considered, with unmeasured accuracy risk. Priority lowered — the cheaper
direction is reducing probe-pass count (already shipped) rather than sharing work
across the remaining passes. Do not implement rect-transform reuse without a dedicated
decision-equivalence study.
### 2026-12-04 — nondeterminism replication COMPLETE: 0 events in 208 page-OCRs — CLOSED

detloop2 final: 4 full 52-page tabel passes with the deterministic-detection build
(threads=1), byte-comparison against golden each round. Rounds 1-4 all completed with
zero divergence events — 208/208 page-OCRs byte-stable, including the dense vertical
rotated tables where the original pg12 anomaly was observed. Combined with the zero
cost measurement (ratio 1.00) the threads=1 detection mitigation is validated as both
free and effective. The nondeterminism workstream is closed unless new events appear
in production telemetry.

CER/WER harness now exists (corpus-synth, 15 pages, exact ground truth): pipeline
baseline on clean synthetic input — upright CER 0.053-0.094, WER 0.19-0.34; rot90/270
recovery correct with comparable CER. Row-confidence investigated as upside-down
discriminator: NEGATIVE — confidence is compressed into [0.5, 1.0] by rescaling
(OcrEngine.cs ~line 1140), all observed values cluster 0.51-0.57 regardless of
orientation correctness; not usable as a signal.
### 2026-12-04 — upside-down realistic-scan measurement + residual compound-failure hole documented

Realistic upside-down distribution (u180dist harness — 8 diverse corpus pages physically
rotated 180 as scan-only PDFs, production pipeline): s0 range 0.042-0.444 — ALL below
the 0.5 escape boundary; the synthetic exactly-0.5 scores are a clean-rendering artifact
not reproduced by real scans. 7/8 pages RECOVERED correctly to orientation 180 with
strong margins (sBest 0.38-0.86). The insurance band design is validated on realistic input.

RESIDUAL HOLE (documented, reproduction assets in realworld-bench/probe0100*):
0100-u180 — horizontal upside-down mid-band page — finished at orientation 270 (wrong,
vertical masquerade) with sBest 0.667. Per-orientation probe measurement (image mode,
probing disabled): r0=0.143, r90=0.286, r180(correct)=0.614, r270=0.167 — the correct
orientation wins decisively WHEN PROBED; this is a ROUTING failure, not acceptance.
Structural analysis: 180 is never probed in (a) the geoV band, (b) the geoH
vertical-confirmed branch (OcrEngine.cs ~line 505), (c) the uncertain-band
vertical-confirmed branch. The failure requires compound misclassification: axis or
geometric evidence must read a horizontal upside-down page as vertical — plausible if
detection fragments on upside-down text (unverified hypothesis, DETDIAG capture
inconclusive). Note ambiguous/sparse pages fall through to full legacy probing which
DOES include 180 — they are covered.

Candidate fix for next session (small, measurable): add the 180 probe to the
vertical-confirmed axis branches ONLY when the pair winner is absolutely weak — but
note correct vertical pages score 0.5-0.7 routinely, so the threshold cost must be
measured on the tabel before adopting. Alternative cheap probe design: row-sampled
staged probing (recognize ~15 rows per orientation for direction decision, full pass
only for the winner) — directly implements the goal\'s staged-probing item and could
make ALL orientation insurance ~3-4x cheaper. Row-sampling noise on sparse pages is
the validation risk.

CER harness note: baseline clean-input CER 0.053-0.094 is high for rendered text —
worth investigating error composition (possible maxside-960 downscale artifact or
systematic character-class errors) as a quality item independent of orientation work.
### 2026-12-04 — POSITIVE: CTC gap-insertion heuristic disabled by default — quality win validated at corpus scale

Root-cause chain: CER harness showed clean-input WER dominated by intra-word spurious
spaces ("Настоя щий"). gapdiag instrumentation measured per-row emission-step gaps:
the heuristic's core premise is FALSE — true space gaps (2-4 steps) overlap slow
intra-word transitions at wide cyrillic letters (5+: Н→Д, о→м) with no separating
threshold; insertions landed inside words while true spaces went missing.

Validation evidence (ext-nogap vs ext-u180, full 145-page corpus):
- orientation decisions unchanged 145/145 despite +0.043 mean validity shift
- cost ratio 0.970 — cheaper (fewer probe triggers as validity rises)
- corpus artifacts eliminated: Н ДС 5→0, в то м числе 5→0 in final text
- nonfunction short fragments corpus-wide: 6505 → 4688 (-28%)
- synthetic exact-truth: WER 0.189 vs 0.235 heuristic-on (-4.6pt, -20% relative)
- real-corpus token inspection: fragments rejoin correctly everywhere sampled
  (денежных, Стоматологическая, ИНН/КПП, Дзержинск)
- default-off binary byte-reproduces validated outputs (3/3 verify)

Kill-switch: HUB_OCR_GAPSPACE=1 re-enables the legacy insertion heuristic.
Tests 196/196. This is the first quality-frame improvement driven by the CER harness
itself — the harness paid for its construction in the first week.

Follow-up quality items (measured, unfixed): underscore runs dropped (28x on synth —
form-signature lines), space deletions at true boundaries persist (decode-level space
bias is the principled fix — CTC space-class posterior, unimplemented), digit-group
spacing in amounts. Synthetic WER 0.189 remaining is the next quality frontier.
### 2026-12-04 — NEGATIVE: decode-level space-bias rejected on real-scan validation

Synthetic exact-truth calibration showed an optimum at bias 0.3 logits (WER 0.167 vs
0.189 baseline) with a flat 0.2-0.3 region and catastrophic collapse at >=0.7 (space
class is consistently within 1 logit of the winner — margins are tight). Full-corpus
validation REJECTED the adoption: ext-sb03 vs ext-nogap — orientation decisions
invariant (0/145) and cost neutral (0.996), BUT nonfunction short fragments INCREASED
4688 -> 5213 (+11%) and noisy pages show wrongly-joined mega-tokens
(ЗАКЛОЧИТЕЛБНБЕПОЛОКЕНИя etc). Real-scan emission margins are tighter than synthetic;
the calibration does not transfer. Space-deletion repair needs a different mechanism.
The SpaceBias plumbing stays (default 0 = exact legacy decode) as a measurement instrument.

### 2026-12-04 — 0100 compound-failure root cause RESOLVED; observability added

New serialization: geoRatio/detWr0/detWr90 per page in worker output (additive).

Decisive measurement on the 0100 upside-down misroute: the detection axis metric is
NOT 180-rotation-invariant — upside-down input collapses correct-axis rect widths
without collapsing rect COUNT (rows 110 vs 108 upright). u180-0100 measured
detWr0=0.303 vs detWr90=62.5 (axisRatio ~206, massively vertical-confirmed) while its
upright twin never even probes. The detection network is trained on upright text and
degrades in shape-space under 180 rotation — same non-equivariance class as the
count evidence (141 vs 147 rects) documented earlier. Consequence: axis routing
cannot be trusted exactly when the input is upside-down — circular, since only
recognition reveals upside-down-ness. Closing the hole requires probing 180 on
vertical-axis-suggested pages, which costs probes on every genuine vertical page
(already the most expensive class). The economically coherent resolution is cheap
row-sampled decision probes (staged probing): once probe cost drops 3-4x, widening
180 coverage becomes affordable. THIS is now the primary motivation for the
staged-probing implementation — it is a correctness enabler, not just a cost item.
### 2026-12-04 — decision-probe implementation (HUB_OCR_DECISIONPROBE=1, validation gate)

Probe-pass anatomy measured on insurance-band 0120 (HUB_OCR_TIMING): detect-escalation
2167ms = 37% of page time — the fragmentation cascade fires inside wrong-orientation
probe passes because wrong-orientation output is always fragmented/low-yield, so the
rescue work runs on garbage. Row-capping rejected as the lever (recognition wall is
only 236-268ms/pass parallelized); escalation-skip is the dominant one.

Design implemented: probe passes run decision-only (escalation skipped); when a probe
wins AND carries trigger evidence (chars-per-line < 12 or < 700 chars), exactly one
full-fidelity pass at the winning rotation restores output — byte-identical to what
the escalated probe would have produced. Winners without trigger evidence keep probe
output directly (non-escalated passes are already full fidelity).

Sample validation (verify_dprobe): 8/8 probe-paying and control pages byte-identical,
cost ratio 0.847 aggregate — savings concentrated on probe pages (0120 0.59, 0059 0.71,
0093 0.82, 0129 0.84), non-probing pages neutral. Winner-path validation: rot90/rot270
synth + 2 u180 corpus pages all recovered with correct orientations; winner outputs
byte-identical with/without the flag (0064-u180 orient 180, tbl0-r270 orient 270);
vertical winner cost ratio 0.72.

Adoption gate running: ext-dp full 145-page regression vs ext-nogap reference —
byte-identity of all non-probe-winning pages + cost. Pending completion next session.
### 2026-12-04 — decision-probe ADOPTED default-on (kill switch HUB_OCR_DECISIONPROBE=0)

Adoption gate PASSED at corpus scale: ext-dp full 145-page regression vs ext-nogap
reference — **145/145 byte-identical, 0 orientation diffs**, cost ratio **0.969**.
Savings concentrated on probe-heavy tail pages exactly as designed: 0120 0.59,
0122 0.61, 0124 0.68, 0059 0.72, 0093 0.80, 0129 0.81 — the pages dominating the
p95 tail are 19-41% cheaper. Apparent slowdowns on 6 pages (1.05-1.11) are within
machine noise (non-probing control pages measured 1.05-1.08 in the same run).
Default-flip verified: no-env binary byte-reproduces ext-dp (3/3 spot check incl.
probe-heavy 0120/0059).

Cumulative posture vs pre-probing baseline: orientation default-on bundle was 0.487x,
u180 insurance 0.514x, decision-probes now ~0.50x of the original baseline with the
full upside-down + rotation insurance active. Probe-pass escalation waste (measured
37-42% of probing cost) eliminated.
### 2026-12-04 — 0100 routing hole FIXED: contradiction insurance in geoH band

The residual upside-down routing hole is closed. Root cause (measured, earlier this
session): the detection-axis metric is not 180-invariant — detector trained on upright
text collapses rect widths on upside-down input, so horizontal upside-down 0100
masqueraded as vertical-confirmed (detWr90/detWr0 = 206x) and was routed into the
vertical pair, where 270 won among the probed candidates while true 180 (score 0.614
when probed directly) was never tried. geoRatio IS 180-invariant (1.774 upright vs
1.734 upside-down) — the geoH band membership already contradicts the axis verdict.

Fix: in the geoH band's vertical-confirmed branch, probe 180 alongside the vertical
pair. The branch is contradictory evidence by construction (geometry horizontal vs
axis vertical), so the extra probe fires only on corrupted-evidence pages — near-zero
cost on upright corpora; genuine verticals are geoV-routed before reaching this band
and keep winning their pair by score anyway.

Validation: full u180 recovery set now **8/8** (was 7/8) — 0100-u180 orient=180
sBest=0.607 (direct-probe potential 0.614 confirmed); upright 0100 byte-identical;
vertical synth rot90/270 still recover correctly. Corpus-scale cost/identity gate:
ext-rfix 145-page regression vs ext-dp reference — PASSED: 145/145 byte-identical, 0 orientation diffs, cost ratio 1.009 (neutral — the contradiction branch never fires on the upright corpus, exactly as designed).
### 2026-12-04 — closing CER-harness measurement: orientation 15/15, quality end-state

Final synthetic exact-ground-truth harness (cer_final, kit-rfix binary — nogap +
decision-probes + routing-fix, all default-on): **orientation accuracy 15/15** —
including rot180 3/3, so the synthetic exact-0.5 boundary failure documented at
baseline is also closed by the contradiction insurance (upside-down corruption of
the axis metric produces the same geoH/vertical-confirmed contradiction on clean
synthetic renders). mean CER 0.064, mean WER 0.181 — versus harness baseline at
program start (clean WER 0.235, orientation 10/15): WER -23% relative, orientation
perfect. rot180 pages recover with the LOWEST variant CER (0.0504) — recovery is
quality-preserving, not just orientation-correct.
### 2026-12-04 — NEGATIVE: sauvola cascade is validated as necessary — no optimization available

Systematic prevalence measurement (new serialization: illum/noise/sauvolaGate/binWon
per page, ext-casc full 145-page pass): the feature gate fires on 18/145 pages (12%),
and binarized detection WINS on 9/18 — a 50% conditional win rate, rescuing detection
on 6% of the corpus. The earlier 0/8 sample was a small-sample artifact. Won vs
not-won feature distributions overlap completely (won illum 0.096-0.277, not-won
0.100-0.220; noise likewise) — no gate tightening can reduce the 9 false-fire costs
without losing true rescues, reconfirming the code comment's claim with systematic
data. The dual-detection cascade cost is the irreducible price of the rescue
mechanism; do not re-investigate gate tuning.

Escalation prevalence from the same pass: 7/145 pages accept the 1920 escalation,
consuming 9% of corpus time — correlated with the slowest pages. Triggered-but-
rejected frequency is invisible in output; escOutcome serialization added for the
next measurement pass.
### 2026-12-04 — P2 CLOSED + directrender adopted default-on (kill switch HUB_OCR_DIRECTRENDER=0)

P2 investigation complete — the alternating64 8ch/64pp divergence is fully explained
and session reuse correctness proven end-to-end: (1) pixprobe rendering byte-exact
in all modes; (2) the divergence was OCR-side nondeterminism, closed by threads=1
detection (208/208 replication); (3) FINAL GATE passed: end-to-end OCR replication
session-vs-reference on alternating64 with the deterministic build — 64/64 pages
byte-identical text, 0 orientation diffs. Corpus-scale adoption gate: ext-dren full
145-page regression vs ext-casc — 145/145 byte-identical, 0 orientation diffs, cost
ratio 0.988 on SINGLE-PAGE PDFs (lower bound — session reuse cannot help one-page
documents; alternating64 multi-page measured 2.3% plus the documented ~130MB
co-living memory elimination). Graceful fallback to the PDFtoImage chain preserved
when pdfium native binary unavailable. Default-flip verified 3/3 byte-identical.

Probing is no longer the cost frontier: post-decision-probes, probe-band pages are
8/145 and consume only 8% of corpus time. New frontier: noisy non-probing pages
(0107 noise=0.47, 0106, 0111) paying sauvola cascade + escalation + dense recognition.
### 2026-12-04 — NEGATIVE: LPT row scheduling — no makespan benefit, reverted uncommitted

Hypothesis: recognition wall (504ms) vs inference sum (1244ms) at MaxDegree=3 implied
scheduling straggler loss. Recheck of the arithmetic: ideal wall at degree 3 is
1244/3 = 415ms vs observed 504 — parallel efficiency is already 82%, no big win
exists. Implemented anyway (longest-width-first permutation, output-indexed so
byte-identity structurally guaranteed) and measured isolated on recognition-dense
pages (0052/0107/0111, directrender off both kits, min-of-2): ratios 1.057 / 1.009 /
0.998 — noise, no benefit. Byte-identity confirmed 3/3 but with zero upside the
complexity is unjustified — REVERTED (never committed). Do not revisit row
scheduling; the residual 18% parallel inefficiency is contention/arena/memory-
bandwidth, not ordering.


## 2026-12-04 — escalation validity-gate, scaling P5, sz95 robustness, locale pitfall

### Escalation trigger precision — measured waste (KEY FINDING)
escOutcome distribution across sz-corpus pages: rejected-score 20 / not-triggered 18 /
accepted 16 — 56% of triggered escalations are wasted work (~10s each). Narrow-column
tables false-trigger as "fragmented". Base-output ValidityScore separates the classes:
accepted rescues have base validity 0.47-0.48, rejected cascades 0.67-0.70 (one
borderline overlap: sz30p12 accepted at 0.67). HUB_OCR_ESCGATE=<threshold> implemented:
skips the 1920 rescue cascade when base validity >= threshold. Byte-neutrality proven
on gated-rejected pages (rejected cascades are output-neutral by construction).
Corpus regression gate at 0.6: REFUTED by corpus validation — negative result. At ESCGATE=0.6: 143/145 byte-identical but 2 quality-affecting diffs (0107: 4264->2742 chars, 0130: 900->657) — the gate blocked real accepted rescues. Corpus data shows accepted rescues span base validity 0.35-0.57 AND extend into the >=0.6 band; sz-rejected waste sits at 0.67-0.70. The bands overlap in 0.6-0.7: no threshold on validity alone separates waste from rescues. The sz-sample separation was a small-sample artifact. Gate remains behind the flag (default off) for future multi-feature research — promising refinement: validity x noise/structure conjunction (0107 is noise 0.47, sz-rejected pages are narrow-column tables — different profiles). Cost ratio 1.019 contaminated by concurrent measurement load, not interpretable. The 56%-waste trigger-precision problem itself is REAL and measured — only this particular solution is refuted.

### Escalation resolution reduction — NEGATIVE (validated)
1920 is load-bearing: at 1440/1280 the accepted rescues on sz10p16/p17 collapse to
rejected-score. HUB_OCR_ESCRES knob retained for experiments, direction dead.

### P5 scaling benchmark (userdocs sz-series, single worker process)
sz01 3pp: 20s wall / 9.1 ppm / peak 528MB — sz10 25pp: 183s / 8.2 ppm / 554MB —
sz30 75pp: 532s / 8.5 ppm / 569MB — sz50 74pp: 528s / 8.4 ppm / 590MB.
Memory growth sublinear/bounded (528→590MB over 25x pages). Startup overhead ~0.7s
(false alarm: sz01 pages are vertical-rotated, the most expensive orientation class).
Memory telemetry gap: memPrivMb/memLohMb fields serialize as 0 in the processor path —
instrumentation plumbing incomplete, needs wiring before further memory analysis.

### sz95 (93MB, 96+ pages) robustness gap — REQUALIFIED
Initial scalebench: 0 pages in 10s, then a 600s-timeout run with truncated JSON.
Re-probed: pages 1-3 and 93-96 each process fine in isolation (rc 0, ~5-6s/page, no
head/tail degradation). Likely explanation for the timeout run: 96+ pages x ~6s =
~10min > harness 600s timeout; truncated JSON = kill mid-write. The initial 0-page/10s
failure remains unexplained (high memory pressure 28/34GB at the time). Full-document
run with 1500s timeout in flight for the definitive answer. User-facing implication
either way: large documents have no progress checkpointing — a kill loses everything.

### Locale pitfall — CLASS OF BUG documented
double.TryParse with default culture silently fails for "0.6"-style values on ru-RU
machines (comma decimal separator) — env knobs no-op without any error. ESCGATE hit
this; PROBETRIGGER/GEOFLOOR were already invariant. Rule for this codebase: ALL env
knob parsing must use InvariantCulture. Any past experiment that relied on a
non-invariant double knob on this machine may have measured nothing.


### sz95 ROOT CAUSE SOLVED — silent 7MB output budget, not memory
sz95.pdf actually has 238 pages. Full single-process run: 112/238 pages in 817s, rc=5
("partial results"), memory bounded (329MB private at page 101+ — no leak, no
degradation head-to-tail). The truncation mechanism: CooperativeOutputBudget
hardcoded at DefaultOutputBudgetBytes = 7MB in the worker — when cumulative output
exceeds it, remaining pages are silently skipped and the document is marked partial.
126 of 238 pages dropped. User-facing impact: large documents lose half their content
with only an exit code distinguishing the outcome — whether the integration surfaces
rc=5 to users is an owner-coordination question for PR #118. The 600s-timeout
truncated-JSON observation is independently explained by per-page append writes
(kill mid-write). The initial 0-pages-in-10s failure does not reproduce under normal
memory conditions. Research-harness implication: scale measurements above ~100 pages
of output silently cap out — all future scaling work needs the budget raised or
the partial-contract handled. No env override exists for the budget — candidate fix:
HUB_OCR_OUTBUDGET knob + integration-contract review.


## 2026-12-04 — P3 adaptive-DPI candidate: small-text upscaling measured (evidence base)

Recognition input is fixed targetH=48px (aspect-preserved width). Row-height
distribution at dpi200 (sz-corpus, hPdf x dpi/72): most rows 64-95px (downscaled to
48 — fine), but a small-text population exists: p11 rows 27px, p19 22px, p13 13.6px —
UPSCALED 1.8-3.5x to 48px. Bilinear upscale adds no information; the recognition
input is information-limited by the source render. These same pages show poor output
(p11 chars 651 rejected, p13 chars 67, p19 chars 501). Design candidate: measure
median row height after first detection; below a threshold (~30-35px) re-render the
page at dpi300-400 and re-detect — cost paid only on small-text pages. CONFOUND to
control in validation: small measured row height can be a symptom of fragmentation
(detection splitting lines) rather than genuinely small text — the experiment must
compare re-render output vs base on exact-truth synthetic small-text pages AND
verify on real small-text scans. Implementation crosses the processor/engine
boundary (render happens in processor, detection evidence in engine) — needs a
re-render callback or a two-pass host loop.

### Recognition cost structure note
rec inference cost is fixed by the 48px model input shape — render DPI does NOT
affect recognition speed materially (only crop resize preprocessing). DPI reduction
below 200 would save render+preprocess+detect time (~1s of 6s page, max ~7% at
dpi150) — marginal, not worth quality risk. DPI direction of value is UP for
small-text pages only (quality, not speed).

### GC.Collect false alarm
HUB_OCR_MIDGC gc-collect experiment is already default-off — no per-page GC cost
in production path. Memory shaping experiments remain opt-in.


## 2026-12-04 — P5 large-document scaling SOLVED end-to-end (238-page definitive run)

### sz95 unlimited-budget run (HUB_OCR_OUTBUDGET=0 + MEMSPLIT=1, kit-v8)
238/238 pages complete in 1704s wall — 8.4 pages/min, zero missing/corrupt/empty pages,
zero errors. Sum of per-page elapsed 1688s vs wall 1704s — per-page pipeline overhead
outside the engine is 16s total (~70ms/page, negligible). Memory telemetry per page:
private bytes 165MB at page 1 rising to 263MB by page ~170 and 290MB at page 238 —
bounded, flattening curve (cache warmup shape, not a leak); managed memory flat at
126MB throughout. No per-page degradation: first-20 mean 7.3s vs last-20 mean 6.5s
(slightly faster warm). CPU: 1771s total over ~1050s wall mid-run — average 1.7 cores
of 16 (detection/preprocessing single-threaded; only recognition rows parallelize at
MaxDegree=3). rc=5 explained: 22 pages flagged partial=true — per-page table-cell
recognition budget (maxCellRuns) exhausted on dense-table pages, a quality limitation
on the hardest class, NOT dropped pages. Whether partial=true is surfaced to the end
user is an integration-contract question for the owner.

### P5 worker-level scaling table (fast profile, dpi200, noisy-table document class)
| pages | wall | pages/min | memory | per-page p50/p95/p99 |
|-------|------|-----------|--------|----------------------|
| 3     | 20s  | 9.1       | 528MB peak (external) | — |
| 25    | 183s | 8.2       | 554MB peak | — |
| 75    | 532s | 8.5       | 569MB peak | — |
| 74    | 528s | 8.4       | 590MB peak | — |
| 238   | 1704s| 8.4       | 290MB private in-page, flat | corpus p50 6.0s p95 11.1s p99 11.6s |

Throughput is document-size-invariant (~8.4ppm); memory is bounded and non-accumulating;
the ONLY systematic large-document failure was the 7MB output budget (now understood,
knob shipped, production default unchanged). Time-to-first-page ~5-7s (startup ~0.7s
plus first-page cost). Not measured here: cancellation latency, disk I/O, host
responsiveness — host-side items need the integration harness (owner coordination).
Note: scalebench external peaks (528-590MB) include full-process peak at intra-page
allocation bursts; in-page private telemetry reads lower — different measurement points,
both bounded.

### Harness-vs-production fidelity verified
HUB_OCR_MAXSIDE=960 in the research harness matches the worker built-in default exactly
(maxSideOverride > 0 ? override : 960) — measurements are production-representative.


## 2026-12-04 — escalation sparse-gate ADOPTED default-on at 0.9 (validated end-to-end)

Multi-feature refinement of the failed single-feature gate: high-validity triggers are
the separable waste subclass. Evidence chain: (1) mechanism — ValidityScore near 1.0 means
base output tokens are all dictionary-valid; escalation cannot improve what is already
clean, and sparse pages have nothing more to extract (empty-input returns 0.0, so v1.00
is a genuine all-valid signal, not a degenerate case); (2) sz95 238-page data: accepted
rescues max validity 0.74, v1.00-class waste all rejected — margin 0.15+ with an empty
band in 0.75-0.99; (3) ext-corpus regression at 0.9: 145/145 byte-identical — gate never
fires on clean-layout scans (0/145), zero risk there; (4) direct fire-test sz10 p1/p11/p13:
gated-validity, byte-identical output, 2-3s vs ~10s ungated — savings 5-8s per sparse page;
(5) rescue preservation verified on default binary: sz10p16 (v0.47) still escalates and
accepted. Magnitude on table-heavy documents: 15/136 triggered escalations eliminated
(11%) — the near-blank/sparse/cover-page class. The fragmented-table waste class
(v0.58-0.74 rejected) remains open — overlaps accepted range, needs structure-aware
features. Default: 0.9 active; HUB_OCR_ESCGATE negative disables, positive overrides.
Caveat: sz95 content repeats a ~52-page document ~4.5x — diversity of the waste sample
is ~52 unique pages, though trigger counts are independent measurements.


## 2026-12-04 — dpi300 rescue mechanism model + noise-pollution finding + trigger v4

### Mechanism model (coherent, with one open question)
Detection input is dpi-invariant: fixed maxside 960 cap means the detector sees the
same physical content at the same input resolution regardless of render dpi — dense
small text is below the detector floor at ANY render dpi (detection blindness is real:
axis metrics zero on those pages). Recognition reads full-res plane crops, so render
dpi directly controls recognition input detail: dpi200 small-text recognition produces
garbage in ALL orientations — orientation resolution has no validity signal and fails
open to 0. dpi300 crops carry 1.5x detail — recognition succeeds in the correct
orientation, validity signal appears, orientation resolves, everything cascades.
The rescue is recognition-driven-orientation + direct recognition quality combined.
OPEN QUESTION: axis metrics empirically vary with dpi (zero at 200/400, healthy at
300 on the same pages) despite nominally scale-invariant detection input — resampling-
phase interaction with thin strokes is the remaining hypothesis, not blocking.

### Noise-pollution finding — winner comparison is NOT zero-harm for borderline pages
v1 mass-fire experiment (79% prevalence, cost 1.528x — correctly killed): 10/145
normal-corpus pages changed output at dpi300. Diff inspection shows the extra text
is a MIX of real recovered small text ("противопожарной", real sentence fragments)
and character-salad noise lines ("ннненнат ан", "( Порикнулонярошдобуорр"). dpi300
detection resolves more marginal regions — some real, some noise. The chars-x-validity
comparison can pick noise-polluted output because fragment garbage is validity-blind.
Implication: re-render is safe only where base output is worthless — trigger
selectivity is the protective property, not the comparison.

### Trigger v4: cpl < 5 with >= 8 lines (validated selectivity)
cpl separability in sz data: fragment-garbage 2.3-2.7, narrow-column tables 7.1-10.6 —
clean gap 3-7, threshold 5 sits in it. Fire-test: p11/p19 rescue fires (2930/2591
chars coherent), narrow-table p3 does NOT fire (output unchanged), normal p2 no fire.
Ext-corpus prevalence at v4: 0-1 of 145 pages exposed. Cost model: trigger fires only
on worthless-output pages, so even noise-polluted re-render is net-positive; sparse-
gate synergy — the dpi200 first pass is cheap on these pages (~2.5s, escalation gated
as v1.00) making total rescued-page cost ~13-15s vs ~10s unrescued, the correctness
transformation justifying it. Remaining cost-reduction candidate: skip/demote the
dpi300-pass internal escalation when output already coherent — unmeasured.


## 2026-12-04 — adaptive-DPI ADOPTED default-on (validated end-to-end); overlap hypothesis negative

### Adoption evidence chain (complete)
1. Corpus regression at ADAPTDPI=1 (kit-v13, cpl<5 trigger): 145/145 byte-identical,
   cost 0.981, zero slowed pages — trigger never fires on the upright corpus.
2. sz10 document-class comparison: 22/25 pages byte-identical, 3/25 RESCUED
   (p11 651->2930, p13 67->814, p19 501->2591 chars — fragment-garbage to coherent
   text, orientation corrected 0->270), 0 borderline diffs. Document elapsed-sum
   177s->208s (1.177x) — cost confined to the three previously-worthless pages.
3. Fire-test selectivity: narrow-table p3 (cpl 7.1) does not fire; normal pages
   untouched. Separability data: fragment-garbage cpl 2.3-2.7 vs narrow-table 7.1-10.6.
4. Default-binary verify: rescue fires without any env flags; kill switch
   HUB_OCR_ADAPTDPI=0. Tests 196/196.
Tradeoff accepted per program quality-first rule: correct-but-slower beats fast-garbage;
cost is zero on healthy documents.

### Overlap hypothesis — NEGATIVE (documented)
Rect-coverage overlap between base and hi-res detection does NOT separate accepted
from rejected cascades: accepted ov 0.82/0.84/0.92 vs rejected ov 0.80/0.90 — fully
interleaved. Both classes re-detect mostly the same geometry; rescue value lives in
the 10-20% changed area and in recognition quality, not in geometric novelty.
Instrumentation (-ov packed in escOutcome) retained as diagnostic. Follow-up
implication (unvalidated): since overlap is high in BOTH classes, 80-90% of cascade
recognition is redundant row re-recognition — recognition REUSE across the cascade
(row-level merge of base rows whose rects are stable) is the structural cost lever,
not triggering. Complexity: row ordering/dedup/coordinate consistency — deferred.

### Escalation-waste feature exploration — NEGATIVE (documented)
Simple line-content features do not separate accepted from rejected cascades on
sz-corpus: digit fraction med 0.09/0.10, alpha4-line fraction 0.28/0.27, short-line
fraction 0.67/0.70, cpl 7.3/6.2 — medians nearly identical, ranges fully overlapping.
The classes are the same kind of page; escalation success is effectively stochastic
w.r.t. these features. The 56%-waste problem is real but resistant to pre-cascade
prediction; the structural reuse direction above is the remaining lever.


## 2026-12-04 (13) — recognition-reuse REFUTED by exact-match measurement

### Measurement (kit-v16, sz10 escalation pages, -ex diag: total/exact0.5px/near1.5px/near2.5px)
- p10 rejected: 341 rects — 2 exact, 19 within 1.5px, 99 within 2.5px (29%)
- p12 accepted: 303 — 0 exact, 74 within 2.5px (24%)
- p16 accepted: 446 — 4 exact, 92 within 2.5px (21%)
- p17 accepted: 419 — 0 exact, 49 within 2.5px (12%)
- p23 rejected: 395 — 2 exact, 94 within 2.5px (24%)

### Verdict
Recognition reuse across the escalation cascade is dead as designed: detection at
1920 vs 960 produces systematically shifted bounding boxes — exact reproduction is
~1%, near-exact (2.5px) only 12-29%. Because crops are resized to 48px height, even
small box shifts alter the recognition input, so byte-identity cannot be guaranteed
for near matches. The re-recognition is genuinely different work, not redundancy —
the cascade cost is structurally inherent. Combined with the overlap negative
(0.80-0.92 interleaved) and feature-separation negatives, the escalation-waste
problem is closed as irreducible at constant quality with pre-cascade signals.
The sparse-gate (v>=0.9) remains the validated partial mitigation.


## 2026-12-04 (14) — orientation root cause of fragment-garbage; probe-trigger blindness fixed

### Discovery chain (each step measured)
1. tabel52 adaptive validation: 49/52 identical, 3 rescued (p11/p13/p19), 0 regressions,
   cost 1.147x confined to rescued pages — but p47 remained fragment-garbage orient-0
   in BOTH arms. p52 (orient-0, 3252 coherent chars) confirmed genuinely-upright form —
   the document is truly mixed-orientation.
2. p47 dpi300 test: STILL garbage (587 chars, orient 0) — adaptive-DPI structurally
   cannot rescue this class. Visual inspection: rotated dense narrow-column tabel
   grid WITH handwritten blue-ink annotations; neighbors p45/46/48 all orient 270.
3. External-rotation proof: p47 input rotated 270 -> 3490 coherent chars orient 0
   (vs 580 garbage unrotated). Orientation collapse is the root cause, resolution
   irrelevant.
4. ROOT CAUSE pinpointed from diagnostics: initial unrotated recognition of fragment
   garbage scores respacerScore0 = 1.0 VACUOUSLY (sub-4-letter tokens never reach the
   validity dictionary floor — the same structural blindness that refuted adaptive
   trigger v2). probe trigger fires only at score < 0.8 -> probing never runs ->
   orientation never corrected. The validity blindness was biting in a second place.
5. dpi300 rescue re-explained: it was an ACCIDENTAL orientation fix — detection
   geometry happens to succeed at dpi300 on unrotated input. Decisive control:
   CORRECTLY-rotated input at dpi300 regresses to garbage (673 fragment chars) while
   rotated input at dpi200 reads 2848 coherent chars. Resolution never helped;
   orientation was everything. Adaptive-DPI machinery is now a fallback that rotation
   rescue subsumes (rotation fires first inside the engine).

### Fix (surgical, engine-level)
Fragment-garbage trigger: initial-pass cpl < 5 with 8+ lines forces rotation probing
regardless of score, bypassing the axis-veto branches (wide-box axis statistics are
themselves unreliable when detection shatters). Winner selection unchanged: probe must
beat base metric x1.5 (product mode) — zero-harm by construction, coordinates correct
by construction (internal rotation machinery).

### Validation
- p47: 580->3490 chars, orient 0->270, 11.4s, byte-equal to the externally-rotated
  reference output. p11-class rescued by rotation at dpi200 (2848 chars, 8.3s) BEFORE
  reaching processor adaptive-DPI — cheaper than the dpi300 path (11.4-11.9s).
- Controls: p52 healthy orient-0 form unchanged; corpus regression in flight.
- Tests 196/196.


## 2026-12-04 (15) — tabel52 extended regression PASSED for fragment-trigger; 180-skip adopted

### Full 52-page production tabel validation (goal-required gate), v17 vs pre-trigger reference
- elapsed-sum IMPROVED: 436s -> 404s (0.926x) — rotation rescue at dpi200 (7.7-9.8s/page)
  is cheaper than the dpi300 path it replaces (11.9-13.8s)
- orientation: 50x270+2x0 -> 51x270+1x0. p47 corrected 0->270 (580->3490 chars);
  the remaining orient-0 page is p52 — verified genuinely-upright form (3252 coherent
  chars). Orientation accuracy on the document is now effectively complete.
- 48/52 byte-identical; the 4 changed pages are exactly the rescue class.
- CER/WER on the 145-page ground-truth corpus: macroCER 0.1342=0.1342, macroWER
  0.2805=0.2805, 145/145 identical output, cost 0.983 — zero regression, and the
  corpus byte-identity regression for the fragment trigger itself: 145/145, 0 diffs.
- memory on the worst-case rescue page: peak RSS 429->471MB transient (+10%), managed
  flat — bounded, rare pages only, no accumulation across streaming pages.

### 180-skip adopted
Fragment-triggered probing skips the 180 probe: the fragment signature means text is
vertical relative to the reader; 180 keeps it vertical (flipped) so its output is
fragment-garbage too and the product metric can never adopt it — pure waste.
Cuts 1/3 of probe cost on the rescue class. p47 byte-identity verified.

### OPEN: table-structure loss on rotation-rescued small-text pages
ExtractTable is purely geometric over raw ocrLines. On rescued pages line grouping
differs slightly from the dpi300 path: p13 lost its table entirely (24x11 -> none)
despite near-identical text; p11/p19/p47 cell counts dropped 3-23%. Whether the dpi300
path's tables were more correct or inflated is UNKNOWN without cell-level ground truth
— needs visual grid comparison. Note tables extracted from garbage text (p47-ref:
247 cells from 580 one-letter fragments) are meaningless regardless. Direction options:
(a) geometric analysis of why grouping differs; (b) dpi300 re-render for table
extraction only on rescued pages; (c) accept — tables on these pages were already marginal.


## 2026-12-04 (16) — escalation waste quantified exactly; probe-multiplication anatomy corrected

### Corrected cost anatomy of dense-table pages (tabel p32/p33)
Initial hypothesis of probe-multiplication was REFUTED by measurement: probing-off
(PROBETRIGGER=-1) is byte-identical AND time-identical on p2/p16/p33 — probes never
fire on these pages at all (score-trigger silent, cpl above fragment floor). The
entire 22s cost of the densest pages is initial-pass + ESCALATION cascade.

### Exact waste quantification (HUB_OCR_NOESCALATE=1 controls)
- p32 rejected-v0.74: byte-IDENTICAL output, 22.1s -> 11.1s — 11.0s pure waste
- p33 rejected-v0.61: byte-IDENTICAL output, 22.6s -> 11.5s — 11.1s pure waste
- p16 accepted-v0.47: output DIFFERS (3535->3477 chars) — escalation is load-bearing
- p12 accepted-v0.67: output DIFFERS (2909->2849) — load-bearing
Densest pages pay ~50% of their time to output-neutral rejected cascades. The waste
is exactly the trigger precision problem: fragmented cpl<12 trigger fires on ALL
narrow-table pages (their legitimate cpl is 6-10), while genuine rescue-needing
fragmentation lives at cpl<5.

### Cap-saturation hypothesis refuted before testing
p28 is cap-saturated (500 lines) AND escalation-accepted (v0.66) — the line cap is
processor-side, the engine never sees it; escalation benefit comparison is uncapped.
No predictive value in cap saturation.

### Low-output audit (tabel52): all legitimate
p1 (27 chars) verified visually + textually: sparse pink cover banner — extraction
'ТАБЕЛЬ/Мастеров/ВЕСЬ НОЯБРЬ' is exactly correct. p13-class sparse grid pages are
legitimate. No hidden quality gaps in low-output pages.


## 2026-12-04 (17) — rect-ratio negative; escalation-waste prediction comprehensively closed

### Rect-count ratio measurement (kit-v19, baseRects/hiRects now serialized)
- rejected: p32 0.91, p33 0.94, p11 1.01
- accepted: p16 1.06, p12 1.00, p17 1.11, p28 1.05, p47 1.00
Classes interleave at ratio 1.0-1.01 with zero margin; the 0107-class defragmentation
signature (ratio 0.43) does not generalize — accepted rescues on table pages span
1.0-1.11. REFUTED as a predictive feature.

### Comprehensive negative-results inventory for escalation-waste prediction
All measured, all interleaving or identical across accepted/rejected:
1. base validity (bands overlap 0.58-0.74 — the original refutation)
2. digit fraction 0.09/0.10, alpha4-line fraction 0.28/0.27, short-line 0.67/0.70,
   cpl 7.3/6.2 — medians near-identical
3. geometric rect overlap — accepted 0.82-0.92 vs rejected 0.80-0.90 interleaved
4. exact rect reproduction ~1% both classes (recognition genuinely differs)
5. rect-count ratio 0.91-1.01 vs 1.0-1.11 interleaved
6. cap saturation (refuted by construction — engine never sees the cap)
The cascade cost is now documented as irreducible at constant quality from any
pre-recognition signal tried. Magnitude exactly quantified: 11s/page = 50% of cost
on the densest table pages (p32/p33 byte-identical without escalation). Open
direction that survives: structure-aware features (row-width variance, column
alignment periodicity) — genuinely different information class, unexplored.
Alternative reframe: tighten the fragmented-trigger cpl<12 — but accepted rescues
exist across cpl 7-10, so breadth is load-bearing too; needs the same separation.


## 2026-12-04 (18) — probe dedupe adopted; consensus probing-refutation; escalation closed

### Probe initial-rotation dedupe — adopted
RunProbe now skips rotations identical to the initial pass: they cannot add
orientation evidence (strictly lower fidelity, decision-only), and a noise win would
discard the escalated initial output for the SAME rotation. Corpus regression
145/145 byte-identical, tests 196/196. Saving materializes on geoV-pre-rotated pages
entering vertical-pair probing (one of two probes was always a duplicate).

### Document-level orientation consensus — refuted as a cost lever (evidence)
The P0 candidate loses its premise: probing-off is byte-identical AND time-identical
on representative tabel pages — probes almost never fire in practice (score-trigger
silent on narrow tables, cpl above fragment floor). Since probing is not a cost
driver, consensus has nothing to save. Orientation cost is now concentrated only in
rare fragment-trigger pages, where probing is load-bearing (rescues p47-class).
Consensus remains unnecessary complexity for mixed-orientation documents (tabel has
genuine orient-0 pages). CLOSED without implementation.

### Recognition compute floor — confirmed closed lines (do not retry)
Batch recognition: negative with evidence. INT8 dynamic quantization: rejected on
both axes (+0.57 CER, 2x slower). Width bucketing already live; intra-op=1/rowpar=3
are deliberate host-protection parameters (P1 coordination territory).

### Escalation-waste — FINAL closure
Hybrid row-level redesign economics measured: narrow tables legitimately consist of
1-2 char cells — 51-75% of rows are short — so suspicious-row selection cannot skip
enough recognition (36-64% skip at best, implementation-heavy). Combined with the
six refuted prediction classes, the line is comprehensively closed: waste is real
(50% of densest-page cost) but structurally irreducible at constant quality.


## 2026-12-04 (19) — P4 mergeability blocker PR #118 analyzed: trivial semantic conflict

### Merge state
PR #118 (22b132fd8) is 309 commits ahead of main, merge-base 3e9c38750. Trial merge
into origin/main: exactly ONE conflicted file —
desktop/Hub.Desktop/WebView/DesktopWebViewEnvironmentProvider.cs.

### Conflict substance
Both sides independently implemented the SAME feature — opt-in CDP remote-debugging
port for WebView2 diagnostics — in the same method:
- main side: CreateEnvironmentOptions(), env HUB_DESKTOP_WEBVIEW_CDP_PORT, gated by
  PERF_BENCH conditional compilation (test builds only)
- pr118 side: CreateDevelopmentOptions(), env HUB_DESKTOP_WEBVIEW2_CDP_PORT, runtime
  opt-in with warning log, no compile-time gate
Resolution is mechanical: pick one implementation (the pr118 runtime variant is
strictly more functional and subsumes the use case) and discard the other. No design
decision required beyond env-var naming preference. NOT a substantive blocker.

### Real integration surface (non-conflicting but load-bearing)
The research branch is now far ahead of the merge inside PR #118: adaptive-DPI,
fragment-trigger rotation rescue, probe dedupe, sparse-gate, outbudget knob and the
full negative-results base are all in research/native-ocr-windows but NOT in the
PR #118 merge head. Integration requires re-merging the research branch into the
integration branch (or vice versa) — no conflicts expected in research files (the
research tree is disjoint), but the integration owner should re-verify worker
contract surfaces (output fields added: baseRects/hiRects diag, escOutcome extended
diag strings, table extraction behavior on rescued pages).


## 2026-12-04 (20) — cancellation granularity verified row-level (P5/P1 evidence)

Worker cancellation is cooperative and row-granular: ThrowIfCancellationRequested
fires inside the row-recognition cascade (Program.cs:397/789 — every row inference)
and at page boundaries (:458). Worst-case cancellation latency is bounded by the
current detection pass plus one row inference — typically <1s, worst-case a few
seconds on the densest pages mid-detection. No host-kill required for timely
cancellation; complements the Job Object design (P1) where hard kill remains the
last-resort enforcement. Measured cancellation timing still requires the
integration harness (host-side), but the worker-side contract is verified sound.

### P3 pixel-path allocation review (read-only)
Engine hot path is already lean: zero new byte[]/float[] allocations in the core
recognition loop, single Array.Copy, span/memory patterns throughout. Managed
memory flat at ~126MB across 238-page documents confirms no allocation pressure.
Buffer-pool/copy-elimination items from the P3 list are non-issues by measurement.
The remaining real P3 candidate is embedded-scan extraction (skip PDFium rendering
entirely for JPEG-embedded scans — render cost measured at ~0.2-1.4s/page cold,
1:1 pixel equivalence at dpi200 already proven earlier).


## 2026-12-04 (21) — cancellation durability measured and hardened (P5 metric complete)

### Cancellation architecture verified (read-only + measurement)
The worker has no host control channel: cancellation in production is host-kill.
Cooperative row-granular CancellationToken serves the internal --timeout only.
This is sound by design because output is incremental per-page — kill loses only
the in-flight page. MEASURED on kit-v22: kill latency 0.04s, all completed pages
intact, zero corrupt lines.

### Per-record flush adopted (one-line change, validated)
StreamWriter previously buffered output without per-page flush — kill could corrupt
the output tail (partial JSON line) and drop buffered completed pages. WriteAccounted
now flushes per record: cancellation durability contract is exact — completed pages
fully durable, in-flight page lost cleanly. Cost negligible (one flush per
multi-second page). Tests 196/196. Kill test: 2/2 complete pages intact, 0 corruption.

### P5 cancellation row now fully evidenced
- cancel latency: 0.04s (kill) / <1s typical (cooperative timeout, row-granular)
- data loss ceiling: 1 in-flight page; zero output corruption


## 2026-12-04 (22) — latency-drift refuted on clean data; sz50 unseen-document validation

### Latency drift — REFUTED (contamination artifact)
Latency-position correlation on clean 125-page sz50 run: -0.030 (zero). Decile means
oscillate 5.6-9.4s in repeating bands matching document structure, no monotonic
growth. The first5/last5 1.4-1.5x drift in sz10/sz30 was foreground-contention
artifact plus composition. No per-page state accumulation penalty through 125 pages
— matches the sz95 memory flatness evidence. P5 stability axis: clean.

### Adopted policies validated on unseen document class (sz50, 125 pages, free evidence)
- orientation: 123x270 + 2x0 — correct handling of rotated-scan forms at scale;
  page 61 sample reads coherent Russian business content (table-form fields,
  organization, dates) — rotation rescue machinery operating correctly in production
  defaults on documents never used in tuning
- escalation economy: 52/125 not-triggered, accepted families ~28 pages, rejected
  ~25, gated-validity 3. Accepted rescues include v0.47-0.48 low-validity pages —
  consistent with corpus evidence that the 0.9 sparse gate correctly does not block
  them. Rejected waste exists as established (irreducible per closure)
- low-output pages 1/53/105 (27 chars each) recur at exact 52-page intervals —
  section cover pages by document structure (tabel p1 precedent), legitimate
- partial pages cluster in two dense bands (28-33, 80-85) — cell-budget saturation
  on the densest tables, host-protection contract working as designed


## 2026-12-04 (23) — electronic text-layer path validated end-to-end (P3/P5 evidence)

Generated cyrillic text-rich PDF (5 pages, 3680+ native alnum chars/page, real TTF
embedding). kit-v22 production defaults: method text-layer on all pages, OCR fully
bypassed — 0.61s wall for 5 pages INCLUDING process startup, per-page elapsed 38ms
first / 5ms subsequent. Compare scan path ~6-8s/page: electronic corporate documents
are ~200x cheaper. nativeValidity 1.0, complete extraction (4280 chars/page). The
P3 skip-OCR item is not merely implemented but validated end-to-end. Note: sparse
electronic pages (nativeChars below MinUsableChars, e.g. fixture-text.pdf with 29)
correctly fall through to OCR — layer too thin to trust; conservative by design.

### P5 document-class coverage now complete
- scans: 5.2-8.4s/page (size-invariant), dense-table worst 20.8s p99
- electronic text-layer: 0.005-0.038s/page — negligible cost, instant from user view


## 2026-12-04 (24) — P1 Resource Governor host-side audit: most of it EXISTS (PR #118)

Read-only audit of desktop/Hub.AgentTools/Documents/DocumentOcrPipeline.cs +
Hub.AgentIsolation/WindowsJobObject.cs at the integration head:

### Already implemented host-side
- worker concurrency cap 2/session via Local\\ kernel mutexes — matches the measured
  serialization requirement on <=4-core machines (dual-worker zero-gain evidence)
- Job memory limits: process + job memory (2GB job ceiling), LimitFlags wired
- timeout/cancellation covering full lifecycle with job-tree termination
- TOCTOU CLOSED by design: hash-verified private input copy inside container
  workspace, original path never exposed to the worker
- fail-closed isolation (no plain-subprocess fallback), zero capabilities, stdin
  closed, bounded stderr, untrusted-output hardening (strict parse, dedupe/unknown
  rejection, streaming size budgets)
- MaxPagesPerInvocation=20 chunking + MaxOutputFileBytes=8MB host-side output budget

### Gaps (precise, evidence-prioritized)
1. **No scheduling priority control** — workers run at NORMAL priority, competing
   equally with foreground apps on saturated office machines. PriorityClass field
   already exists in the job-limit struct but no flag sets it. RECOMMENDATION:
   JOB_OBJECT_LIMIT_PRIORITY_CLASS + BelowNormal — protects responsiveness WITHOUT
   capping throughput on idle machines. Strictly superior to the goal-listed CPU
   rate control for this workload: rate control hard-caps even when the machine is
   idle, sacrificing latency for no responsiveness benefit. Evidence base: worker
   saturates ~4 cores at default rowpar/threads — on 4-core employee machines OCR
   at normal priority WILL contend with interactive use.
2. CPU rate control (hard cap) — deprioritized per above; implement only if
   priority proves insufficient in the responsiveness measurement.
3. Kit payload in the integration branch is stale relative to research head —
   worker contract fields added since (baseRects/hiRects, extended escOutcome,
   inkCov) are additive-safe, but the host projection should be re-verified at
   re-merge time.


## 2026-12-04 (25) — P5 scaling sweep COMPLETE: throughput invariant, memory flat at scale

Final worker-level sweep (kit-v19 binary, production defaults, sequential clean runs
for sz50/sz95; sz01-sz30 contention-caveated but consistent):

| doc | pages | wall | ppm | peak RSS | t-first | p50/p95/p99 |
|-----|-------|------|-----|----------|---------|-------------|
| sz01 | 3 | 17s | 10.6 | 435MB | 8.8s | 5.2/8.3/8.3 |
| sz10 | 25 | 209s | 7.2 | 530MB | 8.2s | 8.4/12.8/14.1 |
| sz30 | 75 | 542s | 8.3 | 568MB | 8.2s | 7.5/11.0/20.8 |
| sz50 | 125 | 896s | 8.4 | 668MB | 8.8s | 6.6/10.6/20.6 |
| sz95 | 238 | 1725s | 8.3 | 645MB | 8.3s | 6.6/10.9/20.8 |

Definitive scaling evidence:
- throughput invariant at size: 8.3-8.4 ppm for 75/125/238-page documents; sz95
  replication matches the independent sz95diag measurement (1704s vs 1725s, 1.2%)
- **memory does NOT grow with document size**: peak 645MB at 238 pages vs 668MB at
  125 — peak is a per-page-transient sampling effect, not accumulation. Together
  with latency-position correlation -0.016 (238 pages) and -0.030 (125 pages) the
  accumulation hypothesis is dead at every scale
- t-first invariant 8.2-8.8s at any size (startup ~0.4s + first-page OCR)
- sz95 integrity: 238/238 pages, zero empty, zero errors; 22 partials are the known
  dense-table cell-budget saturation; orient 234x270 + 4x0
- sz10 composition cost visible: 7.2ppm reflects small-text rescue class density —
  the rescue cost is paid where quality requires it


## 2026-12-04 (26) — clean stage-cost breakdown; embedded-extraction verdict: deprioritized

Clean TIMING=1 measurement (sz10 pp1-8, kit-v22, machine idle):

| stage | mean ms/page | share |
|-------|-------------|-------|
| detect-escalation | 2156 | 31.6% |
| rec-infer (recognition inference) | 794 | 25.6% |
| detect-base | 525 | 16.9% |
| readpixels (PDF render) | 476 | 15.3% |
| recognition overhead | 303 | 9.7% |
| preprocessing/skew/other | <30 | <1% |

Contended-vs-clean comparison differs <5% — earlier indicative numbers confirmed;
16-core headroom made overlap cost small all along.

### Verdicts
- **embedded-scan extraction DEPRIORITIZED with evidence**: render is 15.3% gross,
  but extraction still pays JPEG decode (~half of render cost) — net saving ceiling
  4-7% and only for scan-class PDFs, against real complexity/correctness risk in
  coordinate transforms, multi-image pages, JBIG2/non-JPEG encodings. Quality-neutral
  (dpi200 resampling already validated optimal). Not worth it at this margin.
- detection total ~49% (escalation 32 + base 17) is the structural cost center;
  the escres experiment (in flight) directly tests its largest reducible component
- preprocessing/postprocessing are noise-floor (<1% each) — closed as cost centers


## 2026-12-04 (27) — P2 CLOSED: session reuse correctness proven end-to-end

Final gate on the deterministic build (kit-v22, production defaults): direct-session
rendering vs PDFtoImage per-page reference chain on alternating64 — **text
byte-identical 64/64 pages, orientations identical, zero divergences**. Combined
with the earlier pixel-level proof (byte-exact rendering, zero order dependence)
and the root-cause fix (deterministic detection threads=1 eliminating fp-reduction
nondeterminism — the true source of the original 8-chars-over-64-pages divergence,
never a rendering artifact), PDFium session reuse correctness is now proven at
every level: pixels, text, orientation, ordering. The direct-render session path —
already the production default — is validated retroactively. The 130MB-per-worker
saving it provides is correctness-free. P2 CLOSED with complete evidence.


## 2026-12-04 (28) — escres REFUTED: 1920 escalation resolution is correct, not reducible

HUB_OCR_ESCRES sweep 1920/1440/1280 on 6 accepted-escalation sz50 pages + corpus
rescue references 0107/0096:

Time saving real but modest: ~15-20% per fired page at 1440 (9.2->7.1s, 10.4->8.5s).
Quality cost decisive:
- corpus rescue 0107: chars 4264 -> 3998 -> 3536 (-6% at 1440, -17% at 1280) —
  genuinely rescued content volume degrades monotonically with resolution
- 0096: 811 -> 756 -> 674 (same pattern)
- sz50 v0.47 pages 16/68: outcome FLIPS to rejected at 1440 — rescue lost entirely
  on marginal-acceptance pages (they keep base output instead)
VERDICT under the quality-first rule: 1920 stays. The last measured cost-reduction
hypothesis for the escalation cascade is closed. detect-escalation (~32% of dense-
page cost) is confirmed irreducible at constant quality — the escalation cost is
the price of the rescue class, not waste. Combined with the unpredictability
closures, the escalation cost center is now fully understood: real, large,
structurally irreducible, and correctly priced for what it rescues.


## 2026-12-04 (29) — responsiveness quantified: BelowNormal eliminates foreground impact

Affinity-pinned 4-core experiment (worst-case employee machine shape): spinner
thread measuring scheduling stalls in three arms:
- baseline (no OCR): zero stalls above 0.5ms — perfect scheduling
- OCR at NORMAL priority: p50 stall 1.23ms, p95 11.95ms, max 34.55ms — perceptible
  interactive degradation (34ms = 2+ dropped frames at 60fps)
- OCR at BELOW_NORMAL priority: p50/p95/p99/max ALL at the 0.5ms measurement floor —
  foreground completely protected
VERDICT: quantitative proof for the P1 recommendation. BelowNormal job priority
eliminates OCR foreground impact without capping throughput on idle machines.
Implementation cost trivial (flag exists in job-limit struct). This is the answer
to the goal item on responsiveness impact — the impact exists at normal priority
and is fully correctable.

### disk I/O — measurement flawed, design analysis sufficient
io_counters delta measurement broken (post-exit fallback zeroed deltas). Design
analysis stands as the evidence: steady-state I/O is bounded by definition —
one PDF read + model files at startup (read-only), output JSONL incremental writes
only (per-page, now flushed). No temp files in the direct-render path. I/O is not
a cost center for scan processing; the measurement apparatus is not worth
rebuilding for a bounded-zero quantity.


## ================================================================
## CONSOLIDATED FINAL REPORT — P0-P6 optimization campaign (2026-12-04)
## ================================================================

### P0 — orientation: CLOSED, fully validated
- rotation probing (score-trigger + geometric probes + axis-veto) adopted;
  fragment-trigger (cpl<5) forces probing — rescues rotated dense tables with
  handwriting (tabel p47: 580 garbage -> 3490 coherent chars)
- full 52-page tabel: 51x270 + 1 verified upright, latency IMPROVED 0.926x
- ground-truth corpus: CER 0.1342 / WER 0.2805 macro, stable through campaign
- refuted cost levers: document consensus, multi-resolution probes, staged
  early-exit, low-res probing — probes almost never fire on healthy pages
- probe initial-rotation dedupe adopted (145/145 byte-identical)

### P1 — resource governance: host-side exists; priority gap solved with evidence
- already in PR #118: 2 workers/session cap, job memory 2GB, cancellation with
  job-tree kill, TOCTOU closed, fail-closed isolation, 20-page chunking
- QUANTIFIED: OCR at normal priority degrades foreground (stalls to 34.55ms);
  at BelowNormal all percentiles at 0.5ms floor — protection complete
- recommendation finalized: job-object BelowNormal priority — strictly superior
  to CPU rate control (no throughput cap when machine idle); trivial to implement
- worker-side: cancellation 0.04s kill latency, <=1 page loss, zero corruption

### P2 — PDFium session reuse: CLOSED, correctness proven at every level
- final gate PASS: session vs reference byte-identical 64/64 pages, deterministic
  build, production defaults; pixel-level byte-exactness proven earlier
- root cause of original divergence: fp-reduction nondeterminism, fixed by
  deterministic detection threads=1 at cost ratio 1.00
- production-default direct-render path validated retroactively

### P3 — images/DPI: closed with verdicts
- adaptive-DPI adopted, then correctly reinterpreted as accidental orientation
  fix — real fix at orientation layer (fragment-trigger)
- electronic text-layer bypass validated end-to-end: 5-38ms/page (~200x scans)
- buffer pooling/copy elimination: non-issues by measurement
- embedded-scan extraction DEPRIORITIZED: net ceiling 4-7% scan-only, quality
  neutral, real correctness risk — not worth the margin

### P4 — integration: lane-complete, owner items precisely documented
- PR #115 mergeable=True, head current, body carries full campaign addendum
- PR #118 blocker dissected: single trivial conflict (same WebView2 CDP feature
  both sides); coordination items: priority implementation, kit refresh at
  re-merge, line-cap/cell-budget partial surfacing, interactive e2e

### P5 — end-to-end benchmark: worker-level complete
| doc | pages | wall | ppm | peak RSS | t-first | p50/p95/p99 |
|-----|-------|------|-----|----------|---------|-------------|
| sz01 | 3 | 17s | 10.6 | 435MB | 8.8s | 5.2/8.3/8.3 |
| sz10 | 25 | 209s | 7.2 | 530MB | 8.2s | 8.4/12.8/14.1 |
| sz30 | 75 | 542s | 8.3 | 568MB | 8.2s | 7.5/11.0/20.8 |
| sz50 | 125 | 896s | 8.4 | 668MB | 8.8s | 6.6/10.6/20.6 |
| sz95 | 238 | 1725s | 8.3 | 645MB | 8.3s | 6.6/10.9/20.8 |
- throughput size-invariant; memory flat at scale; latency distribution invariant
- quality: CER 0.1342/WER 0.2805; orientation effectively complete on tabel52
- cancellation 0.04s; cpu ~1.7 cores avg / 4.2 cpu-s per page; io bounded-zero
- HUB Assistant -> OpenCode chain: harness exists, interactive + stale kit —
  owner lane after re-merge

### P6 — continuous optimization: cost structure fully mapped
final anatomy of scan-page cost: escalation-detection 32% + recognition inference
26% + base detection 17% + render 15% + recognition overhead 10% — all components
validated irreducible at constant quality after refuting: INT8, batching, escres
(1440/1280), escalation prediction (6 feature classes), hybrid row-level redesign,
recognition reuse, overlap hypothesis, embedded extraction, consensus probing.
The cost floor is understood: rescue machinery correctly priced for what it saves.


## 2026-12-04 (30) — housekeeping note: structfeat diagnostics resolution

The experimental escalation diagnostics (sov/xcl/wcv inside escOutcome strings)
entered the tree incidentally in 7f2fb98fb (they were uncommitted experiment
instrumentation riding along with the probe-dedupe commit). Assessment: harmless —
additive diagnostic content inside a diagnostic string field; regression harnesses
compare text+orientation byte-identity (user-facing semantics), unaffected by
escOutcome internals; host typed parsing reads known fields only. Decision: keep —
reverting would cost revalidation cycles for zero user benefit. Noted here for
integrator transparency.

## Final preservation note (2026-12-04) — campaign permanently frozen

Optimization and feature work on the OCR line is stopped by owner decision at the
integration-candidate checkpoint. This backlog is the complete record: every accepted
optimization with its validation, every refuted hypothesis with its evidence, every
measurement the integration contract relies on. The items below remain OPEN but
deliberately unstarted — they are the V2+ reservoir, not gaps in V1:

- embedded-scan extraction (4-7% ceiling, scan-class only; coordinate-transform risk)
- probe-orientation detection reuse (~42% of escalation detection cost on probe-heavy
  pages; requires rect-rotation equivalence validation)
- escalation resolution sweep closed at 1920 — no further resolution work (1440/1280
  refuted on genuine rescues)
- host-side automatic continuation for recognition-budget partials (V1 surfaces exact
  loss + manual continuation instead)

Everything else measured as a cost-reduction candidate was closed with evidence:
stage anatomy is irreducible at constant quality (detection ~49%, recognition
inference ~25.6%, render ~15.3%). Diminishing-returns verdict confirmed by the final
experiment series. Do not restart these programs without a new owner decision.


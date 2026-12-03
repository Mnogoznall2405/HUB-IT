# PERFORMANCE_BACKLOG — Deep Pipeline Optimization

Evidence-based backlog. Every entry: hypothesis → evidence → change → verdict. Negative results preserved.

## Confirmed resource map (fast profile, 2500×2900 pages, commit d740b45a1 instrumentation)

### Wall-time decomposition per ordinary page (~3.3-4.5s)
| stage | cost | share | notes |
|---|---|---|---|
| cold start (spawn+verify+model load) | ~1.65s, 146MB | 40-70% single-image jobs | NOT yet broken down internally |
| detect-adaptive @1280 | 850-1070ms | 25-30% | quality-critical (see verdicts) |
| recognition inference | ~50ms CPU/line | dominant CPU | rowpar=3, intra-op=1 already |
| detect-base @768 | ~150-200ms | 5% | discarded when adaptive fires |
| readpixels (GDI+ LockBits) | 250-530ms, ~33MB alloc | 10% | internal LockBits conversion dominates |
| features+sauvola (trigger pages) | ~228ms + 83MB alloc | conditional | 70MB is double[n] grayscale |
| escalation @1920 | 2-3s + up to 492MB peak | 3% of pages | accepted cost for rescues |

### Memory findings (static analysis + measurements)
- ONNX sessions baseline ~200MB per worker process (2 sessions: det+rec)
- Skew+sauvola rotated pages: up to 4×32MiB full-page buffers coexist (128MiB)
- BytePool/FloatPool `maxArraysPerBucket=1` but rotation path needs 3 simultaneous → third buffer GC garbage every rotated page (LOH churn)
- Pool Return clears entire backing arrays (32MiB memset per return) — security-adjacent, kept
- Pooled 26.25MB request → 32MiB backing bucket (power-of-two rounding)
- Whole PDF bytes held in memory (up to 100MiB cap), all page results accumulated in List until document end
- WordRespacer dictionaries ~35-60MB managed, per-process static
- RowBuffers (~2MB × 3 workers) die to GC after each page, not pooled across pages

## Experiment ledger

| # | hypothesis | verdict | evidence |
|---|---|---|---|
| 1 | readpixels double-copy elimination wins 200-400ms/page | **NEUTRAL** — within noise (446→489/337→319/292→264ms); output byte-identical. LockBits internal conversion is the real cost, not managed copies. Kept as strictly-less-work, honest negative | validate_readpixels.py |
| 2 | detect-adaptive can be removed (850ms saving) | **REJECTED** — quality-critical: macroCER 0.1476 with vs 0.1915 without; wins big on print_defects/distortions (up to 0.68 CER), loses on some clean scan/originals | verdict_noadapt.py, exp-noadapt 145/145 |
| 3 | cap 2560→3840/6400 recognition width | NEGATIVE (previous phase) — ~0.002 CER noise, +10-15% time | cap-sweep.json |

## Active experiment
- exp-single960: single-pass detection @960 vs two-pass 480→1280 adaptive. If quality matches, eliminates base pass (150ms) + re-resize+re-inference overhead universally. RUNNING.

## Prioritized attack queue (evidence-ranked)

### A. Cold start ~1.65s/146MB per worker invocation — TOP COST CENTER
Facts: worker spawned per-invocation (WorkersPerSession=2 in broker), per-image jobs pay full cost. Breakdown needed: .NET runtime spawn / SHA256 verification / ONNX session creation / wordlist load / integrity chain. Ideas: ORT-format precompiled models (skip graph optimization at load), lazy wordlist, session reuse within document (already), investigate worker reuse across invocations WITHOUT weakening isolation. NOT STARTED — needs instrumentation of Program.cs stages.

### B. Two-pass detection structure — single960 VERDICT: promising, blocked on escalation trigger
exp-single960 145/145: macroCER 0.1491 vs two-pass 0.1476 — quality parity EXCEPT escalation-rescued pages (0100: 0.21 vs 0.87, 0107: 0.15 vs 0.55). Mechanism: escalation trigger (chars-per-line < 12) was tuned on base-768 fragmentation; at single-960 detection geometry changes (0107: 261 lines no-trigger; 0100: 20 lines no-trigger) so rescue never fires. NEXT STEP DESIGN: single-pass 960 + coverage/quality-based escalation trigger (not fragmentation) — potentially ~700ms/page universal saving. NOT implemented: needs matrix iteration budget.

### C. Rotation buffer reuse — COMMITTED 8b85635d7, 160/160 green
binSrc rotates into dead original srcPooled backing: peak 4→3 full-page buffers, eliminates 32MiB rent + LOH churn per rotated page. Zero-copy cost. Tests running.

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

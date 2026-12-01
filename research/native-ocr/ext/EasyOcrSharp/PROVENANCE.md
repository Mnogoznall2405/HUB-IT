# EasyOcrSharp vendored copy — provenance

Source: https://github.com/FarhanLodi/EasyOcrSharp
Upstream commit: `6d32e705be4ee58d86752f42357e8dea35e166ef` (2026-11-15), version 3.2.0
License: MIT (see LICENSE.upstream — required notices preserved)

## Local modifications for net8 research integration (all marked in code)

1. `Pdf/Internal/PdfRasterizer.cs`: `System.Threading.Lock` → `object` (net9+ type shim).
2. `Structure/Engine/Detection/DBPostProcess.cs`: explicit `ReadOnlySpan` cast at one overload call.
3. `Internal/Net8Compat.cs`: ADDED — minimal `OrderedDictionary<,>` shim (net9+ type).
4. `EasyOcrSharp.csproj`: retargeted net10.0 → net8.0; EXCLUDED `Extraction/ZoneOcr*.cs`
   (3 files — zone extraction API relies on net9+ OrderedDictionary semantics beyond shim scope;
   feature not needed for structure/layout/table analysis).
5. `Extraction/OcrZone*.cs` files retained in tree but excluded from compilation.

The correct long-term fix is upstream multi-targeting (net8;net10) — vendoring is a research-phase
decision to keep the benchmark reproducible offline. Sync-back candidate: the Lock/span compat is
trivially upstreamable.

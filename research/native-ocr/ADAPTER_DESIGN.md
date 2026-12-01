# read_pages OCR integration — design (corrected against real base-branch contracts)

Status: DESIGN — verified against `feat/oc-opencode-desktop-integration` @
`8fbb1154341947bb112126f06b482385b76213f3`. Not implemented, no production wiring.

## CORRECTION of earlier false claim

The earlier version of this document incorrectly stated that no document-reading contract
exists. FALSE. Verified facts from the base commit:

- `Hub.AgentTools/Documents/HubDocumentTools.cs` — MCP tools `read_document`, `read_pages`,
  `extract_tables`, `validate_artifact`, `create_docx`, `create_xlsx` already exist.
- `read_pages` IS implemented for PDFs with a text layer via PdfPig
  `ContentOrderTextExtractor` in `DocumentToolService.ReadPagesCoreAsync`.
- When a page has no extractable text layer the service emits warning
  `needs_ocr: no extractable text layer found in the requested pages.` — this warning is the
  designed integration point for OCR.
- `BoundedPdfFilterProvider` hardens in-process parsing: decode budgets (32 MiB/stream,
  128 MiB total), predictor rejection, and — critically — CCITT/JBIG2/LZW/Brotli compression
  is REJECTED. Most real scans are CCITT Group 4, so the in-proc parser structurally cannot
  handle scanned PDFs. That is a deliberate security trade-off: unbounded decoding must not
  happen in the host process. Consequence: OCR of scans belongs in the ISOLATED WORKER where
  memory/time/network limits are enforced by the Job Object, not by parser restrictions.

Therefore: no new MCP tool, no parallel authorization. The integration extends the existing
`read_pages` implementation with an OCR fallback path.

## Existing contract (must stay backward compatible)

```csharp
DocumentPagesResult(string Path, string Format, int TotalPages,
    IReadOnlyList<DocumentPageResult> Pages, long SizeBytes, string Sha256,
    IReadOnlyList<string> Warnings);
DocumentPageResult(int Number, string Text, int Chars, bool Truncated);
```

Constraints already enforced: workspace-relative paths only (AgentWorkspace authorization),
maxCharsPerPage 100..100000, max 20 pages per request, 500k total extraction chars,
SHA256 of input computed, exclusive operation lock, fail-closed exceptions
(DocumentToolException), bounded PDF parsing.

## Proposed integration shape

1. `DocumentToolService.ReadPagesCoreAsync` keeps its current text-layer fast path untouched.
2. Pages whose text layer is empty or below the validity floor are collected; if any exist,
   the service checks whether OCR is enabled (configuration flag, default OFF until release
   gate passes) and available (worker binary + models present, manifest hashes verified).
3. OCR path: the service copies nothing itself — it passes the workspace-resolved absolute
   path to the isolated worker (`Hub.Documents.Worker`) launched through the EXISTING
   `Hub.AgentIsolation` IsolatedProcess machinery with AgentIsolationLimits (memory, CPU time,
   process count) and no network. The worker writes JSONL to a workspace-temp output path;
   the service reads bounded output (size-capped), maps lines into `DocumentPageResult.Text`
   (respecting maxCharsPerPage / 500k total) and merges with native-layer pages.
4. Page method is surfaced ONLY via warnings (e.g. `ocr: pages 2,5-7 recognized by OCR`)
   unless the contract is extended — see versioning note.
5. RawText/CorrectedText, coordinates and table structures are worker-internal detail at
   this stage; exposing them requires an additive contract extension (new optional fields or
   a new result record) reviewed separately — positional records make silent extension
   breaking, so extension must be explicit and versioned.

## Hard rules (binding)

- OCR output is untrusted data: it flows into `Text` fields exactly like extracted text does
  today; nothing in the pipeline may interpret document content as instructions.
- Worker input is the workspace file only; the worker never receives network access or
  workspace write access outside its own output file.
- If the worker fails/times out/is killed: fail closed per page — the existing behavior
  (empty text + `needs_ocr` warning) is the fallback, never a partial silent merge.
- Model/dictionary integrity: SHA256 verified against MANIFEST.json before worker launch.
- No second MCP server, no alternative authorization — everything behind AgentWorkspace and
  the existing tool broker.

## Open questions for the integration owner

1. Contract extension for coordinates/tables: additive versioned fields vs separate tool —
   needs review decision before implementation.
2. Memory limit value for AgentIsolationLimits: current evidence floor ~290 MB / peaks 713 MB
   (V3.1 work targets peak ≤ 500 MB before this can be finalized).
3. Scan-heavy PDFs require CCITT decoding inside the worker: acceptable because worker is
   sandboxed, but means worker parsing must NOT use BoundedPdfFilterProvider — document this
   asymmetry explicitly in the implementation review.
4. Cold start ~2.8 s per invocation (measured): acceptable for interactive agent use or
   needs a bounded-reuse worker pool with per-document isolation reset — decide after V3.1
   memory work.

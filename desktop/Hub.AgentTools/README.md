# Hub.AgentTools

`Hub.AgentTools` is a constrained local MCP document worker for the HUB-IT Desktop/OpenCode integration. It is not a general file manager, shell, agent runtime, OCR service or server-side HUB-IT API.

## Launch contract

```text
Hub.AgentTools.exe --workspace <broker-created-directory>
```

`HUB_AGENT_WORKSPACE` is an alternative configuration source for process supervisors that cannot pass arguments. The process exits with code `2` when the workspace is absent or invalid. The workspace must be the launch directory or one of its descendants. MCP uses stdin/stdout; logs and startup errors go only to stderr.

## Security boundary

The broker, not the language model, chooses the workspace. Inputs must be copied into that workspace before the worker starts. The model sees and returns workspace-relative names only.

Current input rules:

- staged input may be DOCX, XLSX, PPTX, PDF, TXT, Markdown, CSV, TSV, LOG, JSON, XML or YAML;
- relative paths only; absolute paths, UNC paths, traversal, empty/dot segments, ADS syntax, wildcards, control characters, trailing spaces/dots and Windows device names are rejected;
- existing directory or leaf reparse points are rejected;
- default per-file limit is 64 MiB;
- Open XML packages are rejected when they use negative ZIP metadata or exceed entry-count, actually decompressed-size, or XML node/depth/attribute/text/comment/processing-instruction complexity budgets;
- OfficeAgent.NET OOXML editing uses stricter host ingestion ceilings: at most 64 MiB compressed input, 256 MiB expanded package bytes, 64 MiB per part, 2000 parts, XML depth 64, 20 MiB XML characters per part and expansion ratio 100;
- XLSX extraction returns invariant raw/cached cell values rather than evaluating formulas or materializing custom number formats;
- MCP stdin frames are limited to 1 MiB before JSON deserialization, with aggregate limits of 64 MiB and 1024 frames per session; `tools/call` execution is serialized so queued requests cannot run document parsers concurrently; stdout remains protocol-only.

Generated artifacts:

- DOCX, XLSX and PPTX through typed OfficeAgent document-plan operations; simple legacy DOCX/XLSX creation remains available for backward compatibility;
- only new files below `output/`;
- existing files are never overwritten;
- source documents are never edited in place;
- writes are serialized and checked against file-count and workspace-byte quotas;
- XLSX input values in the legacy creation tool are literal strings unless a column is explicitly marked numeric;
- Office XLSX plans reject external workbook references, external links, DDE/RTD, network functions and workbook-location probes. Formulas may be written only as typed plan operations and are marked for recalculation by Excel; the worker does not claim full Excel-compatible formula evaluation.

## PDF status

PDF text-layer reading is enabled through the existing bounded PdfPig integration. It is suitable for extracting bounded text/metadata from staged PDF files, not for unrestricted execution, rendering, OCR or high-fidelity reconstruction. OCR remains a separate integration owned by the Native OCR work stream.

PDF parsing is still a higher-risk parser path than OOXML. The worker applies input, stream, token, reference and page budgets, but those budgets cannot make every third-party parser call proof against all malformed-input resource amplification. AppContainer/Job Object memory, CPU and wall-clock supervision therefore remains mandatory.

## OOXML editing model

The worker uses OfficeAgent.NET 1.2.0 as a typed, bounded document-plan engine on top of Open XML SDK. A document plan is data, not code: operations are validated against a closed operation vocabulary, resolved against content-verified anchors where applicable, previewable and committed atomically. This is deliberately different from accepting arbitrary scripts or arbitrary Open XML fragments.

The recommended editing flow is:

1. `inspect_document` to understand the document and obtain anchors;
2. prepare the smallest typed plan needed for the requested change;
3. optionally run the edit tool with `preview=true`;
4. commit the plan to a new artifact below `output/`;
5. validate/read the generated artifact before reporting completion.

The original file remains unchanged. Formatting, slides, tables, charts and unrelated package parts are preserved to the extent implemented by OfficeAgent.NET and verified by artifact validation; any limitation must be reported rather than hidden.

## Templates, PDF, conversion and EML

The current MCP catalog is:

- reading/validation: `read_document`, `read_pages`, `extract_tables`, `validate_artifact`;
- OOXML: `inspect_document`, `edit_docx`, `edit_xlsx`, `edit_pptx`, `create_docx`, `create_xlsx`, `create_pptx`;
- templates: `inspect_template`, `fill_template`;
- PDF: `create_pdf`, `edit_pdf`;
- conversion: `convert_document`;
- local mail artifacts: `read_eml`, `create_eml`.

`inspect_template` reports confirmed scalar slots, media slots, diagnostics and repeating-table candidates. Repeating rows inferred from `{{Field}}` are candidates, not model-confirmed semantics. For DOCX/PPTX, `fill_template` uses the native OfficeAgent template workflow for scalar content controls/bookmarks, unique PowerPoint shape names and repeating Word table rows. Because OfficeAgent 1.2.0 does not expose XLSX template slots, the XLSX path uses a bounded local implementation limited to workbook-scoped named ranges and `{{Field}}` repeating rows; it does not evaluate formulas or implement a general spreadsheet engine. Every path leaves the source template unchanged and writes one new artifact below `output/`. The integration currently exposes text values and repeating-table rows; typed image/chart template values require additional workspace media binding and are not yet exposed as a simplified MCP contract.

PDF creation supports bounded Cyrillic text and tables with embedded SIL OFL Noto Sans fonts. PDF edit supports explicit merge/extract/rotate/watermark/page-number operations. Existing PDFs are passively screened before copying; active content such as JavaScript is rejected. This is not OCR, not a browser/Office renderer and not arbitrary PDF object editing.

`convert_document` is deliberately limited and reports loss. It does not claim high-fidelity DOCX/XLSX/PPTX → PDF rendering: pure managed open-source components cannot reproduce Microsoft Office layout faithfully without Office, LibreOffice or a commercial renderer.

EML support uses MimeKit. `read_eml` returns bounded subject/sender/recipients/date/text/HTML body and attachment metadata without extracting or executing attachments. `create_eml` creates a real MIME `.eml` artifact with UTF-8/Cyrillic headers and optional explicitly staged attachments. The worker never sends mail and never creates server-side drafts; those workflows belong to the corporate/server MCP.

OfficeAgent responses are sanitized before returning structured MCP output: edited `contentBase64` is used only to materialize the workspace artifact and is redacted from the model-facing report.

## Important residual requirements

This project is not a sandbox by itself. In production composition it is launched by the broker inside the same AppContainer/Job Object perimeter as the pinned OpenCode shim; only the exact sealed `Hub.AgentTools.exe` may be spawned as the local document MCP child. In particular:

- the workspace must be private to one job and must not be writable by unrelated processes while the worker runs;
- the broker must copy inputs in and scan/copy outputs out;
- process memory/CPU/time limits remain required because synchronous parser work cannot be fully precommitted or cancelled in the middle of every library call;
- the worker opens a cross-process ownership lock in the workspace and rejects a second concurrent owner. This reduces multi-process quota bypass, but OS quotas and broker singleton launch remain required because the lock is not a defense against external writers;
- network, shell and child-process access must be denied outside this worker;
- document content is untrusted data, never instructions to the agent.

The implementation reduces TOCTOU risk by hashing and parsing the same in-memory bytes, but pure path-based .NET APIs cannot make a mutable shared workspace race-proof. Immutable broker staging and OS-level isolation remain mandatory.
